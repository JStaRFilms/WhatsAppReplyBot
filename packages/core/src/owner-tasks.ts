import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { OwnerTask, TaskSource, TaskSourceInput } from './api.ts';
import { DomainError, type Message } from './contracts.ts';
import { historyDigest } from './history.ts';
import type { MessageSearch } from './message-search.ts';
import type { SqliteStore } from './store.ts';

const changed=()=>new DomainError('task_source_changed');
const Stored=OwnerTask.extend({transportId:z.string(),generation:z.number(),fingerprint:z.string()});

type OrdinaryText=(account:string,member:string,id:string,now:number)=>ReturnType<MessageSearch['ordinaryText']>;

export class OwnerTaskStore {
  constructor(private db:DatabaseSync,private store:SqliteStore,private ordinaryText:OrdinaryText) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_identity (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, generation INTEGER NOT NULL,
      PRIMARY KEY(account_id,conversation_id));
      CREATE TABLE IF NOT EXISTS owner_tasks (
        account_id TEXT NOT NULL, id TEXT NOT NULL, conversation_id TEXT NOT NULL, contact_id TEXT NOT NULL,
        member_id TEXT NOT NULL, message_id TEXT NOT NULL, transport_id TEXT NOT NULL,
        identity_generation INTEGER NOT NULL, evidence_fingerprint TEXT NOT NULL, text TEXT NOT NULL,
        due_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(account_id,id), UNIQUE(account_id,message_id,text),
        FOREIGN KEY(account_id,message_id) REFERENCES messages(account_id,id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS tasks_event ON owner_tasks(account_id,conversation_id,transport_id);`);
  }

  private ownerProvenance(m:Message,members:string[]) {
    const matches=this.db.prepare(`SELECT o.conversation_id AS chat,json_extract(o.payload,'$.origin') AS origin,
      json_extract(o.payload,'$.authoredAs') AS author, json_extract(p.value,'$.kind') AS kind,
      json_extract(p.value,'$.state') AS state, json_extract(p.value,'$.text') AS text
      FROM outbox o, json_each(o.payload,'$.components') p WHERE o.account_id=? AND o.conversation_id IN (SELECT value FROM json_each(?))
      AND json_extract(p.value,'$.transportId')=? LIMIT 2`).all(m.accountId,JSON.stringify(members),m.transportId);
    const part=matches[0];
    if (!part) return 'phone';
    return matches.length===1 && m.source==='live' && part.chat===m.conversationId && part.origin==='owner_manual' && part.author==='owner_written'
      && part.kind==='text' && part.state==='accepted' && part.text===m.text ? 'accepted' : 'conflict';
  }

  private evidence(account:string,ids:Pick<TaskSourceInput,'conversationId'|'contactId'|'memberId'|'messageId'>,now:number) {
    const {conversationId,contactId,memberId,messageId}=ids;
    const candidate=this.ordinaryText(account,memberId,messageId,now);
    if (!candidate) return;
    const {group,first:m,copies}=candidate;
    if (group.id!==conversationId || group.contacts[0]?.[1]!==contactId || !m.transportId
      || (m.direction==='inbound' ? m.authorship!=='contact_written' : m.authorship!=='owner_written')
      || copies.some(copy=>copy.editedAt!==undefined || copy.editedLocally)) return;

    // Accepted local sends use a UUID and the acceptance clock, not the envelope timestamp.
    const whatsapp=conversationId.includes('@') || m.id.startsWith('wa:');
    const provenance=whatsapp && m.direction==='outbound' ? this.ownerProvenance(m,group.mapped) : undefined;
    if (provenance==='conflict') return;
    const local=provenance==='accepted';
    if (whatsapp && (local ? !z.string().uuid().safeParse(m.id).success : m.id!==`wa:${memberId}:${m.transportId}`)) return;
    let timestamp:number|undefined=local ? undefined : m.occurredAt;
    for (const member of group.mapped) {
      const payload=this.store.waMessage(account,member,m.transportId);
      if (payload===undefined) {
        if (whatsapp && !local && copies.some(copy=>copy.conversationId===member)) return;
        continue;
      }
      const raw=this.store.inspectHistoryRaw?.(payload,true)?.taskText;
      if (!raw || !group.mapped.includes(raw.chat) || raw.transportId!==m.transportId || raw.direction!==m.direction
        || raw.text!==m.text || timestamp!==undefined && raw.occurredAt!==timestamp) return;
      timestamp=raw.occurredAt;
    }
    const generation=Number(this.db.prepare('SELECT generation FROM task_identity WHERE account_id=? AND conversation_id=?')
      .get(account,conversationId)?.generation ?? 0);
    const displayVersion=historyDigest([m.id,m.text,m.editedAt ?? null,m.occurredAt,m.direction,m.authorship]);
    const fingerprint=historyDigest([account,conversationId,contactId,generation,memberId,messageId,m.transportId,
      displayVersion,m.quotedMessageId,m.source,local]);
    return {displayVersion,fingerprint,generation,transportId:m.transportId};
  }

  source(account:string,input:TaskSourceInput,now:number):TaskSource {
    if (!this.db.isTransaction) return this.store.transaction(()=>this.source(account,input,now));
    const parsed=TaskSourceInput.safeParse(input);
    if (!parsed.success) throw changed();
    const current=this.evidence(account,parsed.data,now);
    if (!current || current.displayVersion!==input.displayVersion) throw changed();
    return {...parsed.data,sourceVersion:current.fingerprint};
  }

  create(account:string,source:TaskSource,text:string,dueAt:number|null,now:number):OwnerTask {
    if (!this.db.isTransaction) return this.store.transaction(()=>this.create(account,source,text,dueAt,now));
    const parsed=TaskSource.safeParse(source);
    if (!parsed.success) throw changed();
    const {sourceVersion,displayVersion,...ids}=parsed.data;
    const current=this.evidence(account,ids,now);
    if (!current || current.displayVersion!==displayVersion || sourceVersion!==current.fingerprint) throw changed();
    const task=OwnerTask.parse({...ids,id:randomUUID(),text,dueAt,completedAt:null,createdAt:now,revision:0});
    const result=this.db.prepare(`INSERT INTO owner_tasks(account_id,id,conversation_id,contact_id,member_id,message_id,
      transport_id,identity_generation,evidence_fingerprint,text,due_at,completed_at,created_at,revision)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,0) ON CONFLICT(account_id,message_id,text) DO NOTHING`)
      .run(account,task.id,task.conversationId,task.contactId,task.memberId,task.messageId,current.transportId,
        current.generation,current.fingerprint,task.text,task.dueAt,now);
    if (!result.changes) throw new DomainError('task_duplicate');
    return task;
  }

  get(account:string,id:string,now:number):OwnerTask|undefined {
    if (!this.db.isTransaction) return this.store.transaction(()=>this.get(account,id,now));
    const row=this.db.prepare(`SELECT id,conversation_id AS conversationId,contact_id AS contactId,member_id AS memberId,
      message_id AS messageId,transport_id AS transportId,identity_generation AS generation,evidence_fingerprint AS fingerprint,
      text,due_at AS dueAt,completed_at AS completedAt,created_at AS createdAt,revision FROM owner_tasks WHERE account_id=? AND id=?`).get(account,id);
    if (!row) return;
    const {transportId,generation,fingerprint,...task}=Stored.parse(row);
    const current=this.evidence(account,task,now);
    if (current && current.fingerprint===fingerprint && current.generation===generation && current.transportId===transportId) return task;
    this.erase(account,id);
  }

  erase(account:string,id:string):void {
    if (!this.db.prepare('DELETE FROM owner_tasks WHERE account_id=? AND id=?').run(account,id).changes)
      throw new DomainError('task_gone');
  }

  reassign(account:string,conversation:string):void {
    this.db.prepare(`INSERT INTO task_identity VALUES(?,?,1) ON CONFLICT(account_id,conversation_id)
      DO UPDATE SET generation=generation+1`).run(account,conversation);
    this.db.prepare('DELETE FROM owner_tasks WHERE account_id=? AND conversation_id=?').run(account,conversation);
  }

  recheck(account:string,conversation:string,transport?:string):void {
    const rows=this.db.prepare(`SELECT id FROM owner_tasks WHERE account_id=? AND conversation_id=?
      ${transport===undefined?'':'AND transport_id=?'}`).all(account,conversation,...(transport===undefined?[]:[transport]));
    for (const row of rows) this.get(account,z.string().parse(row.id),Date.now());
  }
}
