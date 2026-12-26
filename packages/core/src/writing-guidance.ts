import type { DatabaseSync } from 'node:sqlite';
import { WritingGuidance, type WritingGuidanceInput } from './api.ts';
import { DomainError } from './contracts.ts';
import type { SqliteStore } from './store.ts';

export class WritingGuidanceStore {
  constructor(private readonly db:DatabaseSync, private readonly store:SqliteStore) {
    db.exec(`CREATE TABLE IF NOT EXISTS contact_writing_guidance (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '', reply_enabled INTEGER NOT NULL DEFAULT 0 CHECK(reply_enabled IN (0,1)),
      revision INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account_id,conversation_id),
      FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));`);
  }

  // Compare this even when use is off. A disable must not revive an earlier draft.
  generation(accountId:string,id:string):number {
    const row = this.db.prepare('SELECT generation FROM contact_writing_guidance WHERE account_id=? AND conversation_id=?').get(accountId,id);
    return Number(row?.generation ?? 0);
  }

  enabled(accountId:string,id:string):boolean {
    return !!this.db.prepare('SELECT 1 FROM contact_writing_guidance WHERE account_id=? AND conversation_id=? AND reply_enabled=1').get(accountId,id);
  }

  // Insert revision fences for untouched chats too. Identity changes also fence AI work.
  fence(accountId:string,reason:'disable'|'join'|'erase'|'policy',id?:string):void {
    this.db.prepare(`INSERT INTO contact_writing_guidance(account_id,conversation_id,revision,generation)
      SELECT account_id,id,1,:reason IN ('join','erase') FROM conversations
      WHERE account_id=? ${id === undefined ? '' : 'AND id=?'}
      ON CONFLICT(account_id,conversation_id) DO UPDATE SET revision=revision+1,
        generation=generation+CASE :reason WHEN 'policy' THEN 0 WHEN 'disable' THEN reply_enabled ELSE 1 END,
        reply_enabled=CASE WHEN :reason='policy' THEN reply_enabled ELSE 0 END,
        text=CASE WHEN :reason='erase' THEN '' ELSE text END`)
      .run({reason},accountId,...(id === undefined ? [] : [id]));
  }

  inspect(accountId:string,conversationId:string,writing=false,expectedContactId?:string):WritingGuidance {
    const group = this.store.historyGroup(accountId,conversationId);
    const contact=this.store.conversation(accountId,group.id);
    if (!contact) throw new DomainError('conversation_not_found',404);
    if (writing && group.id !== conversationId) throw new DomainError('retired_alias_read_only');
    if (group.aiBlocked || (group.id.includes('@') && !/^\d+@s\.whatsapp\.net$/.test(group.id)))
      throw new DomainError('ai_access_denied',403);
    if (!this.store.modelConsent(accountId)) throw new DomainError('model_consent_required',403);
    if (expectedContactId!==undefined && contact.contactId!==expectedContactId) throw new DomainError('writing_guidance_contact_changed',409);
    const row = this.db.prepare('SELECT text,revision,reply_enabled FROM contact_writing_guidance WHERE account_id=? AND conversation_id=?').get(accountId,group.id);
    return WritingGuidance.parse({text:row?.text ?? '',revision:row?.revision ?? 0,replyEnabled:row?.reply_enabled===1});
  }

  // Workflow.request holds BEGIN IMMEDIATE across the compare, save and replay receipt.
  change(accountId:string,id:string,input:WritingGuidanceInput,expectedContactId?:string) {
    const current = this.inspect(accountId,id,true,expectedContactId);
    if (current.revision !== input.expectedRevision) throw new DomainError('writing_guidance_revision_conflict');
    const {text,replyEnabled} = input;
    const invalidate = current.replyEnabled !== replyEnabled || (replyEnabled && current.text !== text);
    const revision = current.revision+1;
    this.db.prepare(`INSERT INTO contact_writing_guidance(account_id,conversation_id,text,reply_enabled,revision,generation)
      VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,conversation_id) DO UPDATE SET text=excluded.text,
      reply_enabled=excluded.reply_enabled,revision=excluded.revision,generation=generation+excluded.generation`)
      .run(accountId,id,text,Number(replyEnabled),revision,Number(invalidate));
    return {revision,invalidate};
  }
}
