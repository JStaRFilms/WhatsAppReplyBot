import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { OwnerTask, type TaskGroup, TaskListInput, TaskMutation, TaskPage, TaskReceipt, TaskSource, TaskSourceInput } from './api.ts';
import { DomainError, type Message } from './contracts.ts';
import { historyDigest } from './history.ts';
import type { MessageSearch } from './message-search.ts';
import type { SqliteStore } from './store.ts';

const cursorKey=randomBytes(32);
const Edge=z.object({at:OwnerTask.shape.createdAt,id:OwnerTask.shape.id});
type Edge=z.infer<typeof Edge>;
const Cursor=z.tuple([TaskPage.shape.asOf,Edge,z.string()]);
function encode(account:string,group:TaskGroup,asOf:number,edge:Edge) {
  const tag=createHmac('sha256',cursorKey).update(JSON.stringify([account,group,asOf,edge])).digest('base64url');
  return Buffer.from(JSON.stringify([asOf,edge,tag])).toString('base64url');
}
function decode(account:string,group:TaskGroup,cursor:string) {
  try {
    const [asOf,edge]=Cursor.parse(JSON.parse(Buffer.from(cursor,'base64url').toString()));
    if (encode(account,group,asOf,edge)===cursor) return {asOf,edge};
  } catch { /* Treat malformed and mismatched cursors alike. */ }
  throw new DomainError('invalid_task_cursor',422);
}

const changed=()=>new DomainError('task_source_changed');
const Stored=OwnerTask.extend({transportId:z.string(),generation:z.number(),fingerprint:z.string()});

type OrdinaryText=(account:string,member:string,id:string,now:number)=>ReturnType<MessageSearch['ordinaryText']>;

export class OwnerTaskStore {
  constructor(private db:DatabaseSync,private store:SqliteStore,private ordinaryText:OrdinaryText) {
    db.exec(`CREATE TABLE IF NOT EXISTS task_identity (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, generation INTEGER NOT NULL,
      PRIMARY KEY(account_id,conversation_id));
      CREATE TABLE IF NOT EXISTS task_source_restrictions (
        account_id TEXT NOT NULL, member_id TEXT NOT NULL, transport_id TEXT NOT NULL, direction TEXT NOT NULL,
        PRIMARY KEY(account_id,member_id,transport_id,direction));
      CREATE TABLE IF NOT EXISTS owner_tasks (
        account_id TEXT NOT NULL, id TEXT NOT NULL, conversation_id TEXT NOT NULL, contact_id TEXT NOT NULL,
        member_id TEXT NOT NULL, message_id TEXT NOT NULL, transport_id TEXT NOT NULL,
        identity_generation INTEGER NOT NULL, evidence_fingerprint TEXT NOT NULL, text TEXT NOT NULL,
        due_at INTEGER, completed_at INTEGER, created_at INTEGER NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(account_id,id), UNIQUE(account_id,message_id,text),
        FOREIGN KEY(account_id,message_id) REFERENCES messages(account_id,id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS task_erasures (account_id TEXT PRIMARY KEY, version TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS task_erased AFTER DELETE ON owner_tasks BEGIN
        INSERT INTO task_erasures VALUES(OLD.account_id,hex(randomblob(16)))
          ON CONFLICT(account_id) DO UPDATE SET version=excluded.version;
      END;
      CREATE INDEX IF NOT EXISTS tasks_dated ON owner_tasks(account_id,due_at,id) WHERE completed_at IS NULL;
      CREATE INDEX IF NOT EXISTS tasks_undated ON owner_tasks(account_id,created_at,id) WHERE completed_at IS NULL AND due_at IS NULL;
      CREATE INDEX IF NOT EXISTS tasks_done ON owner_tasks(account_id,completed_at,id) WHERE completed_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_event ON owner_tasks(account_id,conversation_id,transport_id);`);
  }

  // Covers explicit deletes, evidence invalidation and foreign-key cascades alike.
  erasureVersion(account:string):string {
    return String(this.db.prepare('SELECT version FROM task_erasures WHERE account_id=?').get(account)?.version ?? '');
  }

  restrictSource(account:string,chat:string,transport:string,fromMe:boolean):void {
    if (!this.db.isTransaction) return this.store.transaction(()=>this.restrictSource(account,chat,transport,fromMe));
    this.db.prepare('INSERT OR IGNORE INTO task_source_restrictions VALUES(?,?,?,?)')
      .run(account,chat,transport,fromMe?'outbound':'inbound');
    this.recheck(account,this.store.waCanonical(account,chat),transport);
  }

