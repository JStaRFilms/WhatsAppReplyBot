import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ContactMemory, type ContactMemoriesWithReplyConsent, type ContactMemoryInput } from './api.ts';
import { DomainError } from './contracts.ts';
import { eventIdentity, historyDigest, partialMessage } from './history.ts';
import type { SqliteStore } from './store.ts';

const Records = z.array(ContactMemory.extend({ fingerprints:z.array(z.string()) }));

export class ContactMemoryStore {
  constructor(private readonly db:DatabaseSync, private readonly store:SqliteStore) {
    db.exec(`CREATE TABLE IF NOT EXISTS contact_memory (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, revision INTEGER NOT NULL,
      consent INTEGER NOT NULL, records TEXT NOT NULL CHECK(json_valid(records)),
      PRIMARY KEY(account_id,conversation_id),
      FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));
      CREATE TABLE IF NOT EXISTS memory_source_claims (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, source_key TEXT NOT NULL,
      PRIMARY KEY(account_id,conversation_id,source_key),
      FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));`);
    if (!db.prepare('PRAGMA table_info(contact_memory)').all().some(column => column.name === 'reply_consent'))
      db.exec('ALTER TABLE contact_memory ADD COLUMN reply_consent INTEGER NOT NULL DEFAULT 0');
  }

  revoke(accountId:string, id?:string):void {
    const revoked = this.db.prepare(`UPDATE contact_memory SET consent=0,reply_consent=0,records='[]',revision=revision+1
      WHERE account_id=? AND consent=1 ${id === undefined ? '' : 'AND conversation_id=?'} RETURNING conversation_id`)
      .all(accountId,...(id === undefined ? [] : [id]));
    for (const row of revoked) this.store.bumpHistory(accountId,z.string().parse(row.conversation_id),true);
  }

  // Invalidate even a first opt-in reviewed before this contact changed.
  reassign(accountId:string,id:string):void {
    this.db.prepare(`INSERT INTO contact_memory VALUES(?,?,1,0,'[]',0) ON CONFLICT(account_id,conversation_id)
      DO UPDATE SET consent=0,reply_consent=0,records='[]',revision=revision+1`).run(accountId,id);
    this.store.bumpHistory(accountId,id,true);
  }

  private source(accountId:string,id:string,messageId:string,now:number) {
    const source = this.store.historySource(accountId,id,messageId,now);
    if (!source || source.state !== 'available' || source.messageId !== messageId) return;
    const m = source.message;
    if (m.source === 'unknown' || partialMessage(m) || !m.text.trim() || m.statusReply || m.reaction
      || (m.direction === 'inbound' ? m.authorship !== 'contact_written' : m.authorship !== 'owner_written')) return;
    return {message:m,key:historyDigest(m.transportId),fingerprint:historyDigest([m.transportId,eventIdentity(m,null),m.editedAt])};
  }

  // Recheck the whole lineage, including expiry that can pass without a message write.
  invalidate(accountId:string,id:string):void {
    this.refresh(accountId,id,-Infinity);
  }

  private refresh(accountId:string,id:string,now:number) {
    const row = this.db.prepare('SELECT revision,consent,reply_consent,records FROM contact_memory WHERE account_id=? AND conversation_id=?').get(accountId,id);
    const state = {revision:row ? z.number().parse(row.revision) : 0, consent:row?.consent === 1,
      replyConsent:row?.consent === 1 && row.reply_consent === 1,
      records:row ? Records.parse(JSON.parse(z.string().parse(row.records))) : []};
    const current = state.records.filter(record => record.sourceIds.every((sourceId,index) => {
      const source = this.source(accountId,id,sourceId,now);
      return source && source.fingerprint === record.fingerprints[index];
    }));
    if (current.length !== state.records.length) {
      state.records = current;
      this.save(accountId,id,state);
      if (state.replyConsent) this.store.bumpHistory(accountId,id,true);
    }
    return state;
  }

  private save(accountId:string,id:string,state:{revision:number;consent:boolean;replyConsent:boolean;records:z.infer<typeof Records>}) {
    state.revision++;
    this.db.prepare(`INSERT INTO contact_memory VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,conversation_id)
      DO UPDATE SET revision=excluded.revision,consent=excluded.consent,reply_consent=excluded.reply_consent,records=excluded.records`)
      .run(accountId,id,state.revision,Number(state.consent),JSON.stringify(state.records),Number(state.replyConsent));
  }