  private ownerProvenance(m:Message,members:string[]) {
    const matches=this.db.prepare(`SELECT o.conversation_id AS chat,json_extract(o.payload,'$.origin') AS origin,
      json_extract(o.payload,'$.authoredAs') AS author,
      json_extract(o.payload,'$.components['||t.component_index||'].kind') AS kind,
      json_extract(o.payload,'$.components['||t.component_index||'].state') AS state,
      json_extract(o.payload,'$.components['||t.component_index||'].text') AS text
      FROM outbox_transports t INDEXED BY outbox_transports_lookup JOIN outbox o ON o.id=t.outbox_id
      WHERE t.account_id=? AND t.conversation_id IN (SELECT value FROM json_each(?)) AND t.transport_id=? LIMIT 2`)
      .all(m.accountId,JSON.stringify(members),m.transportId);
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
    const restricted=this.db.prepare(`SELECT 1 FROM task_source_restrictions WHERE account_id=? AND member_id=?
      AND transport_id=? AND direction=?`);
    for (const member of group.mapped) {
      if (restricted.get(account,member,m.transportId,m.direction)) return;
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

  mutate(account:string,input:TaskMutation,now:number):TaskReceipt {
    const parsed=TaskMutation.safeParse(input);
    if (!parsed.success) throw new DomainError('invalid_task_input',422);
    const body=parsed.data;
    const hash=historyDigest(['owner-task',body]);
    const receipt=this.store.transaction(()=>{
      const saved=this.store.request(account,body.requestId);
      if (saved) {
        if (saved.hash!==hash) throw new DomainError('request_id_conflict');
        const prior=TaskReceipt.parse(saved.result);
        if (!prior.deleted && !this.get(account,prior.id,now)) return;
        return prior;
      }
      let result:TaskReceipt;
      if (body.action==='create') {
        const {id,revision}=this.create(account,body.source,body.text,body.dueAt,now);
        result={id,revision,deleted:false};
      } else {
        const task=this.get(account,body.id,now);
        if (!task) return;
        if (task.revision!==body.expectedRevision || (body.action==='complete' && task.completedAt!==null)
          || (body.action==='reopen' && task.completedAt===null)) throw new DomainError('task_changed');
        if (body.action==='delete') this.erase(account,task.id);
        else {
          const {text,dueAt}=body.action==='update' ? body : task;
          const completedAt=body.action==='update' ? task.completedAt : body.action==='complete' ? now : null;
          const updated=this.db.prepare(`UPDATE OR IGNORE owner_tasks SET text=?,due_at=?,completed_at=?,revision=revision+1
            WHERE account_id=? AND id=?`).run(text,dueAt,completedAt,account,task.id);
          if (!updated.changes) throw new DomainError('task_duplicate');
        }
        result={id:task.id,revision:task.revision+1,deleted:body.action==='delete'};
      }
      this.store.saveRequest(account,body.requestId,hash,result);
      return result;
    });
    // get() can erase invalid evidence. Commit that deletion before reporting the conflict.
    if (!receipt) throw new DomainError('task_gone');
    return receipt;
  }

  list(account:string,input:TaskListInput,now:number):TaskPage {
    const parsed=TaskListInput.safeParse(input);
    if (!parsed.success) {
      const cursorError=parsed.error.issues.some(issue=>issue.path[0]==='cursor');
      throw new DomainError(cursorError?'invalid_task_cursor':'invalid_task_input',422);
    }
    const {group,cursor}=parsed.data;
    const {asOf,edge}=cursor ? decode(account,group,cursor) : {asOf:now,edge:undefined};
    const dated=group==='due' || group==='upcoming';
    const column=dated?'due_at':group==='done'?'completed_at':'created_at';
    const index=dated?'tasks_dated':group==='done'?'tasks_done':'tasks_undated';
    // A signed upcoming edge already exceeds asOf. A second lower bound makes SQLite
    // seek from asOf instead of the edge, rescanning earlier pages.
    const boundary=group==='due'?' AND due_at <= ?':group==='upcoming' && !edge?' AND due_at > ?':'';
    const filter=group==='done'?'completed_at IS NOT NULL':group==='undated'
      ? 'completed_at IS NULL AND due_at IS NULL' : 'completed_at IS NULL'+boundary;
    const direction=dated?'ASC':'DESC';
    return this.store.transaction(()=>{
      const rows=this.db.prepare(`SELECT ${column} AS at,id FROM owner_tasks INDEXED BY ${index}
        WHERE account_id=? AND ${filter} ${edge?`AND (${column},id) ${dated?'>':'<'} (?,?)`:''}
        ORDER BY ${column} ${direction},id ${direction} LIMIT 21`)
        .all(account,...(boundary?[asOf]:[]),...(edge?[edge.at,edge.id]:[]));
      const items:OwnerTask[]=[];
      // Advance by scanned keys even if every candidate on this page is erased.
      const page=rows.slice(0,20).map(row=>Edge.parse(row));
      for (const {id} of page) {
        const task=this.get(account,id,now);
        if (task) items.push(task);
      }
      const last=page.at(-1);
      return {group,asOf,items,nextCursor:last && rows.length>20 ? encode(account,group,asOf,last) : null};
    });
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