  private scope(accountId:string,conversationId:string) {
    if (!this.store.conversation(accountId,conversationId)) throw new DomainError('conversation_not_found',404);
    const group = this.store.historyGroup(accountId,conversationId);
    if (group.aiBlocked || group.id.includes('@') && !/^\d+@s\.whatsapp\.net$/.test(group.id))
      throw new DomainError('ai_access_denied',403);
    if (!this.store.modelConsent(accountId)) throw new DomainError('model_consent_required',403);
    return group.id;
  }

  // Check the opt-in before loading any evidence. Expiry can also occur outside the session seed.
  private refreshReply(accountId:string,id:string,now:number) {
    const enabled = this.db.prepare('SELECT 1 FROM contact_memory WHERE account_id=? AND conversation_id=? AND consent=1 AND reply_consent=1').get(accountId,id);
    if (!enabled) return;
    const read = () => this.refresh(accountId,id,now);
    const state = this.db.isTransaction ? read() : this.store.transaction(read);
    if (state.replyConsent) return state;
  }

  replyRevision(accountId:string,id:string,now:number) {
    return this.refreshReply(accountId,id,now)?.revision;
  }

  forReply(accountId:string,id:string,now:number) {
    const state = this.refreshReply(accountId,id,now);
    if (!state || this.scope(accountId,id) !== id) return;
    const {revision,records} = state;
    const memories = records.filter(record => record.status === 'confirmed')
      .sort((a,b) => b.updatedAt-a.updatedAt).slice(0,8).map(({kind,text}) => ({kind,text}));
    while (Buffer.byteLength(JSON.stringify(memories)) > 4096) memories.pop();
    return {revision,memories};
  }

  inspect(accountId:string,conversationId:string,now:number):ContactMemoriesWithReplyConsent {
    return this.store.transaction(() => {
      const id = this.scope(accountId,conversationId);
      const {revision,consent,replyConsent,records} = this.refresh(accountId,id,now);
      return {revision,consent,replyConsent,memories:records.map(({fingerprints:_,...memory}) => memory)};
    });
  }

  // Called inside Workflow.request so source claims and the revision commit together.
  change(accountId:string,conversationId:string,input:ContactMemoryInput,now:number) {
    const id = this.scope(accountId,conversationId);
    const state = this.refresh(accountId,id,now);
    if (state.revision !== input.expectedRevision) throw new DomainError('memory_revision_conflict');
    const wasEnabled = state.replyConsent;
    if (input.action === 'consent') {
      state.consent = input.consent;
      if (!input.consent) { state.records = []; state.replyConsent = false; }
    } else if (!state.consent) throw new DomainError('memory_consent_required',403);
    else if (input.action === 'reply_consent') state.replyConsent = input.consent;
    else if (input.action === 'propose') {
      if (state.records.length >= 100) throw new DomainError('memory_limit');
      // A transport event stays claimed after rejection, correction, erasure or alias deduplication.
      const claim = this.db.prepare('INSERT OR IGNORE INTO memory_source_claims VALUES(?,?,?)');
      const fingerprints = input.sourceIds.map((sourceId,index) => {
        const source = this.source(accountId,id,sourceId,now);
        if (!source) throw new DomainError('memory_source_unavailable');
        const {text,editedAt} = source.message;
        if (historyDigest([sourceId,text,editedAt]) !== input.sourceVersions[index]) throw new DomainError('memory_source_changed');
        if (!claim.run(accountId,id,source.key).changes) throw new DomainError('memory_source_suppressed');
        return source.fingerprint;
      });
      state.records.push({id:randomUUID(),kind:input.kind,text:input.text,sourceIds:input.sourceIds,
        fingerprints,status:'proposed',updatedAt:now});
    } else {
      const record = state.records.find(item => item.id === input.id);
      if (!record) throw new DomainError('memory_not_found',404);
      if ((input.action === 'confirm' || input.action === 'reject') && record.status !== 'proposed')
        throw new DomainError('memory_already_confirmed');
      if (input.action === 'correct') record.text = input.text;
      else if (input.action === 'confirm') record.status = 'confirmed';
      else state.records = state.records.filter(item => item !== record);
      record.updatedAt = now;
    }
    this.save(accountId,id,state);
    return {revision:state.revision,invalidate:wasEnabled || state.replyConsent};
  }
}
