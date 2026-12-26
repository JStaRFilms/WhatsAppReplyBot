import { OwnerTaskStore } from './owner-tasks.ts';
import { MessageSearch } from './message-search.ts';
import { readCatchUp, reviewWindow } from './catch-up.ts';
import type { CatchUpDigest, CatchUpInput, MessageSearchInput, MessageSearchSource } from './api.ts';
import { WritingGuidanceStore } from './writing-guidance.ts';
import { ContactMemoryStore } from './contact-memory.ts';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { HistoryCursor, historyDigest, eventIdentity, partialMessage, automaticTrigger, type RawHistoryEvidence, type HistorySource } from './history.ts';
import { z } from 'zod';
import { Conversation, Message, Draft, Grant, Outbox, Proposal, DomainError, ImageUpload, AudioUpload, AudioTranscript, AsrSource, AsrProvenance, OutgoingReceipt, type NameSource } from './contracts.ts';

import { ContactInsights, AssistantTurn, OwnerInstructions, ContactNameSettings, ConversationSummary, type ConversationContinuity, type HistoryGroup, type HistoryPage } from './api.ts';
import { CONTEXT_IDLE_MS, CONTEXT_SEED_LIMIT, STYLE_EXAMPLE_LENGTH, STYLE_EXAMPLE_LIMIT, isStyleExample, requiredContextMessageIds } from './context.ts';

const ContextSession = z.object({ startedAt:z.number().nullable(), lastHumanActivityAt:z.number().nullable(),
  needsSeed:z.number(), fence:z.number(), seedIds:z.string().transform(value => z.array(z.string()).parse(JSON.parse(value))) });
const StoredSummary = ConversationSummary.omit({coveredCount:true}).extend({
  sources:z.array(z.object({id:z.string(), fingerprint:z.string()})),
});
type StoredSummary = z.infer<typeof StoredSummary>;
export interface ContextInputs {
  messages: Message[]; examples: Message[]; memberIds: string[];
  validUntil: number;
  summary?: ConversationSummary & {sourceIds:string[]};
}
const summaryInfo = ({text,revision,updatedAt,sources}:StoredSummary): ConversationSummary =>
  ({text,revision,updatedAt,coveredCount:sources.length});
const sessionIdle = (session:z.infer<typeof ContextSession> | undefined, now:number) => !session || session.startedAt === null
  || !!session.needsSeed || now - Math.max(session.startedAt,session.lastHumanActivityAt ?? -Infinity) >= CONTEXT_IDLE_MS;

const Payload = z.object({ payload: z.string() });
const Cached = z.object({ payload_hash: z.string(), result: z.string() });
const AsrRow = z.object({attemptId:z.string(),state:z.enum(['reserved','complete','unknown','suppressed']),
  transcript:z.string().nullable(),provenance:z.string().nullable()});
const UnreadRow = z.object({conversation_id:z.string(),count:z.number()});
// Keep the unread scan on its partial index without re-reading every message payload.
const unreadEligible = `json_extract(payload,'$.direction')='inbound' AND json_extract(payload,'$.source')='live'
  AND COALESCE(json_extract(payload,'$.deleted'),0)=0
  AND COALESCE(json_extract(payload,'$.contentState'),'complete')<>'partial' AND COALESCE(json_extract(payload,'$.contentRecovered'),0)=0
  AND (length(trim(json_extract(payload,'$.text')))>0 OR json_type(payload,'$.media')<>'null' OR json_extract(payload,'$.reaction') IS NOT NULL)`;
const TransportRow = z.object({transportId:z.string()});
const FloorRow = z.object({floor:z.number()});
const PositionRow = z.object({position:z.number()});
const CanonicalRow = z.object({canonical:z.string()});
const RevisionRow = z.object({revision:z.number()});
const StateRow = z.object({revision:z.number(),sourceEpoch:z.number()});
function expectString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid ${field}`);
  return value;
}
function expectNumber(value: unknown, field: string): number {
  if (typeof value !== 'number') throw new Error(`Invalid ${field}`);
  return value;
}
type Table = 'conversations' | 'messages' | 'drafts' | 'delegations' | 'outbox' | 'owner_actions';
type RecordData = Conversation | Message | Draft | Grant | Outbox | Proposal;

// A synchronous read's inputs and derived groups. Discard before any write or await.
export interface HistoryRead {
  accountId: string;
  conversations: Map<string, Conversation>;
  aliases: Map<string, string>;
  aliasesByCanonical: Map<string, string[]>;
  states: Map<string, {revision:number;sourceEpoch:number}>;
  versions: Map<string, number>;
  populated: Set<string>;
  receiptKeys: Set<string>;
  groups: Map<string, HistoryGroup>;
  latest: Map<string, Message | undefined>;
  statements: Map<string, StatementSync>;
}

const threshold=z.number().positive().nullable();
const AiLimits=z.object({warningUsd:threshold,stopUsd:threshold}).strict()
  .refine(({warningUsd,stopUsd})=>warningUsd===null || stopUsd===null || warningUsd<=stopUsd);

export const AI_PROVIDER_TIMEOUT_MS=30_000;
const AI_CALL_LEASE_MS=AI_PROVIDER_TIMEOUT_MS+5_000;

export class AiSpendingError extends DomainError {
  constructor(code:'ai_monthly_limit'|'ai_cost_unknown') { super(code,429); }
}

function utcPeriods(at:number) {
  const date=new Date(at),year=date.getUTCFullYear(),month=date.getUTCMonth();
  const dayStart=Date.UTC(year,month,date.getUTCDate());
  return {dayStart,dayEnd:dayStart+86_400_000,monthStart:Date.UTC(year,month,1),monthEnd:Date.UTC(year,month+1,1)};
}

export class SqliteStore {
  private readonly db: DatabaseSync;
  readonly tasks: OwnerTaskStore;
  readonly memory: ContactMemoryStore;
  readonly guidance: WritingGuidanceStore;
  constructor(path = ':memory:', private readonly monotonicMs = () => Number(process.hrtime.bigint()/1_000_000n)) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
        UNIQUE(account_id,id));
      CREATE TABLE IF NOT EXISTS api_requests (
        account_id TEXT NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
        result TEXT NOT NULL, PRIMARY KEY(account_id,request_id));
      CREATE TABLE IF NOT EXISTS ai_usage (
        account_id TEXT NOT NULL, call_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        started_at INTEGER NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('reply','summary','asr')),
        model TEXT NOT NULL, prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER,
        cost_usd REAL CHECK(cost_usd >= 0), PRIMARY KEY(account_id,call_id));
      CREATE INDEX IF NOT EXISTS ai_usage_chat ON ai_usage(account_id,conversation_id);
      CREATE INDEX IF NOT EXISTS ai_usage_month ON ai_usage(account_id,started_at);
      CREATE TABLE IF NOT EXISTS ai_limits (
        account_id TEXT PRIMARY KEY, warning_usd REAL CHECK(warning_usd>0), stop_usd REAL CHECK(stop_usd>0),
        CHECK(warning_usd<=stop_usd));
      CREATE TABLE IF NOT EXISTS draft_usage (
        account_id TEXT NOT NULL, day INTEGER NOT NULL, conversation_id TEXT NOT NULL,
        attempts INTEGER NOT NULL, background_attempts INTEGER NOT NULL,
        PRIMARY KEY(account_id,day,conversation_id));
      CREATE TABLE IF NOT EXISTS account_settings (
        account_id TEXT PRIMARY KEY, model_consent INTEGER NOT NULL DEFAULT 0 CHECK(model_consent IN (0,1)));
      CREATE TABLE IF NOT EXISTS history_versions (account_id TEXT NOT NULL,conversation_id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(account_id,conversation_id));
      CREATE TABLE IF NOT EXISTS conversation_views (account_id TEXT NOT NULL,conversation_id TEXT NOT NULL,last_rowid INTEGER NOT NULL,PRIMARY KEY(account_id,conversation_id));
      CREATE TABLE IF NOT EXISTS composer_holds (account_id TEXT NOT NULL,conversation_id TEXT NOT NULL,client_id TEXT NOT NULL,has_text INTEGER NOT NULL CHECK(has_text IN (0,1)),PRIMARY KEY(account_id,conversation_id,client_id));
      CREATE TABLE IF NOT EXISTS wa_aliases (account_id TEXT NOT NULL, alias TEXT NOT NULL, canonical TEXT NOT NULL, PRIMARY KEY(account_id,alias));
      CREATE INDEX IF NOT EXISTS wa_aliases_canonical ON wa_aliases(account_id,canonical,alias);
      CREATE TABLE IF NOT EXISTS wa_messages (account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, transport_id TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(account_id,conversation_id,transport_id));
      CREATE TABLE IF NOT EXISTS image_uploads (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL,
        created_at INTEGER NOT NULL, FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));
      CREATE TABLE IF NOT EXISTS audio_uploads (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        mime TEXT NOT NULL, duration REAL NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL,
        FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));
      CREATE TABLE IF NOT EXISTS assistant_turns (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)));`);
    for (const table of ['messages', 'drafts', 'delegations', 'outbox', 'owner_actions'] as const) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));
        CREATE INDEX IF NOT EXISTS ${table}_conversation ON ${table}(account_id,conversation_id);`);
    }
    this.transaction(()=>{
      if(!this.db.prepare('PRAGMA table_info(ai_usage)').all().some(row=>row.name==='active_until')){
        this.db.exec('ALTER TABLE ai_usage ADD COLUMN active_until INTEGER');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS ai_usage_active ON ai_usage(account_id,active_until) WHERE active_until IS NOT NULL');
      // A previous boot can leave deadlines beyond the current clock's maximum lease.
      const now=this.monotonicMs();
      this.db.prepare('UPDATE ai_usage SET active_until=NULL WHERE active_until<=? OR active_until>?').run(now,now+AI_CALL_LEASE_MS);
    });
    const columns = new Set(this.db.prepare('PRAGMA table_info(account_settings)').all().map(row => row.name));
    for (const [column, declaration] of Object.entries({
      owner_instructions: "TEXT NOT NULL DEFAULT ''", owner_instructions_revision: 'INTEGER NOT NULL DEFAULT 0',
      contact_book_names_enabled: 'INTEGER NOT NULL DEFAULT 0', contact_names_revision: 'INTEGER NOT NULL DEFAULT 0',
      phone_names_synced_at: 'INTEGER', phone_names_import_request_id: 'TEXT', release_context_version: 'INTEGER NOT NULL DEFAULT 0',
      history_projection_version: 'INTEGER NOT NULL DEFAULT 0', media_cache_id: 'TEXT',
    })) if (!columns.has(column)) this.db.exec(`ALTER TABLE account_settings ADD COLUMN ${column} ${declaration}`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS contact_names (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL, updated_at INTEGER NOT NULL, phone_import_request_id TEXT,
      PRIMARY KEY(account_id,conversation_id,source),
      FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));
      CREATE TABLE IF NOT EXISTS wa_receipts (
      account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, transport_id TEXT NOT NULL,
      level TEXT NOT NULL, observed_at INTEGER NOT NULL, source TEXT NOT NULL,
      PRIMARY KEY(account_id,conversation_id,transport_id),
      FOREIGN KEY(account_id,conversation_id) REFERENCES conversations(account_id,id));`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS history_group_state (account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
        revision INTEGER NOT NULL, source_epoch INTEGER NOT NULL, PRIMARY KEY(account_id,conversation_id));
      CREATE TABLE IF NOT EXISTS context_sessions (
        account_id TEXT NOT NULL,conversation_id TEXT NOT NULL,started_at REAL,last_human_activity_at REAL,
        needs_seed INTEGER NOT NULL DEFAULT 1,fence INTEGER NOT NULL DEFAULT 0,seed_ids TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY(account_id,conversation_id));
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        account_id TEXT NOT NULL,conversation_id TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT CHECK(json_valid(payload)),
        PRIMARY KEY(account_id,conversation_id));
      CREATE UNIQUE INDEX IF NOT EXISTS message_account_id ON messages(account_id,id);
      CREATE TABLE IF NOT EXISTS message_views (account_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(account_id,message_id),
        FOREIGN KEY(account_id,message_id) REFERENCES messages(account_id,id));
      CREATE TABLE IF NOT EXISTS message_search_epochs (account_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS message_search_time ON messages(account_id,json_extract(payload,'$.occurredAt'),id);
      CREATE INDEX IF NOT EXISTS message_search_fence ON messages(account_id);
      CREATE INDEX IF NOT EXISTS message_paging ON messages(account_id,conversation_id,json_extract(payload,'$.occurredAt'),id);
      CREATE INDEX IF NOT EXISTS message_time ON messages(account_id,conversation_id,json_extract(payload,'$.occurredAt') DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS message_transport_id ON messages(
        account_id,conversation_id,json_extract(payload,'$.transportId'));
      CREATE INDEX IF NOT EXISTS message_unread ON messages(account_id,conversation_id,id) WHERE ${unreadEligible};
      CREATE UNIQUE INDEX IF NOT EXISTS outbox_request_id ON outbox(account_id,json_extract(payload,'$.requestId'));
      CREATE UNIQUE INDEX IF NOT EXISTS active_grant ON delegations(account_id,conversation_id)
        WHERE json_extract(payload,'$.state')='active';
      CREATE TABLE IF NOT EXISTS asr_attempts (
        account_id TEXT NOT NULL,profile_id TEXT NOT NULL,source_key TEXT NOT NULL,content_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,message_id TEXT NOT NULL,transport_id TEXT NOT NULL,attempt_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('reserved','complete','unknown','suppressed')),
        transcript TEXT CHECK(transcript IS NULL OR json_valid(transcript)),provenance TEXT CHECK(provenance IS NULL OR json_valid(provenance)),
        expires_at REAL,last_used REAL NOT NULL,PRIMARY KEY(account_id,profile_id,source_key,content_id));
      CREATE INDEX IF NOT EXISTS asr_source ON asr_attempts(account_id,conversation_id,transport_id);
      UPDATE asr_attempts SET state='unknown' WHERE state='reserved';`);
    this.transaction(()=>{
      const existed=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox_transports'").get();
      this.db.exec(`CREATE TABLE IF NOT EXISTS outbox_transports (
        outbox_id TEXT NOT NULL, component_index INTEGER NOT NULL,
        account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, transport_id TEXT NOT NULL,
        PRIMARY KEY(outbox_id,component_index)) WITHOUT ROWID;`);
      if (!existed) {
        this.db.exec(`INSERT INTO outbox_transports(outbox_id,component_index,account_id,conversation_id,transport_id)
          SELECT o.id,p.key,o.account_id,o.conversation_id,json_extract(p.value,'$.transportId')
          FROM outbox o,json_each(o.payload,'$.components') p
          WHERE json_type(o.payload,'$.components')='array'
            AND CASE WHEN p.type='object' THEN json_type(p.value,'$.transportId') END='text'`);
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS outbox_transports_lookup
          ON outbox_transports(account_id,conversation_id,transport_id);
        CREATE TRIGGER IF NOT EXISTS outbox_transports_insert AFTER INSERT ON outbox BEGIN
          DELETE FROM outbox_transports WHERE outbox_id=NEW.id;
          INSERT INTO outbox_transports(outbox_id,component_index,account_id,conversation_id,transport_id)
            SELECT NEW.id,p.key,NEW.account_id,NEW.conversation_id,json_extract(p.value,'$.transportId')
            FROM json_each(NEW.payload,'$.components') p
            WHERE json_type(NEW.payload,'$.components')='array'
              AND CASE WHEN p.type='object' THEN json_type(p.value,'$.transportId') END='text';
        END;
        CREATE TRIGGER IF NOT EXISTS outbox_transports_update AFTER UPDATE ON outbox
        WHEN OLD.id IS NOT NEW.id OR OLD.account_id IS NOT NEW.account_id
          OR OLD.conversation_id IS NOT NEW.conversation_id OR OLD.payload IS NOT NEW.payload BEGIN
          DELETE FROM outbox_transports WHERE outbox_id IN (OLD.id,NEW.id);
          INSERT INTO outbox_transports(outbox_id,component_index,account_id,conversation_id,transport_id)
            SELECT NEW.id,p.key,NEW.account_id,NEW.conversation_id,json_extract(p.value,'$.transportId')
            FROM json_each(NEW.payload,'$.components') p
            WHERE json_type(NEW.payload,'$.components')='array'
              AND CASE WHEN p.type='object' THEN json_type(p.value,'$.transportId') END='text';
        END;
        CREATE TRIGGER IF NOT EXISTS outbox_transports_delete AFTER DELETE ON outbox BEGIN
          DELETE FROM outbox_transports WHERE outbox_id=OLD.id;
        END;`);
    });
    this.tasks = new OwnerTaskStore(this.db,this,(account,member,id,now)=>
      this.searchRead(account,now,reader=>reader.ordinaryText(member,id)));
    this.memory = new ContactMemoryStore(this.db,this);
    this.guidance = new WritingGuidanceStore(this.db,this);
    this.pruneAsr(Date.now());
  }
  private asrKey(source:AsrSource):string {
    return historyDigest([source.conversationId,source.messageId,source.transportId]);
  }
  pruneAsr(now:number):void {
    this.db.prepare(`UPDATE asr_attempts SET state='suppressed',transcript=NULL,provenance=NULL
      WHERE expires_at IS NOT NULL AND expires_at<=? AND state IN ('reserved','complete','unknown')`).run(now);
  }
  asrAttempt(input:AsrSource,now:number) {
    const source=AsrSource.parse(input);this.pruneAsr(now);
    const row=this.db.prepare(`SELECT attempt_id AS attemptId,state,transcript,provenance FROM asr_attempts
      WHERE account_id=? AND profile_id=? AND source_key=? AND content_id=?`)
      .get(source.accountId,source.profileId,this.asrKey(source),source.contentId);
    if(!row)return undefined;
    const saved=AsrRow.parse(row);
    if(saved.state==='complete' && saved.transcript!==null){
      this.db.prepare('UPDATE asr_attempts SET last_used=? WHERE account_id=? AND attempt_id=?').run(now,source.accountId,saved.attemptId);
      return {...saved,transcript:AudioTranscript.parse(JSON.parse(saved.transcript)),
        provenance:saved.provenance===null ? null : AsrProvenance.parse(JSON.parse(saved.provenance))};
    }
    return {...saved,transcript:null,provenance:null};
  }
  reserveAsr(input:AsrSource,expiresAt:number|null,now:number):string {
    const source=AsrSource.parse(input);
    return this.transaction(()=>{
      this.pruneAsr(now);
      if(expiresAt!==null && expiresAt<=now)throw new DomainError('audio_source_unavailable',410);
      if(this.asrAttempt(source,now))throw new DomainError('audio_attempt_unavailable',409);
      const count=this.db.prepare('SELECT COUNT(*) AS count FROM asr_attempts WHERE account_id=?').get(source.accountId);
      if(z.object({count:z.number()}).parse(count).count>=10000)throw new DomainError('audio_attempt_capacity',503);
      const id=randomUUID();
      this.db.prepare(`INSERT INTO asr_attempts(account_id,profile_id,source_key,content_id,conversation_id,message_id,
        transport_id,attempt_id,state,expires_at,last_used) VALUES(?,?,?,?,?,?,?,?,'reserved',?,?)`)
        .run(source.accountId,source.profileId,this.asrKey(source),source.contentId,source.conversationId,source.messageId,source.transportId,id,expiresAt,now);
      return id;
    });
  }
  reserveAsrRetry(source:AsrSource,previousId:string,now:number):string {
    const id=randomUUID();
    // Consume this exact confirmation even if the new attempt also ends unknown.
    const updated=this.db.prepare(`UPDATE asr_attempts SET state='reserved',attempt_id=?,last_used=?
      WHERE account_id=? AND profile_id=? AND source_key=? AND content_id=? AND attempt_id=?
      AND state='unknown' AND (expires_at IS NULL OR expires_at>?)`)
      .run(id,now,source.accountId,source.profileId,this.asrKey(source),source.contentId,previousId,now);
    if(!updated.changes)throw new DomainError('audio_attempt_unavailable',409);
    return id;
  }
  completeAsr(input:AsrSource,attemptId:string,transcript:AudioTranscript,provenance:AsrProvenance,now:number):boolean {
    const source=AsrSource.parse(input),text=JSON.stringify(AudioTranscript.parse(transcript)),origin=JSON.stringify(AsrProvenance.parse(provenance));
    return this.transaction(()=>{
      this.pruneAsr(now);
      const updated=this.db.prepare(`UPDATE asr_attempts SET state='complete',transcript=?,provenance=?,last_used=?
        WHERE account_id=? AND profile_id=? AND source_key=? AND content_id=? AND attempt_id=? AND state='reserved'`)
        .run(text,origin,now,source.accountId,source.profileId,this.asrKey(source),source.contentId,attemptId);
      if(!updated.changes)return false;
      const retained=this.db.prepare(`SELECT account_id AS accountId,attempt_id AS id,length(CAST(transcript AS BLOB)) AS bytes
        FROM asr_attempts WHERE transcript IS NOT NULL ORDER BY last_used DESC,rowid DESC`).all();
      let count=0,bytes=0;
      for(const row of retained){
        const item=z.object({accountId:z.string(),id:z.string(),bytes:z.number()}).parse(row);count++;bytes+=item.bytes;
        if(count>1000 || bytes>4*1024*1024)this.db.prepare(`UPDATE asr_attempts SET state='suppressed',transcript=NULL,provenance=NULL
          WHERE account_id=? AND attempt_id=?`).run(item.accountId,item.id);
      }
      return true;
    });
  }
  cancelUndispatchedAsr(accountId:string,attemptId:string):void {
    this.db.prepare("DELETE FROM asr_attempts WHERE account_id=? AND attempt_id=? AND state='reserved'").run(accountId,attemptId);
  }
  unknownAsr(accountId:string,attemptId:string):void {
    this.db.prepare(`UPDATE asr_attempts SET state='unknown',transcript=NULL,provenance=NULL
      WHERE account_id=? AND attempt_id=? AND state='reserved'`).run(accountId,attemptId);
  }
  suppressAsr(accountId:string,conversationId?:string,transportId?:string):void {
    const members=conversationId===undefined ? undefined : JSON.stringify(this.historyGroup(accountId,conversationId).memberIds);
    this.db.prepare(`UPDATE asr_attempts SET state='suppressed',transcript=NULL,provenance=NULL WHERE account_id=?
      ${members===undefined ? '' : 'AND conversation_id IN (SELECT value FROM json_each(?))'} ${transportId===undefined ? '' : 'AND transport_id=?'}`)
      .run(accountId,...(members===undefined?[]:[members]),...(transportId===undefined?[]:[transportId]));
  }
  invalidateAsrContent(input:AsrSource):void {
    const source=AsrSource.parse(input);
    this.db.prepare(`UPDATE asr_attempts SET state='suppressed',transcript=NULL,provenance=NULL
      WHERE account_id=? AND profile_id=? AND source_key=? AND content_id<>?`)
      .run(source.accountId,source.profileId,this.asrKey(source),source.contentId);
  }
  // Backend supplies protobuf evidence without introducing transport types into core.
  inspectHistoryRaw: ((payload: string,forTask?:boolean) => RawHistoryEvidence) | undefined;
  private rawEvidence(payload: string | undefined): RawHistoryEvidence {
    if (!payload) return {deleted:false,viewOnce:false,expiresAt:null,mediaIdentity:null};
    if (this.inspectHistoryRaw) return this.inspectHistoryRaw(payload);
    const value: unknown = JSON.parse(payload);
    const record = !!value && typeof value === 'object' ? value as Record<string, unknown> : {};
    return {deleted:record.deleted === true,unverifiedRaw:'protobuf' in record,
      conflict:record.historyConflict === true,
      viewOnce:record.historyViewOnce === true,
      expiresAt:typeof record.historyExpiresAt === 'number' ? record.historyExpiresAt : null,
      mediaIdentity:historyDigest(value)};
  }
  private searchEvidence(payload:string|undefined):RawHistoryEvidence {
    const evidence=this.rawEvidence(payload);
    if (payload && payload.includes('historySearchRestricted') && z.object({historySearchRestricted:z.literal(true)}).safeParse(JSON.parse(payload)).success) {
      const {activityMedia:_media,...restricted}=evidence;
      return {...restricted,searchRestricted:true};
    }
    return evidence;
  }
  private invalidateSearch(accountId:string) {
    this.db.prepare(`INSERT INTO message_search_epochs VALUES(?,1) ON CONFLICT(account_id) DO UPDATE SET epoch=epoch+1`).run(accountId);
  }
  private searchRead<T>(accountId:string,now:number,read:(reader:MessageSearch)=>T):T {
    const nested=this.db.isTransaction;
    try {
      if (!nested) this.db.exec('BEGIN');
      const result=read(new MessageSearch(this.db,accountId,{
        conversation:id=>this.conversation(accountId,id),
        raw:(id,transport)=>{
          const payload=this.waMessage(accountId,id,transport);
          return {present:payload!==undefined,evidence:this.searchEvidence(payload)};
        },
        resolve:(group,copies)=>this.resolveHistorySource(accountId,{id:group.id,memberIds:group.mapped},copies,now),
      }));
      if (!nested) this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (!nested && this.db.isTransaction) this.db.exec('ROLLBACK');
      if (error instanceof DomainError) throw error;
      throw new DomainError('search_unavailable',503);
    }
  }
  catchUp(accountId:string,input:CatchUpInput,asOf:number):CatchUpDigest {
    const window=reviewWindow(input,asOf);
    try {
      return this.searchRead(accountId,asOf,reader=>readCatchUp(this.db,accountId,reader,window));
    } catch { throw new DomainError('review_unavailable',503); }
  }
  searchMessages(accountId:string,input:MessageSearchInput,now=Date.now()) {
    return this.searchRead(accountId,now,reader=>reader.search(input));
  }
  openSearchSource(accountId:string,input:MessageSearchSource,now=Date.now()) {
    return this.searchRead(accountId,now,reader=>reader.open(input));
  }
  historyProjectionVersion(accountId: string): number {
    const row = this.db.prepare('SELECT history_projection_version AS version FROM account_settings WHERE account_id=?').get(accountId);
    return row ? z.object({version:z.number()}).parse(row).version : 0;
  }
  saveHistoryProjectionVersion(accountId: string): void {
    this.db.prepare('INSERT INTO account_settings(account_id,history_projection_version) VALUES(?,1) ON CONFLICT(account_id) DO UPDATE SET history_projection_version=1').run(accountId);
  }
  mediaCacheId(accountId: string): string {
    const saved = this.db.prepare('SELECT media_cache_id AS id FROM account_settings WHERE account_id=?').get(accountId);
    const id = saved ? z.object({id:z.string().nullable()}).parse(saved).id : null;
    if (id) return id;
    this.db.prepare('INSERT INTO account_settings(account_id,media_cache_id) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET media_cache_id=COALESCE(media_cache_id,excluded.media_cache_id)').run(accountId,randomUUID());
    return z.object({id:z.string()}).parse(this.db.prepare('SELECT media_cache_id AS id FROM account_settings WHERE account_id=?').get(accountId)).id;
  }
  historyRead(accountId: string, conversations = this.conversations(accountId)): HistoryRead {
    const aliases = new Map<string,string>(), aliasesByCanonical = new Map<string,string[]>();
    for (const row of this.db.prepare('SELECT alias,canonical FROM wa_aliases WHERE account_id=? ORDER BY alias').all(accountId) as Record<string, unknown>[]) {
      const alias = expectString(row.alias, 'alias'), canonical = expectString(row.canonical, 'canonical');
      aliases.set(alias,canonical);
      const members = aliasesByCanonical.get(canonical);
      if (members) members.push(alias); else aliasesByCanonical.set(canonical,[alias]);
    }
    const states = new Map<string,{revision:number;sourceEpoch:number}>();
    for (const row of this.db.prepare('SELECT conversation_id AS id,revision,source_epoch AS sourceEpoch FROM history_group_state WHERE account_id=?').all(accountId) as Record<string, unknown>[]) {
      states.set(expectString(row.id, 'id'), { revision: expectNumber(row.revision, 'revision'), sourceEpoch: expectNumber(row.sourceEpoch, 'sourceEpoch') });
    }
    const versions = new Map<string,number>();
    for (const row of this.db.prepare('SELECT conversation_id AS id,revision FROM history_versions WHERE account_id=?').all(accountId) as Record<string, unknown>[]) {
      versions.set(expectString(row.id, 'id'), expectNumber(row.revision, 'revision'));
    }
    const populated = new Set<string>();
    for (const row of this.db.prepare('SELECT DISTINCT conversation_id AS id FROM messages WHERE account_id=?').all(accountId) as Record<string, unknown>[]) {
      populated.add(expectString(row.id, 'id'));
    }
    const receiptKeys = new Set<string>();
    for (const row of this.db.prepare('SELECT conversation_id AS chat,transport_id AS transportId FROM wa_receipts WHERE account_id=?').all(accountId) as Record<string, unknown>[]) {
      receiptKeys.add(expectString(row.chat, 'chat')+'\0'+expectString(row.transportId, 'transportId'));
    }
    return {accountId,conversations:new Map(conversations.map(c=>[c.id,c])),aliases,aliasesByCanonical,states,versions,populated,receiptKeys,
      groups:new Map(),latest:new Map(),statements:new Map()};
  }
  private historyStatement(sql: string, read?: HistoryRead): StatementSync {
    const cached = read?.statements.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    read?.statements.set(sql, statement);
    return statement;
  }
  contactInsights(accountId:string,conversationId:string,asOf:number): ContactInsights {
    const empty = () => ({total:0,byDirection:{inbound:0,outbound:0},
      byAuthorship:{owner_written:0,assistant_written:0,owner_edited_assistant:0,contact_written:0,unknown:0}});
    const result:ContactInsights={asOf,coverage:'partial',today:empty(),month:empty(),recorded:empty(),recent:[]};
    // Never evaluate restrictions against a truncated alias set.
    const aliasLimit=8;
    const {canonical,memberIds,aliasCount}=this.historyMembership(accountId,conversationId,undefined,aliasLimit);
    if (aliasCount===aliasLimit) return result;
    const group={id:canonical,memberIds};
    const members=JSON.stringify(memberIds);
    const {dayStart,monthStart}=utcPeriods(asOf);
    // Merge ordered index cursors without OFFSET or materializing message bodies. Charge
    // physical rows, including duplicates and restricted sources, against the budget.
    const budget=500;
    const branch=`SELECT id,json_extract(payload,'$.occurredAt') AS occurred,
      json_extract(payload,'$.transportId') AS transport FROM messages INDEXED BY message_paging
      WHERE account_id=? AND conversation_id=? AND json_extract(payload,'$.occurredAt')<=?`;
    const rows=this.db.prepare(memberIds.map(()=>branch).join(' UNION ALL ')+' ORDER BY occurred DESC,id DESC LIMIT ?')
      .iterate(...memberIds.flatMap(id=>[accountId,id,asOf]),budget+1);
    const copies=this.db.prepare(`SELECT payload FROM messages INDEXED BY message_transport_id
      WHERE account_id=? AND conversation_id IN (SELECT value FROM json_each(?))
      AND json_extract(payload,'$.transportId')=? ORDER BY rowid`);
    // Receipt disambiguation includes mapped aliases even before they have a conversation.
    const receiptAliases=this.db.prepare('SELECT alias FROM wa_aliases WHERE account_id=? AND canonical=? LIMIT ?')
      .all(accountId,canonical,aliasLimit);
    const canCheckReceipts=this.waCanonical(accountId,canonical)===canonical && receiptAliases.length<aliasLimit
      && !this.db.prepare(`SELECT 1 FROM outbox INDEXED BY outbox_conversation WHERE account_id=?
        AND conversation_id IN (SELECT value FROM json_each(?)) LIMIT 1 OFFSET 100`)
        .get(accountId,JSON.stringify([canonical,...receiptAliases.map(row=>row.alias)]));
    let scanned=0;
    for (const row of rows) {
      if (++scanned>budget) return ContactInsights.parse(result);
      const candidates=copies.all(accountId,members,expectString(row.transport,'transport'))
        .map(copy=>Message.parse(JSON.parse(Payload.parse(copy).payload)));
      if (candidates[0]?.id!==row.id) continue;
      const source=this.resolveHistorySource(accountId,group,candidates,asOf);
      if (source?.state!=='available' || partialMessage(source.message)) continue;
      const {occurredAt,direction,authorship,transportId}=source.message;
      const periods=[result.recorded];
      if (occurredAt>=monthStart) periods.push(result.month);
      if (occurredAt>=dayStart) periods.push(result.today);
      for (const counts of periods) {
        counts.total++;
        counts.byDirection[direction]++;
        counts.byAuthorship[authorship]++;
      }
      if (result.recent.length<20) {
        const observed=canCheckReceipts && direction==='outbound' ? this.outgoingReceipt(accountId,canonical,transportId) : undefined;
        result.recent.push({occurredAt,direction,authorship,receipt:observed && observed.observedAt<=asOf ? observed.level : null});
      }
    }
    result.coverage='recorded';
    return ContactInsights.parse(result);
  }
  private historyMembership(accountId:string,conversationId:string,read?:HistoryRead,aliasLimit=-1) {
    const canonicalFor = (id:string) => read ? read.aliases.get(id) ?? id : this.waCanonical(accountId,id);
    const conversation = (id:string) => read ? read.conversations.get(id) : this.conversation(accountId,id);
    const mapped = canonicalFor(conversationId);
    const canonical = (mapped === conversationId || /^\d+@lid$/.test(conversationId))
      && /^\d+@s\.whatsapp\.net$/.test(mapped) && canonicalFor(mapped) === mapped
      && conversation(mapped)?.kind === 'direct' ? mapped : conversationId;
    const existing = read?.groups.get(canonical);
    if (existing) return {mapped,canonical,memberIds:existing.memberIds,existing};
    const aliases = /^\d+@s\.whatsapp\.net$/.test(canonical) && canonicalFor(canonical) === canonical
      && conversation(canonical)?.kind === 'direct'
      ? (read ? read.aliasesByCanonical.get(canonical) ?? []
        : (this.db.prepare('SELECT alias FROM wa_aliases WHERE account_id=? AND canonical=? ORDER BY alias LIMIT ?').all(accountId,canonical,aliasLimit) as Record<string, unknown>[])
          .map(row => expectString(row.alias, 'alias'))) : [];
    const memberIds = [canonical,...aliases.filter(id => /^\d+@lid$/.test(id) && !!conversation(id))].sort();
    return {mapped,canonical,memberIds,aliasCount:aliases.length};
  }
  historyGroup(accountId: string, conversationId: string, read?: HistoryRead): HistoryGroup {
    if (read && read.accountId !== accountId) throw new DomainError('record_scope_conflict',403);
    const saved = read?.groups.get(conversationId);
    if (saved) return saved;
    const {mapped,canonical,memberIds,existing}=this.historyMembership(accountId,conversationId,read);
    if (existing) { read?.groups.set(conversationId,existing); return existing; }
    const conversation = (id:string) => read ? read.conversations.get(id) : this.conversation(accountId,id);
    const readState = read ? read.states.get(canonical) : undefined;
    const versions = readState ?? (read
      ? {revision:Math.max(0,...memberIds.map(id=>read.versions.get(id) ?? 0)),sourceEpoch:0}
      : (() => {
        const state = this.db.prepare('SELECT revision,source_epoch AS sourceEpoch FROM history_group_state WHERE account_id=? AND conversation_id=?').get(accountId,canonical);
        return state ? StateRow.parse(state)
          : {revision:RevisionRow.parse(this.db.prepare('SELECT COALESCE(MAX(revision),0) AS revision FROM history_versions WHERE account_id=? AND conversation_id IN (SELECT value FROM json_each(?))').get(accountId,JSON.stringify(memberIds))).revision,sourceEpoch:0};
      })());
    const last = !read || memberIds.some(id=>read.populated.has(id)) ? this.historyRows(accountId,memberIds,Number.MAX_SAFE_INTEGER,1,undefined,undefined,read)[0] : undefined;
    const aiBlocked = mapped !== conversationId && canonical === conversationId || memberIds.some(id => {
      const c = conversation(id);
      return !c || c.excluded || c.mode === 'never_reply' || c.kind !== 'direct' && !(c.kind === 'unknown' && /^\d+@lid$/.test(id) && canonical !== id);
    });
    const group = {id:canonical,memberIds,...versions,lastMessageId:last?.id ?? null,aiBlocked};
    read?.groups.set(conversationId,group);
    read?.groups.set(canonical,group);
    read?.latest.set(canonical,last);
    return group;
  }
  bumpHistory(accountId: string, conversationId: string, source: boolean, revision = 0, epoch = 0): void {
    const group = this.historyGroup(accountId,conversationId);
    const id = group.id; revision = Math.max(revision,group.revision); epoch = Math.max(epoch,group.sourceEpoch);
    this.db.prepare(`INSERT INTO history_group_state VALUES(?,?,?,?) ON CONFLICT(account_id,conversation_id)
      DO UPDATE SET revision=MAX(revision,?)+1,source_epoch=MAX(source_epoch,?)+?`)
      .run(accountId,id,revision+1,epoch+(source?1:0),revision,epoch,source?1:0);
  }
  private historyRows(accountId: string, memberIds: string[], fence: number, limit: number,
    edge?: {at:number;id:string;direction:'before'|'after'}, filter?:'inbound'|'style', read?: HistoryRead): Message[] {
    const op = edge?.direction === 'after' ? '>' : '<';
    const order = edge?.direction === 'after' ? 'ASC' : 'DESC';
    const members = JSON.stringify(memberIds);
    // The earliest physical row is the representative even when scanning a fenced window.
    const where = edge ? `AND (json_extract(m.payload,'$.occurredAt') ${op} ? OR
      (json_extract(m.payload,'$.occurredAt')=? AND m.id ${op} ?))` : '';
    const params = edge ? [edge.at,edge.at,edge.id] : [];
    const eligibility = filter === 'inbound' ? "AND json_extract(m.payload,'$.direction')='inbound'"
      : filter === 'style' ? `AND json_extract(m.payload,'$.direction')='outbound' AND json_extract(m.payload,'$.authorship')='owner_written'
        AND COALESCE(json_extract(m.payload,'$.media.kind'),'')<>'audio' AND length(json_extract(m.payload,'$.text')) BETWEEN 1 AND ${STYLE_EXAMPLE_LENGTH}` : '';
    // The transport ID index already guarantees uniqueness within one member.
    const dedupe = memberIds.length > 1 ? `AND m.rowid=(SELECT MIN(d.rowid) FROM messages d WHERE d.account_id=m.account_id
      AND d.conversation_id IN (SELECT value FROM json_each(?))
      AND json_extract(d.payload,'$.transportId')=json_extract(m.payload,'$.transportId'))` : '';
    // Keep each member's LIMIT on paging order; the rowid fence otherwise favors a full sort.
    return this.historyStatement(`SELECT result.payload FROM json_each(?) member JOIN messages result ON result.rowid IN (
      SELECT m.rowid FROM messages m INDEXED BY message_paging WHERE m.account_id=? AND m.conversation_id=member.value AND m.rowid<=?
      ${dedupe} ${where} ${eligibility}
      ORDER BY json_extract(m.payload,'$.occurredAt') ${order},m.id ${order} LIMIT ?)
      ORDER BY json_extract(result.payload,'$.occurredAt') ${order},result.id ${order} LIMIT ?`,read)
      .all(members,accountId,fence,...(dedupe ? [members] : []),...params,limit,limit)
      .map(row => this.projectMessage(Message.parse(JSON.parse(Payload.parse(row).payload)),read));
  }
  eventMessages(accountId: string, conversationId: string, transportId: string, read?: HistoryRead): Message[] {
    const group = this.historyGroup(accountId,conversationId,read);
    return this.db.prepare(`SELECT payload FROM messages WHERE account_id=? AND conversation_id IN (SELECT value FROM json_each(?))
      AND json_extract(payload,'$.transportId')=? ORDER BY rowid`).all(accountId,JSON.stringify(group.memberIds),transportId)
      .map(row => this.projectMessage(Message.parse(JSON.parse(Payload.parse(row).payload)),read));
  }
  historySource(accountId: string, conversationId: string, messageId: string, now = Date.now(), read?: HistoryRead, known?: Message): HistorySource | undefined {
    return this.sourceInGroup(accountId,this.historyGroup(accountId,conversationId,read),messageId,now,read,known);
  }
  private sourceInGroup(accountId:string,group:HistoryGroup,messageId:string,now:number,read?:HistoryRead,known?:Message): HistorySource | undefined {
    let original = known && known.id === messageId && known.accountId === accountId ? known : this.message(accountId,messageId);
    if (!original) {
      const reference = /^wa:([^:]+):(.+)$/.exec(messageId);
      if (!reference || !group.memberIds.includes(reference[1] ?? '')) return undefined;
      original = this.eventMessages(accountId,group.id,reference[2] ?? '',read)[0];
    }
    if (!original || !group.memberIds.includes(original.conversationId)) return undefined;
    const candidates = group.memberIds.length === 1 && original.conversationId === group.id
      ? [original] : this.eventMessages(accountId,group.id,original.transportId,read);
    return this.resolveHistorySource(accountId,group,candidates,now,read);
  }
  private resolveHistorySource(accountId:string,group:Pick<HistoryGroup,'id'|'memberIds'>,candidates:Message[],now:number,read?:HistoryRead): HistorySource | undefined {
    const first = candidates[0];
    if (!first) return undefined;
    const evidence = candidates.map(m => this.rawEvidence(this.waMessage(accountId,m.conversationId,m.transportId,read)));
    const allEvidence = group.memberIds.length === 1 && candidates.length === 1 && candidates[0]?.conversationId === group.memberIds[0]
      ? evidence : group.memberIds.map(id => this.rawEvidence(this.waMessage(accountId,id,first.transportId,read)));
    const expires = [...candidates.map(m => m.media?.expiresAt ?? null),...allEvidence.map(e => e.expiresAt)].filter((n): n is number => n !== null);
    const expiresAt = expires.length ? Math.min(...expires) : null;
    const identity = (m: Message, i: number) => {
      // Quote normalization only needs identity, never the quoted contact's content.
      const quote = m.quotedMessageId ? this.db.prepare(`SELECT conversation_id AS conversationId,
        json_extract(payload,'$.transportId') AS transportId FROM messages WHERE account_id=? AND id=?`).get(accountId,m.quotedMessageId) : undefined;
      const ref = m.quotedMessageId ? /^wa:([^:]+):(.+)$/.exec(m.quotedMessageId) : null;
      const transport = quote && typeof quote.conversationId==='string' && group.memberIds.includes(quote.conversationId) ? quote.transportId
        : ref && group.memberIds.includes(ref[1] ?? '') ? ref[2] : undefined;
      return eventIdentity({...m,quotedMessageId:transport ? 'wa:'+group.id+':'+transport : m.quotedMessageId},evidence[i]?.mediaIdentity ?? null);
    };
    const recoveredPartial = (m:Message,i:number) => first.contentRecovered && partialMessage(m)
      && m.direction===first.direction && m.occurredAt===first.occurredAt && m.authorship===first.authorship && m.source===first.source
      && (!m.quotedMessageId || identity({...first,quotedMessageId:m.quotedMessageId},0)===identity(first,0))
      && (!evidence[i]?.mediaIdentity || evidence[i]?.mediaIdentity===evidence[0]?.mediaIdentity);
    const invalidSource = candidates.some(m=>{
      const mapped = read ? (read.aliases.get(m.conversationId) ?? m.conversationId) : this.waCanonical(accountId,m.conversationId);
      const kind = (read ? read.conversations.get(m.conversationId) : this.conversation(accountId,m.conversationId))?.kind;
      return mapped!==m.conversationId && (!/^\d+@lid$/.test(m.conversationId) || mapped!==group.id
        || kind!=='direct' && kind!=='unknown');
    });
    const state = candidates.some(m => m.deleted) || allEvidence.some(e => e.deleted) ? 'deleted'
      : candidates.some(m => m.media?.viewOnce) || allEvidence.some(e => e.viewOnce) ? 'view_once'
      : candidates.some(m => m.media?.access === 'expired') || expiresAt !== null && expiresAt <= now ? 'expired'
      : invalidSource || allEvidence.some(e => e.conflict) || candidates.some((m,i) => !recoveredPartial(m,i) && identity(m,i) !== identity(first,0)) ? 'conflict' : 'available';
    let message = first;
    if (state !== 'available') {
      const {outgoingReceipt:_receipt,...unavailable}=first;
      message = {...unavailable,...(state === 'deleted' ? {deleted:true as const} : {}),text:state === 'deleted' ? '[Message deleted]' : '[Source unavailable]',
        media:null,reaction:null,observedReactions:[],quotedMessageId:null};
    }
    else if (first.media) message = {...first,media:{...first.media,expiresAt}};
    return {message,accountId,conversationId:first.conversationId,messageId:first.id,transportId:first.transportId,
      ...(allEvidence.some(e => e.unverifiedRaw) ? {unverifiedRaw:true} : {}),
      candidateIds:candidates.map(m => m.id),state,expiresAt};
  }
  private historyMessage(accountId: string, conversationId: string, message: Message, now: number, read?: HistoryRead): Message {
    const group = this.historyGroup(accountId,conversationId,read);
    const source = this.sourceInGroup(accountId,group,message.id,now,read,message);
    return this.withCanonicalQuote(accountId,group,source?.message ?? message,now,read);
  }
  private withCanonicalQuote(accountId:string,group:HistoryGroup,message:Message,now:number,read?:HistoryRead):Message {
    if (!message.quotedMessageId) return message;
    const quote = this.sourceInGroup(accountId,group,message.quotedMessageId,now,read);
    return {...message,quotedMessageId:quote?.state === 'available' ? quote.messageId : message.quotedMessageId};
  }
  historyPage(accountId: string, conversationId: string,
    input: {limit?:number|undefined;before?:string|undefined;after?:string|undefined;around?:string|undefined} = {}, now = Date.now()): HistoryPage {
    const group = this.historyGroup(accountId,conversationId);
    if (!this.conversation(accountId,conversationId)) throw new DomainError('conversation_not_found',404);
    const limit = input.around !== undefined ? Math.min(input.limit ?? 50,50) : input.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || [input.before,input.after,input.around].filter(v => v !== undefined).length > 1) throw new DomainError('invalid_history_page',422);
    const digest = historyDigest(group.memberIds);
    let fence = z.object({fence:z.number()}).parse(this.db.prepare(`SELECT COALESCE(MAX((SELECT MAX(rowid) FROM messages
      WHERE account_id=? AND conversation_id=member.value)),0) AS fence FROM json_each(?) member`).get(accountId,JSON.stringify(group.memberIds))).fence;
    let edge: {at:number;id:string;direction:'before'|'after'} | undefined;
    const cursor = input.before ?? input.after;
    if (cursor !== undefined) {
      if (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new DomainError('invalid_history_cursor',422);
      let parsed: z.infer<typeof HistoryCursor>;
      try { parsed = HistoryCursor.parse(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'))); }
      catch { throw new DomainError('invalid_history_cursor',422); }
      const [,account,id,members,epoch,bound,at,key] = parsed;
      if (account !== accountId || id !== group.id) throw new DomainError('invalid_history_cursor',422);
      if (members !== digest || epoch !== group.sourceEpoch) throw new DomainError('history_cursor_stale');
      if (bound > fence) throw new DomainError('invalid_history_cursor',422);
      const anchor = this.historySource(accountId,conversationId,key,now);
      if (!anchor || anchor.messageId !== key || anchor.message.occurredAt !== at
        || this.historyWatermark(accountId,anchor.conversationId,[key]) > bound) throw new DomainError('invalid_history_cursor',422);
      if (input.before !== undefined) fence = bound;
      edge = {at,id:key,direction:input.after !== undefined ? 'after' : 'before'};
    }
    let rows: Message[];
    if (input.around !== undefined) {
      const source = this.historySource(accountId,conversationId,input.around,now);
      if (!source) throw new DomainError('history_source_unavailable',404);
      const anchor = {at:source.message.occurredAt,id:source.messageId};
      const beforeLimit = Math.floor((limit-1)/2);
      const afterLimit = limit-beforeLimit-1;
      let after = this.historyRows(accountId,group.memberIds,fence,afterLimit,{...anchor,direction:'after'});
      const before = this.historyRows(accountId,group.memberIds,fence,limit-after.length-1,{...anchor,direction:'before'}).reverse();
      if (before.length < beforeLimit && after.length === afterLimit) {
        after = this.historyRows(accountId,group.memberIds,fence,limit-before.length-1,{...anchor,direction:'after'});
      }
      rows = [...before,source.message,...after];
    } else {
      rows = this.historyRows(accountId,group.memberIds,fence,limit+1,edge).slice(0,limit);
      if (edge?.direction !== 'after') rows.reverse();
    }
    const first = rows[0]; const last = rows.at(-1);
    const exists = (m: Message | undefined,direction:'before'|'after') => !!m && this.historyRows(accountId,group.memberIds,
      direction === 'after' ? Number.MAX_SAFE_INTEGER : fence,1,{at:m.occurredAt,id:m.id,direction}).length > 0;
    const encode = (m: Message | undefined) => {
      if (!m) return null;
      const value = Buffer.from(JSON.stringify([1,accountId,group.id,digest,group.sourceEpoch,fence,m.occurredAt,m.id])).toString('base64url');
      if (value.length > 2048) throw new DomainError('invalid_history_cursor',422);
      return value;
    };
    return {conversationId:group.id,messages:rows.map(m => this.historyMessage(accountId,conversationId,m,now)),
      unavailableSourceIds:rows.filter(m => this.historySource(accountId,conversationId,m.id,now)?.state === 'conflict').map(m => m.id),
      revision:group.revision,sourceEpoch:group.sourceEpoch,beforeCursor:encode(first),afterCursor:encode(last),
      hasOlder:exists(first,'before'),hasNewer:exists(last,'after') || !!this.db.prepare(`SELECT 1 FROM messages WHERE account_id=?
        AND conversation_id IN (SELECT value FROM json_each(?)) AND rowid>? LIMIT 1`).get(accountId,JSON.stringify(group.memberIds),fence),latestMessageId:group.lastMessageId};
  }
  private contextSession(accountId:string,id:string) {
    const row = this.db.prepare(`SELECT started_at AS startedAt,last_human_activity_at AS lastHumanActivityAt,
      needs_seed AS needsSeed,fence,seed_ids AS seedIds FROM context_sessions WHERE account_id=? AND conversation_id=?`).get(accountId,id);
    return row ? ContextSession.parse(row) : undefined;
  }
  noteLiveHumanActivity(accountId:string,conversationId:string,now:number,messageId?:string): void {
    const {id} = this.historyGroup(accountId,conversationId);
    if (messageId) this.memory.noteProposalActivity(accountId,id,messageId,now);
    const session = this.contextSession(accountId,id);
    this.db.prepare(`INSERT INTO context_sessions(account_id,conversation_id,last_human_activity_at) VALUES(?,?,?)
      ON CONFLICT(account_id,conversation_id) DO UPDATE SET last_human_activity_at=excluded.last_human_activity_at,needs_seed=?`)
      .run(accountId,id,Math.max(now,session?.lastHumanActivityAt ?? now),sessionIdle(session,now) ? 1 : 0);
  }
  private contextSource(accountId:string,group:HistoryGroup,message:Message,now:number): HistorySource | undefined {
    const source = this.sourceInGroup(accountId,group,message.id,now,undefined,message);
    return source?.state === 'available' && !partialMessage(source.message) ? source : undefined;
  }
  private eligibleHistory(accountId:string,group:HistoryGroup,now:number,limit:number,filter?:'inbound'|'style'): Message[] {
    const result:Message[] = [];
    let edge:{at:number;id:string;direction:'before'} | undefined;
    const batch = filter === 'inbound' ? 1 : limit;
    while (result.length < limit) {
      const rows = this.historyRows(accountId,group.memberIds,Number.MAX_SAFE_INTEGER,batch,edge,filter);
      for (const message of rows) {
        const source = this.contextSource(accountId,group,message,now);
        if (source && (filter !== 'style' || isStyleExample(source.message))) result.push(source.message);
        if (result.length === limit) break;
      }
      const last = rows.at(-1);
      if (!last || rows.length < batch) break;
      edge = {at:last.occurredAt,id:last.id,direction:'before'};
    }
    return result.reverse();
  }
  latestContextInbound(accountId:string,conversationId:string,now:number): Message | undefined {
    return this.eligibleHistory(accountId,this.historyGroup(accountId,conversationId),now,1,'inbound')[0];
  }
  private sessionMessages(accountId:string,group:HistoryGroup,session:z.infer<typeof ContextSession>,now:number): Message[] {
    const rows = this.db.prepare(`SELECT payload FROM messages WHERE account_id=? AND id IN (SELECT value FROM json_each(?))
      UNION ALL SELECT payload FROM messages WHERE account_id=? AND conversation_id IN (SELECT value FROM json_each(?))
        AND rowid>? AND json_extract(payload,'$.source')='live'`).all(accountId,JSON.stringify(session.seedIds),
      accountId,JSON.stringify(group.memberIds),session.fence);
    const messages = new Map<string,Message>();
    for (const row of rows) {
      const message = Message.parse(JSON.parse(Payload.parse(row).payload));
      const source = this.contextSource(accountId,group,message,now);
      if (source) messages.set(source.messageId,source.message);
    }
    return [...messages.values()].sort((a,b) => a.occurredAt-b.occurredAt || a.id.localeCompare(b.id));
  }
  private clearSummaries(accountId:string,id?:string): void {
    this.db.prepare(`UPDATE conversation_summaries SET payload=NULL,revision=revision+1 WHERE account_id=? AND payload IS NOT NULL
      ${id === undefined ? '' : 'AND conversation_id=?'}`).run(accountId,...(id === undefined ? [] : [id]));
  }
  private summaryFingerprint(source:HistorySource): string {
    const m = source.message;
    return historyDigest([eventIdentity(m,null),m.editedAt,m.media?.access]);
  }
  private currentSummary(accountId:string,group:HistoryGroup,now:number): StoredSummary | undefined {
    const row = this.db.prepare('SELECT payload FROM conversation_summaries WHERE account_id=? AND conversation_id=? AND payload IS NOT NULL').get(accountId,group.id);
    if (!row) return undefined;
    const summary = StoredSummary.parse(JSON.parse(Payload.parse(row).payload));
    if (!group.aiBlocked && summary.sources.every(({id,fingerprint}) => {
      const source = this.sourceInGroup(accountId,group,id,now);
      return source?.state === 'available' && source.messageId === id && this.summaryFingerprint(source) === fingerprint;
    })) return summary;
    this.clearSummaries(accountId,group.id);
    this.bumpHistory(accountId,group.id,true);
    return undefined;
  }
  contextSourceEpoch(accountId:string,id:string,now:number): number {
    const group = this.historyGroup(accountId,id);
    this.currentSummary(accountId,group,now);
    this.memory.replyRevision(accountId,group.id,now);
    return this.historyGroup(accountId,id).sourceEpoch;
  }
  saveContextSummary(accountId:string,conversationId:string,now:number,expectedRevision:number|null,text:string,addedIds:string[]): void {
    this.transaction(() => {
      const group = this.historyGroup(accountId,conversationId);
      if (group.aiBlocked || !this.modelConsent(accountId)) throw new DomainError('ai_access_denied',403);
      const previous = this.currentSummary(accountId,group,now);
      if ((previous?.revision ?? null) !== expectedRevision) throw new DomainError('stale_workflow');
      const sources = new Map(previous?.sources.map(source => [source.id,source]));
      for (const id of addedIds) {
        const source = this.sourceInGroup(accountId,group,id,now);
        if (source?.state !== 'available' || source.messageId !== id) throw new DomainError('stale_workflow');
        sources.set(id,{id,fingerprint:this.summaryFingerprint(source)});
      }
      const row = this.db.prepare('SELECT revision FROM conversation_summaries WHERE account_id=? AND conversation_id=?').get(accountId,group.id);
      const revision = (row ? RevisionRow.parse(row).revision : 0) + 1;
      const next = StoredSummary.parse({text,revision,updatedAt:now,sources:[...sources.values()]});
      // Overwrite superseded text. Only its source lineage carries forward.
      this.db.prepare(`INSERT INTO conversation_summaries VALUES(?,?,?,?) ON CONFLICT(account_id,conversation_id)
        DO UPDATE SET revision=excluded.revision,payload=excluded.payload`).run(accountId,group.id,revision,JSON.stringify(next));
    });
  }
  continuity(accountId:string,conversationId:string,now:number): ConversationContinuity {
    if (!this.conversation(accountId,conversationId)) throw new DomainError('conversation_not_found',404);
    const group = this.historyGroup(accountId,conversationId);
    const session = this.contextSession(accountId,group.id);
    const summary = this.currentSummary(accountId,group,now);
    return {session:{state:sessionIdle(session,now) ? 'idle' : 'active',
      messageCount: session?.startedAt != null && !group.aiBlocked ? this.sessionMessages(accountId,group,session,now).length : 0,
      startedAt:session?.startedAt ?? null,lastHumanActivityAt:session?.lastHumanActivityAt ?? null},summary:summary ? summaryInfo(summary) : null};
  }
  resetContinuity(accountId:string,conversationId:string): void {
    const group = this.historyGroup(accountId,conversationId);
    this.clearSummaries(accountId,group.id);
    this.db.prepare('UPDATE context_sessions SET needs_seed=1 WHERE account_id=? AND conversation_id=?').run(accountId,group.id);
    this.bumpHistory(accountId,group.id,true);
  }
  contextMessages(accountId: string, conversationId: string, now = Date.now(), rotateIdle = true): ContextInputs {
    const group = this.historyGroup(accountId,conversationId);
    if (group.aiBlocked) throw new DomainError('ai_access_denied',403);
    let session = this.contextSession(accountId,group.id);
    if (!session || rotateIdle && sessionIdle(session,now)) {
      const fence = expectNumber(this.db.prepare('SELECT COALESCE(MAX(rowid),0) AS fence FROM messages').get()?.fence,'fence');
      const seed = this.eligibleHistory(accountId,group,now,CONTEXT_SEED_LIMIT);
      const inbound = seed.some(m => m.direction === 'inbound') ? undefined : this.latestContextInbound(accountId,group.id,now);
      const seedIds = inbound ? [inbound.id,...seed.slice(-(CONTEXT_SEED_LIMIT-1)).map(m => m.id)] : seed.map(m => m.id);
      this.db.prepare(`INSERT INTO context_sessions VALUES(?,?,?,?,0,?,?) ON CONFLICT(account_id,conversation_id) DO UPDATE SET
        started_at=excluded.started_at,needs_seed=0,fence=excluded.fence,seed_ids=excluded.seed_ids`)
        .run(accountId,group.id,now,session?.lastHumanActivityAt ?? null,fence,JSON.stringify(seedIds));
      session = {startedAt:now,lastHumanActivityAt:session?.lastHumanActivityAt ?? null,needsSeed:0,fence,seedIds};
    }
    const summary = this.currentSummary(accountId,group,now);
    const baseline = this.sessionMessages(accountId,group,session,now);
    const required = requiredContextMessageIds(baseline);
    const covered = new Set(summary?.sources.map(s => s.id));
    const selected = new Map<string,Message>();
    let validUntil = Infinity;
    for (const message of baseline) {
      if (covered.has(message.id) && !required.has(message.id)) continue;
      let current:string|null = message.id;
      const seen = new Set<string>();
      for (let hops=0;current && hops<=6 && !seen.has(current);hops++) {
        seen.add(current);
        const existing = selected.get(current);
        if (existing) { current = existing.quotedMessageId; continue; }
        const source = this.sourceInGroup(accountId,group,current,now);
        if (source?.state !== 'available') break;
        const exact = this.withCanonicalQuote(accountId,group,source.message,now);
        selected.set(exact.id,exact);
        validUntil = Math.min(validUntil,source.expiresAt ?? Infinity);
        current = exact.quotedMessageId;
      }
    }
    const examples = this.eligibleHistory(accountId,group,now,STYLE_EXAMPLE_LIMIT,'style');
    for (const example of examples)
      validUntil = Math.min(validUntil,this.sourceInGroup(accountId,group,example.id,now,undefined,example)?.expiresAt ?? Infinity);
    return {messages:[...selected.values()].sort((a,b) => a.occurredAt-b.occurredAt || a.id.localeCompare(b.id)),examples,validUntil,
      memberIds:group.memberIds,...(summary ? {summary:{...summaryInfo(summary),sourceIds:summary.sources.map(s=>s.id)}} : {})};
  }
  markViewedMessages(accountId: string, conversationId: string, ids: string[]): void {
    if (!ids.length || ids.length > 100) throw new DomainError('invalid_viewed_messages',422);
    const sources = [...new Set(ids)].map(id => {
      if (!this.message(accountId,id)) throw new DomainError('message_not_found',404);
      const source = this.historySource(accountId,conversationId,id);
      if (!source) throw new DomainError('message_not_found',404);
      return source;
    });
    for (const source of sources) for (const id of source.candidateIds) this.db.prepare('INSERT INTO message_views VALUES(?,?) ON CONFLICT DO NOTHING').run(accountId,id);
  }
  close(): void { this.db.close(); }
  saveImageUpload(accountId: string, conversationId: string, upload: ImageUpload, bytes: Uint8Array, createdAt: number): void {
    const metadata = ImageUpload.parse(upload);
    if (!bytes.length || bytes.length > 10*1024*1024) throw new DomainError('image_too_large',413);
    const total = this.db.prepare('SELECT COALESCE(SUM(length(bytes)),0) AS size FROM image_uploads WHERE account_id=?').get(accountId);
    if (z.object({size:z.number()}).parse(total).size + bytes.length > 100*1024*1024) throw new DomainError('upload_storage_full',413);
    this.db.prepare('INSERT INTO image_uploads VALUES(?,?,?,?,?,?,?,?)')
      .run(metadata.id,accountId,conversationId,metadata.mime,metadata.width,metadata.height,bytes,createdAt);
  }
  imageUpload(accountId: string, conversationId: string, id: string): (ImageUpload & { bytes: Uint8Array }) | undefined {
    const row = this.db.prepare('SELECT id,mime,width,height,bytes FROM image_uploads WHERE account_id=? AND conversation_id=? AND id=?')
      .get(accountId,conversationId,id);
    return row ? ImageUpload.extend({bytes:z.instanceof(Uint8Array)}).parse(row) : undefined;
  }
  sentImageIdentity(accountId:string,conversationId:string,transportId:string): {id:string;identity:string;width:number;height:number;size:number}|undefined {
    const row = this.db.prepare(`SELECT u.id,u.width,u.height,length(u.bytes) AS size,r.payload_hash AS identity FROM image_uploads u JOIN outbox o
      ON o.account_id=u.account_id AND o.conversation_id=u.conversation_id JOIN json_each(o.payload,'$.components') p
      ON json_extract(p.value,'$.uploadId')=u.id JOIN api_requests r ON r.account_id=u.account_id AND json_extract(r.result,'$.id')=u.id
      WHERE u.account_id=? AND u.conversation_id=? AND json_extract(o.payload,'$.origin')='owner_manual'
      AND json_extract(p.value,'$.kind')='image' AND json_extract(p.value,'$.state')='accepted'
      AND json_extract(p.value,'$.transportId')=? LIMIT 1`).get(accountId,conversationId,transportId);
    return row ? z.object({id:z.string(),identity:z.string(),width:z.number(),height:z.number(),size:z.number()}).parse(row) : undefined;
  }
  sentImageUpload(accountId:string,conversationId:string,transportId:string):(ImageUpload & {bytes:Uint8Array}) | undefined {
    const row=this.db.prepare(`SELECT u.id,u.mime,u.width,u.height,u.bytes FROM image_uploads u JOIN outbox o
      ON o.account_id=u.account_id AND o.conversation_id=u.conversation_id JOIN json_each(o.payload,'$.components') p
      ON json_extract(p.value,'$.uploadId')=u.id WHERE u.account_id=? AND u.conversation_id=?
      AND json_extract(o.payload,'$.origin')='owner_manual' AND json_extract(p.value,'$.kind')='image'
      AND json_extract(p.value,'$.state')='accepted' AND json_extract(p.value,'$.transportId')=? LIMIT 1`)
      .get(accountId,conversationId,transportId);
    return row ? ImageUpload.extend({bytes:z.instanceof(Uint8Array)}).parse(row) : undefined;
  }
  cleanupImageUploads(accountId: string, before: number): void {
    // Uncertain or unfinished outboxes retain their bytes even across restarts.
    this.db.prepare(`DELETE FROM image_uploads WHERE account_id=? AND created_at<? AND NOT EXISTS (
      SELECT 1 FROM outbox o,json_each(o.payload,'$.components') p WHERE o.account_id=image_uploads.account_id
      AND o.conversation_id=image_uploads.conversation_id AND json_extract(p.value,'$.uploadId')=image_uploads.id
      AND (json_extract(o.payload,'$.state') IN ('queued','dispatching','unknown','partial')
        OR json_extract(p.value,'$.state') IN ('queued','dispatching','unknown')))`)
      .run(accountId,before);
  }
  saveAudioUpload(accountId:string,conversationId:string,upload:AudioUpload,bytes:Uint8Array,createdAt:number):void {
    const metadata=AudioUpload.parse(upload);
    if(!bytes.length || bytes.length>10*1024*1024)throw new DomainError('audio_too_large',413);
    const total=this.db.prepare('SELECT COALESCE(SUM(length(bytes)),0) AS size FROM audio_uploads WHERE account_id=?').get(accountId);
    if(z.object({size:z.number()}).parse(total).size+bytes.length>100*1024*1024)throw new DomainError('upload_storage_full',413);
    this.db.prepare('INSERT INTO audio_uploads VALUES(?,?,?,?,?,?,?)').run(metadata.id,accountId,conversationId,metadata.mime,metadata.duration,bytes,createdAt);
  }
  audioUpload(accountId:string,conversationId:string,id:string):(AudioUpload & {bytes:Uint8Array}) | undefined {
    const row=this.db.prepare('SELECT id,mime,duration,bytes FROM audio_uploads WHERE account_id=? AND conversation_id=? AND id=?').get(accountId,conversationId,id);
    return row ? AudioUpload.extend({bytes:z.instanceof(Uint8Array)}).parse(row) : undefined;
  }
  sentAudioIdentity(accountId:string,conversationId:string,transportId:string): {id:string;identity:string}|undefined {
    const row=this.db.prepare(`SELECT u.id,r.payload_hash AS identity FROM audio_uploads u JOIN outbox o
      ON o.account_id=u.account_id AND o.conversation_id=u.conversation_id JOIN json_each(o.payload,'$.components') p
      ON json_extract(p.value,'$.uploadId')=u.id JOIN api_requests r ON r.account_id=u.account_id AND json_extract(r.result,'$.id')=u.id
      WHERE u.account_id=? AND u.conversation_id=? AND json_extract(o.payload,'$.origin')='owner_manual'
      AND json_extract(p.value,'$.kind')='audio' AND json_extract(p.value,'$.state')='accepted'
      AND json_extract(p.value,'$.transportId')=? LIMIT 1`).get(accountId,conversationId,transportId);
    return row ? z.object({id:z.string(),identity:z.string()}).parse(row) : undefined;
  }
  sentAudioUpload(accountId:string,conversationId:string,transportId:string):(AudioUpload & {bytes:Uint8Array}) | undefined {
    const row=this.db.prepare(`SELECT u.id,u.mime,u.duration,u.bytes FROM audio_uploads u JOIN outbox o
      ON o.account_id=u.account_id AND o.conversation_id=u.conversation_id JOIN json_each(o.payload,'$.components') p
      ON json_extract(p.value,'$.uploadId')=u.id WHERE u.account_id=? AND u.conversation_id=?
      AND json_extract(o.payload,'$.origin')='owner_manual' AND json_extract(p.value,'$.kind')='audio'
      AND json_extract(p.value,'$.state')='accepted' AND json_extract(p.value,'$.transportId')=? LIMIT 1`).get(accountId,conversationId,transportId);
    return row ? AudioUpload.extend({bytes:z.instanceof(Uint8Array)}).parse(row) : undefined;
  }
  cleanupAudioUploads(accountId:string,before:number):void {
    this.db.prepare(`DELETE FROM audio_uploads WHERE account_id=? AND created_at<? AND NOT EXISTS (
      SELECT 1 FROM outbox o,json_each(o.payload,'$.components') p WHERE o.account_id=audio_uploads.account_id
      AND o.conversation_id=audio_uploads.conversation_id AND json_extract(p.value,'$.uploadId')=audio_uploads.id
      AND (json_extract(o.payload,'$.state') IN ('queued','dispatching','unknown','partial')
        OR json_extract(p.value,'$.state') IN ('queued','dispatching','unknown')))` ).run(accountId,before);
  }
  unreadCounts(accountId:string, read = this.historyRead(accountId), now = Date.now()): Record<string,number> {
    const rows=this.db.prepare(`SELECT m.conversation_id,COUNT(*) AS count FROM messages m INDEXED BY message_unread LEFT JOIN conversation_views v
      ON v.account_id=m.account_id AND v.conversation_id=m.conversation_id WHERE m.account_id=? AND m.rowid>COALESCE(v.last_rowid,0)
      AND ${unreadEligible}
      AND NOT EXISTS (SELECT 1 FROM message_views exact WHERE exact.account_id=m.account_id AND exact.message_id=m.id)
      GROUP BY m.conversation_id`).all(accountId);
    const counts: Record<string,number> = {};
    for (const row of rows) {
      const r = UnreadRow.parse(row);
      const id = this.historyGroup(accountId,r.conversation_id,read).id;
      counts[id] = (counts[id] ?? 0)+r.count;
    }
    // Only merged groups with multiple populated members can contain duplicate copies.
    for (const [id, aliases] of read.aliasesByCanonical) {
      if ([id,...aliases].filter(member => read.populated.has(member)).length < 2) continue;
      const group = this.historyGroup(accountId,id,read);
      if (group.id !== id || group.memberIds.length < 2) continue;
      const duplicates = this.db.prepare(`SELECT json_extract(payload,'$.transportId') AS transportId
        FROM messages WHERE account_id=? AND conversation_id IN (SELECT value FROM json_each(?))
        GROUP BY json_extract(payload,'$.transportId') HAVING COUNT(*)>1`).iterate(accountId,JSON.stringify(group.memberIds));
      for (const raw of duplicates) {
        const {transportId} = TransportRow.parse(raw);
        const copies = this.eventMessages(accountId,id,transportId,read);
        if (copies.length < 2) continue;
        const visibility = copies.map(m => {
          const position = this.historyWatermark(accountId,m.conversationId,[m.id]);
          const floor = this.db.prepare('SELECT last_rowid AS floor FROM conversation_views WHERE account_id=? AND conversation_id=?').get(accountId,m.conversationId);
          const viewed = position <= (floor ? FloorRow.parse(floor).floor : 0)
            || !!this.db.prepare('SELECT 1 FROM message_views WHERE account_id=? AND message_id=?').get(accountId,m.id);
          return {viewed,unread:m.direction === 'inbound' && m.source === 'live' && automaticTrigger(m) && !viewed};
        });
        const unread = visibility.filter(value=>value.unread).length;
        const source = this.historySource(accountId,id,copies[0]?.id ?? '',now,read);
        const retained = unread > 0 && !visibility.some(value=>value.viewed) && source?.state === 'available' ? 1 : 0;
        if (unread) counts[id] = Math.max(0,(counts[id] ?? 0)-unread+retained);
      }
    }
    return Object.fromEntries(Object.entries(counts).filter(([,count]) => count > 0));
  }
  historyVersions(accountId:string, read?: HistoryRead): Record<string,number> {
    return Object.fromEntries([...(read?.conversations.values() ?? this.conversations(accountId))].map(c=>[c.id,this.historyGroup(accountId,c.id,read).revision]));
  }
  historyWatermark(accountId:string,conversationId:string,messageIds:string[]): number {
    const row=this.db.prepare('SELECT COALESCE(MAX(rowid),0) AS position FROM messages WHERE account_id=? AND conversation_id=? AND id IN (SELECT value FROM json_each(?))').get(accountId,conversationId,JSON.stringify(messageIds));
    return PositionRow.parse(row).position;
  }
  markViewedPosition(accountId:string,conversationId:string,position:number): void {
    const max=this.db.prepare('SELECT COALESCE(MAX(rowid),0) AS position FROM messages WHERE account_id=? AND conversation_id=?').get(accountId,conversationId);
    if(position>z.object({position:z.number()}).parse(max).position)throw new DomainError('invalid_view_position',422);
    this.db.prepare('INSERT INTO conversation_views VALUES(?,?,?) ON CONFLICT(account_id,conversation_id) DO UPDATE SET last_rowid=MAX(last_rowid,excluded.last_rowid)').run(accountId,conversationId,position);
  }
  markViewed(accountId:string,conversationId:string,messageId:string): void {
    const row=this.db.prepare('SELECT rowid AS position FROM messages WHERE account_id=? AND conversation_id=? AND id=?').get(accountId,conversationId,messageId);
    if(!row)throw new DomainError('message_not_found',404);
    const position=z.object({position:z.number()}).parse(row).position;
    this.db.prepare('INSERT INTO conversation_views VALUES(?,?,?) ON CONFLICT(account_id,conversation_id) DO UPDATE SET last_rowid=MAX(last_rowid,excluded.last_rowid)').run(accountId,conversationId,position);
  }
  setComposer(accountId:string,conversationId:string,clientId:string,hasText:boolean): void {
    this.db.prepare('INSERT INTO composer_holds VALUES(?,?,?,?) ON CONFLICT(account_id,conversation_id,client_id) DO UPDATE SET has_text=excluded.has_text').run(accountId,conversationId,clientId,hasText?1:0);
  }
  clearComposers(accountId:string): void {
    this.db.prepare('DELETE FROM composer_holds WHERE account_id=?').run(accountId);
  }
  hasComposer(accountId:string,conversationId:string): boolean {
    return !!this.db.prepare('SELECT 1 FROM composer_holds WHERE account_id=? AND conversation_id=? AND has_text=1 LIMIT 1').get(accountId,conversationId);
  }
  waCanonical(accountId: string, jid: string): string {
    const row = this.db.prepare('SELECT canonical FROM wa_aliases WHERE account_id=? AND alias=?').get(accountId, jid);
    return row ? CanonicalRow.parse(row).canonical : jid;
  }
  saveWaAlias(accountId: string, alias: string, canonical: string): void {
    if (!this.db.isTransaction) {this.transaction(()=>this.saveWaAlias(accountId,alias,canonical));return;}
    if (alias === canonical || this.waCanonical(accountId,canonical) !== canonical) throw new DomainError('wa_alias_conflict',403);
    const existing = this.waCanonical(accountId, alias);
    if (existing !== alias && existing !== canonical) throw new DomainError('wa_alias_conflict', 403);
    if (existing === canonical) return;
    const previous = this.historyGroup(accountId,alias);
    this.guidance.fence(accountId,'erase',alias);
    this.guidance.fence(accountId,'join',canonical);
    this.memory.resetProposalScope(accountId,alias);
    this.memory.resetProposalScope(accountId,canonical);
    this.db.prepare('INSERT INTO wa_aliases(account_id,alias,canonical) VALUES(?,?,?) ON CONFLICT(account_id,alias) DO NOTHING').run(accountId, alias, canonical);
    this.invalidateSearch(accountId);
    this.tasks.recheck(accountId,alias);
    this.tasks.recheck(accountId,canonical);
    this.bumpHistory(accountId,canonical,true,previous.revision,previous.sourceEpoch);
    const group=this.historyGroup(accountId,canonical);
    if (group.memberIds.includes(alias)) {
      const activity = Math.max(this.contextSession(accountId,alias)?.lastHumanActivityAt ?? -Infinity,
        this.contextSession(accountId,group.id)?.lastHumanActivityAt ?? -Infinity);
      if (Number.isFinite(activity)) this.noteLiveHumanActivity(accountId,group.id,activity);
      this.db.prepare('UPDATE context_sessions SET needs_seed=1 WHERE account_id=? AND conversation_id=?').run(accountId,group.id);
      this.db.prepare('DELETE FROM context_sessions WHERE account_id=? AND conversation_id=?').run(accountId,alias);
      this.clearSummaries(accountId,alias);
      this.currentSummary(accountId,group,-Infinity);
    }
    if (group.aiBlocked) this.memory.revoke(accountId,canonical);
    else this.memory.invalidate(accountId,group.id);
    if(group.aiBlocked)this.suppressAsr(accountId,canonical);
    else for(const row of this.db.prepare(`SELECT message_id AS id FROM asr_attempts WHERE account_id=?
      AND conversation_id IN (SELECT value FROM json_each(?)) AND state IN ('reserved','complete')`).all(accountId,JSON.stringify(group.memberIds))){
      const {id}=z.object({id:z.string()}).parse(row);
      const source=this.historySource(accountId,canonical,id);
      if(source && source.state!=='available')this.suppressAsr(accountId,source.conversationId,source.transportId);
    }
  }
  saveWaMessage(accountId: string, conversationId: string, transportId: string, payload: string): void {
    if (!this.db.isTransaction) {this.transaction(()=>this.saveWaMessage(accountId,conversationId,transportId,payload));return;}
    const previous = this.waMessage(accountId,conversationId,transportId);
    if (previous !== undefined) {
      const old = this.searchEvidence(previous);
      if (old.deleted) payload = JSON.stringify({deleted:true});
      else {
        const next = z.record(z.string(),z.unknown()).parse(JSON.parse(payload));
        // Ordinary media is never searchable, but saving it again is not a restrictive replay.
        const incoming=old.activityMedia || old.plainPlaceholder ? this.searchEvidence(payload) : undefined;
        const ordinaryMedia=incoming?.activityMedia && (old.plainPlaceholder || incoming.mediaIdentity===old.mediaIdentity
          && historyDigest(incoming.activityMedia)===historyDigest(old.activityMedia));
        payload = JSON.stringify({...next,...(old.conflict ? {historyConflict:true} : {}),
          ...(old.searchRestricted && !ordinaryMedia ? {historySearchRestricted:true} : {}),
          ...(old.viewOnce ? {historyViewOnce:true} : {}),...(old.expiresAt !== null ? {historyExpiresAt:Math.min(old.expiresAt,this.rawEvidence(payload).expiresAt ?? Infinity)} : {})});
      }
    }
    if (previous === payload) return;
    this.db.prepare('INSERT INTO wa_messages VALUES(?,?,?,?) ON CONFLICT(account_id,conversation_id,transport_id) DO UPDATE SET payload=excluded.payload').run(accountId, conversationId, transportId, payload);
    this.tasks.recheck(accountId,this.waCanonical(accountId,conversationId),transportId);
    const evidence=this.searchEvidence(payload);
    // A search-only decoder restriction must not invalidate AI or media state.
    const historyState=(raw:RawHistoryEvidence)=>historyDigest({...raw,searchRestricted:undefined,activityMedia:undefined,plainPlaceholder:undefined});
    const sourceChanged = previous !== undefined && historyState(this.rawEvidence(previous)) !== historyState(evidence);
    if (sourceChanged || evidence.deleted || evidence.conflict || evidence.viewOnce || evidence.unverifiedRaw
      || evidence.expiresAt!==null || evidence.searchRestricted) this.invalidateSearch(accountId);
    this.bumpHistory(accountId,conversationId,sourceChanged);
    if (sourceChanged) this.suppressAsr(accountId,conversationId,transportId);
    const message=this.eventMessages(accountId,conversationId,transportId)[0];
    if (sourceChanged || evidence.deleted || evidence.conflict || evidence.viewOnce) {
      const group = this.historyGroup(accountId,conversationId);
      this.currentSummary(accountId,group,-Infinity);
      this.memory.invalidate(accountId,group.id);
    }
    if(evidence.deleted || evidence.viewOnce || evidence.conflict
      || message && this.historySource(accountId,conversationId,message.id)?.state!=='available')this.suppressAsr(accountId,conversationId,transportId);
  }
  waMessage(accountId: string, conversationId: string, transportId: string, read?: HistoryRead): string | undefined {
    const row = this.historyStatement('SELECT payload FROM wa_messages WHERE account_id=? AND conversation_id=? AND transport_id=?',read)
      .get(accountId, conversationId, transportId);
    return row ? Payload.parse(row).payload : undefined;
  }
  modelConsent(accountId: string): boolean {
    const row = this.db.prepare('SELECT model_consent FROM account_settings WHERE account_id=?').get(accountId);
    return row ? z.object({ model_consent: z.number() }).parse(row).model_consent === 1 : false;
  }
  saveModelConsent(accountId: string, consent: boolean): void {
    if(!this.db.isTransaction){this.transaction(()=>this.saveModelConsent(accountId,consent));return;}
    this.db.prepare('INSERT INTO account_settings(account_id,model_consent) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET model_consent=excluded.model_consent')
      .run(accountId, consent ? 1 : 0);
    if (!consent) {
      this.guidance.fence(accountId,'disable');
      this.memory.revoke(accountId);
      this.suppressAsr(accountId);
      this.clearSummaries(accountId);
    }
  }
  ownerInstructions(accountId: string): OwnerInstructions {
    const row = this.db.prepare('SELECT owner_instructions AS text,owner_instructions_revision AS revision FROM account_settings WHERE account_id=?').get(accountId);
    return row ? OwnerInstructions.parse(row) : { text: '', revision: 0 };
  }
  saveOwnerInstructions(accountId: string, value: OwnerInstructions): void {
    this.db.prepare('INSERT INTO account_settings(account_id,owner_instructions,owner_instructions_revision) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE SET owner_instructions=excluded.owner_instructions,owner_instructions_revision=excluded.owner_instructions_revision').run(accountId,value.text,value.revision);
  }
  contactNameSettings(accountId: string): ContactNameSettings {
    const row = this.db.prepare('SELECT contact_book_names_enabled AS enabled,contact_names_revision AS revision,phone_names_synced_at AS lastPhoneSyncAt,phone_names_import_request_id AS lastPhoneImportRequestId FROM account_settings WHERE account_id=?').get(accountId);
    return row ? ContactNameSettings.parse({ ...row, enabled: row.enabled === 1 })
      : { enabled: false, revision: 0, lastPhoneSyncAt: null, lastPhoneImportRequestId: null };
  }
  saveContactNameSettings(accountId: string, value: ContactNameSettings): void {
    this.db.prepare(`INSERT INTO account_settings(account_id,contact_book_names_enabled,contact_names_revision,phone_names_synced_at,phone_names_import_request_id) VALUES(?,?,?,?,?)
      ON CONFLICT(account_id) DO UPDATE SET contact_book_names_enabled=excluded.contact_book_names_enabled,contact_names_revision=excluded.contact_names_revision,phone_names_synced_at=excluded.phone_names_synced_at,phone_names_import_request_id=excluded.phone_names_import_request_id`)
      .run(accountId,value.enabled?1:0,value.revision,value.lastPhoneSyncAt,value.lastPhoneImportRequestId);
  }
  releaseContextVersion(accountId: string): number {
    const row = this.db.prepare('SELECT release_context_version AS version FROM account_settings WHERE account_id=?').get(accountId);
    return row ? z.object({version:z.number()}).parse(row).version : 0;
  }
  saveReleaseContextVersion(accountId: string, version: number): void {
    this.db.prepare('INSERT INTO account_settings(account_id,release_context_version) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET release_context_version=excluded.release_context_version').run(accountId,version);
  }
  contactNames(accountId: string, conversationId: string): {source: NameSource; name: string; updatedAt:number; phoneImportRequestId:string|null}[] {
    return this.db.prepare('SELECT source,name,updated_at AS updatedAt,phone_import_request_id AS phoneImportRequestId FROM contact_names WHERE account_id=? AND conversation_id=?').all(accountId,conversationId)
      .map(row => z.object({source:z.enum(['wa_saved','phone_matched','wa_notify','wa_verified']),name:z.string(),updatedAt:z.number(),phoneImportRequestId:z.string().nullable()}).parse(row));
  }
  saveContactName(accountId: string, conversationId: string, source: NameSource, name: string, updatedAt = Date.now(), phoneImportRequestId: string|null = null): void {
    if (!name) { this.db.prepare('DELETE FROM contact_names WHERE account_id=? AND conversation_id=? AND source=?').run(accountId,conversationId,source); return; }
    this.db.prepare('INSERT INTO contact_names VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,conversation_id,source) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at,phone_import_request_id=excluded.phone_import_request_id').run(accountId,conversationId,source,name,updatedAt,phoneImportRequestId);
  }
  clearContactNames(accountId: string, source: 'wa_saved'|'phone_matched'): void {
    this.db.prepare('DELETE FROM contact_names WHERE account_id=? AND source=?').run(accountId,source);
  }
  outgoingReceipt(accountId: string, conversationId: string, transportId: string, read?: HistoryRead): OutgoingReceipt | undefined {
    const chat = read ? (read.aliases.get(conversationId) ?? conversationId) : this.waCanonical(accountId,conversationId);
    if (read && !read.receiptKeys.has(chat+'\0'+transportId)) return undefined;
    const row = this.db.prepare('SELECT level,observed_at AS observedAt,source FROM wa_receipts WHERE account_id=? AND conversation_id=? AND transport_id=?').get(accountId,chat,transportId);
    if (!row) return undefined;
    const targets = this.db.prepare(`WITH chats AS (SELECT ? AS id UNION SELECT alias FROM wa_aliases WHERE account_id=? AND canonical=?)
      SELECT conversation_id AS chat,'message' AS kind,json_extract(payload,'$.direction') AS direction FROM messages
      WHERE account_id=? AND conversation_id IN (SELECT id FROM chats) AND json_extract(payload,'$.transportId')=?
      UNION ALL SELECT o.conversation_id AS chat,'component' AS kind,'outbound' AS direction FROM outbox o,json_each(o.payload,'$.components') p
      WHERE o.account_id=? AND o.conversation_id IN (SELECT id FROM chats) AND json_extract(p.value,'$.transportId')=?`)
      .all(chat,accountId,chat,accountId,transportId,accountId,transportId);
    if (!targets.length || targets.some(target => target.direction !== 'outbound')
      || targets.filter(target => target.kind === 'message').length > 1 || targets.filter(target => target.kind === 'component').length > 1
      || new Set(targets.map(target => target.chat)).size > 1
      || targets.some(target => typeof target.chat === 'string' && this.rawEvidence(this.waMessage(accountId,target.chat,transportId)).conflict)) return undefined;
    return OutgoingReceipt.parse(row);
  }
  observeOutgoingReceipt(accountId: string, conversationId: string, transportId: string, input: OutgoingReceipt): boolean {
    const receipt = OutgoingReceipt.parse(input);
    return this.transaction(() => {
      const chat = this.conversation(accountId,conversationId);
      if (chat?.kind !== 'direct' || this.waCanonical(accountId,conversationId) !== conversationId) return false;
      const chats = this.conversations(accountId).filter(c => this.waCanonical(accountId,c.id) === conversationId);
      const messages = chats.flatMap(c => this.messages(accountId,c.id)).filter(m => m.transportId === transportId);
      const outboxes = chats.flatMap(c => this.outboxes(accountId,c.id)).filter(o => o.components.some(p => p.transportId === transportId));
      const components = outboxes.flatMap(o => o.components).filter(p => p.transportId === transportId);
      if (chats.some(c => this.rawEvidence(this.waMessage(accountId,c.id,transportId)).conflict)) return false;
      if (messages.length && outboxes.length && messages[0]?.conversationId !== outboxes[0]?.conversationId) return false;
      if (messages.some(m => m.direction !== 'outbound') || messages.length > 1 || components.length > 1
        || !messages.length && !components.some(p => ['dispatching','accepted','unknown'].includes(p.state))) return false;
      const previous = this.outgoingReceipt(accountId,conversationId,transportId);
      const rank = { sent: 1, delivered: 2, read: 3 };
      if (previous && rank[previous.level] >= rank[receipt.level]) return false;
      this.db.prepare('INSERT INTO wa_receipts VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,conversation_id,transport_id) DO UPDATE SET level=excluded.level,observed_at=excluded.observed_at,source=excluded.source')
        .run(accountId,conversationId,transportId,receipt.level,receipt.observedAt,receipt.source);
      this.bumpHistory(accountId,conversationId,false);
      for (const id of new Set([conversationId,...messages.map(m => m.conversationId),...outboxes.map(o => o.conversationId)]))
        this.db.prepare('INSERT INTO history_versions VALUES(?,?,1) ON CONFLICT(account_id,conversation_id) DO UPDATE SET revision=revision+1').run(accountId,id);
      return true;
    });
  }
  mergeReleaseContext(accountId: string, from: string, to: string): void {
    for (const row of this.contactNames(accountId,from)) {
      if (!this.contactNames(accountId,to).some(candidate => candidate.source === row.source)) this.saveContactName(accountId,to,row.source,row.name,row.updatedAt,row.phoneImportRequestId);
    }
    this.db.prepare('DELETE FROM contact_names WHERE account_id=? AND conversation_id=?').run(accountId,from);
    const rows = this.db.prepare('SELECT transport_id,level,observed_at,source FROM wa_receipts WHERE account_id=? AND conversation_id=?').all(accountId,from);
    for (const raw of rows) {
      const row = z.object({transport_id:z.string(),level:OutgoingReceipt.shape.level,observed_at:z.number(),source:OutgoingReceipt.shape.source}).parse(raw);
      if (this.messages(accountId,to).some(m => m.transportId === row.transport_id)
        || this.outboxes(accountId,to).some(o => o.components.some(p => p.transportId === row.transport_id))) {
        this.db.prepare('DELETE FROM wa_receipts WHERE account_id=? AND conversation_id=? AND transport_id=?').run(accountId,to,row.transport_id);
        continue;
      }
      const previous = this.outgoingReceipt(accountId,to,row.transport_id);
      const rank = {sent:1,delivered:2,read:3};
      if (!previous || rank[previous.level] < rank[row.level]) this.db.prepare('INSERT INTO wa_receipts VALUES(?,?,?,?,?,?) ON CONFLICT(account_id,conversation_id,transport_id) DO UPDATE SET level=excluded.level,observed_at=excluded.observed_at,source=excluded.source')
        .run(accountId,to,row.transport_id,row.level,row.observed_at,row.source);
    }
    this.db.prepare('DELETE FROM wa_receipts WHERE account_id=? AND conversation_id=?').run(accountId,from);
  }
  private projectMessage(message: Message, read?: HistoryRead): Message {
    const {outgoingReceipt: _receipt, ...record} = message;
    const receipt = record.direction === 'outbound' ? this.outgoingReceipt(record.accountId,record.conversationId,record.transportId,read) : undefined;
    return receipt ? {...record,outgoingReceipt:receipt} : record;
  }
  private projectOutbox(outbox: Outbox): Outbox {
    return {...outbox,components:outbox.components.map(({outgoingReceipt: _receipt,...part}) => {
      const receipt = part.transportId ? this.outgoingReceipt(outbox.accountId,outbox.conversationId,part.transportId) : undefined;
      return receipt ? {...part,outgoingReceipt:receipt} : part;
    })};
  }
  assistantTurns(accountId: string): AssistantTurn[] {
    return this.db.prepare('SELECT payload FROM assistant_turns WHERE account_id=? ORDER BY rowid DESC LIMIT 100').all(accountId)
      .map(row => AssistantTurn.parse(JSON.parse(Payload.parse(row).payload))).reverse();
  }
  saveAssistantTurn(turn: AssistantTurn): void {
    this.db.prepare('INSERT INTO assistant_turns(id,account_id,payload) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(turn.id, turn.accountId, JSON.stringify(AssistantTurn.parse(turn)));
  }
  transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private read<T>(table: Table, accountId: string, id: string, schema: z.ZodType<T>): T | undefined {
    const row = this.db.prepare(`SELECT payload FROM ${table} WHERE account_id=? AND id=?`).get(accountId, id);
    return row ? schema.parse(JSON.parse(Payload.parse(row).payload)) : undefined;
  }
  private list<T>(table: Table, accountId: string, schema: z.ZodType<T>, conversationId?: string): T[] {
    const where = conversationId === undefined ? 'account_id=?' : 'account_id=? AND conversation_id=?';
    const params = conversationId === undefined ? [accountId] : [accountId, conversationId];
    return this.db.prepare(`SELECT payload FROM ${table} WHERE ${where} ORDER BY rowid`).all(...params)
      .map(row => schema.parse(JSON.parse(Payload.parse(row).payload)));
  }
  private put(table: Table, record: RecordData): void {
    let changes = 0;
    if (table === 'conversations') {
      changes = Number(this.db.prepare(`INSERT INTO conversations(id,account_id,payload) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE account_id=excluded.account_id`)
        .run(record.id, record.accountId, JSON.stringify(record)).changes);
    } else if ('conversationId' in record) {
      changes = Number(this.db.prepare(`INSERT INTO ${table}(id,account_id,conversation_id,payload) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload
        WHERE account_id=excluded.account_id AND conversation_id=excluded.conversation_id`)
        .run(record.id, record.accountId, record.conversationId, JSON.stringify(record)).changes);
    } else { throw new Error('invalid_record_table'); }
    if (!changes) throw new DomainError('record_scope_conflict', 403);
  }
  conversation(accountId: string, id: string): Conversation | undefined { return this.read('conversations', accountId, id, Conversation); }
  duePauses(accountId: string, now: number): Conversation[] {
    return this.db.prepare(`SELECT payload FROM conversations WHERE account_id=? AND (
      json_extract(payload,'$.pause.until')<=? OR json_extract(payload,'$.pause.typingUntil')<=?
      OR json_extract(payload,'$.pause.catchUpMessageId') IS NOT NULL)`)
      .all(accountId,now,now).map(row => Conversation.parse(JSON.parse(Payload.parse(row).payload)));
  }
  conversations(accountId: string): Conversation[] { return this.list('conversations', accountId, Conversation); }
  saveConversation(record: Conversation): void {
    if (!this.db.isTransaction) {this.transaction(()=>this.saveConversation(record));return;}
    const previous = this.conversation(record.accountId,record.id);
    this.put('conversations', Conversation.parse(record));
    const group = this.historyGroup(record.accountId,record.id);
    if (!previous || previous.kind!==record.kind || previous.contactId!==record.contactId) {
      const canonical=this.waCanonical(record.accountId,record.id);
      if (previous && previous.contactId!==record.contactId) this.tasks.reassign(record.accountId,canonical);
      else this.tasks.recheck(record.accountId,canonical);
    }
    if (previous ? previous.contactId!==record.contactId || previous.kind!==record.kind : group.memberIds.length>1)
      this.invalidateSearch(record.accountId);
    if (previous && previous.contactId !== record.contactId) {
      // The verified mapping survives even when the canonical chat stops being direct.
      this.guidance.fence(record.accountId,'erase',this.waCanonical(record.accountId,record.id));
      this.memory.reassign(record.accountId,group.id);
    } else {
      const policyChanged = previous && (previous.kind !== record.kind || previous.mode !== record.mode
        || previous.excluded !== record.excluded || previous.policyVersion !== record.policyVersion);
      if (policyChanged || (!previous && group.id !== record.id))
        this.guidance.fence(record.accountId,group.aiBlocked ? 'disable' : 'policy',group.id);
      if (group.aiBlocked) this.memory.revoke(record.accountId,group.id);
    }
    if(group.aiBlocked) {
      this.suppressAsr(record.accountId,record.id);
      this.clearSummaries(record.accountId,group.id);
    }
    const restrictions = (c: Conversation) => [c.kind,c.mode,c.excluded,c.control,c.hours,
      c.pause ? {...c.pause,catchUpMessageId:null} : null];
    if (previous && JSON.stringify(restrictions(previous)) !== JSON.stringify(restrictions(record))) this.bumpHistory(record.accountId,record.id,true);
  }
  message(accountId:string,id:string):Message | undefined { const message = this.read('messages',accountId,id,Message); return message ? this.projectMessage(message) : undefined; }
  messages(accountId: string, conversationId: string): Message[] { return this.list('messages', accountId, Message, conversationId).map(message => this.projectMessage(message)); }
  recentMessages(accountId: string, conversationId: string, limit = 100, now = Date.now()): Message[] {
    return this.historyPage(accountId,conversationId,{limit},now).messages;
  }
  lastMessages(accountId: string, now = Date.now(), read?: HistoryRead): Message[] {
    if (read) return [...read.conversations.values()].flatMap(c => {
      const group = this.historyGroup(accountId,c.id,read);
      const last = read.latest.get(group.id);
      return group.id === c.id && last ? [this.historyMessage(accountId,c.id,last,now,read)] : [];
    });
    return this.conversations(accountId).filter(c => this.historyGroup(accountId,c.id).id === c.id)
      .flatMap(c => this.historyPage(accountId,c.id,{limit:1},now).messages);
  }
  saveMessage(record: Message): void {
    if (!this.db.isTransaction) {this.transaction(()=>this.saveMessage(record));return;}
    const previous = this.message(record.accountId,record.id);
    const {outgoingReceipt: _receipt,...message}=Message.parse(record);this.put('messages',message);
    this.db.prepare('INSERT INTO history_versions VALUES(?,?,1) ON CONFLICT(account_id,conversation_id) DO UPDATE SET revision=revision+1').run(message.accountId,message.conversationId);
    const content = (m: Message) => [eventIdentity(m,null),m.media,m.contentState,m.contentRecovered,m.editedAt,m.deleted];
    const changed=!!previous && JSON.stringify(content(previous)) !== JSON.stringify(content(message));
    this.bumpHistory(message.accountId,message.conversationId,changed);
    const group = this.historyGroup(message.accountId,message.conversationId);
    this.tasks.recheck(message.accountId,group.id,message.transportId);
    if (previous && previous.transportId!==message.transportId) this.tasks.recheck(message.accountId,group.id,previous.transportId);
    if (changed) this.memory.forgetCandidate(message.accountId,group.id,message.id);
    const duplicate=group.memberIds.length > 1 && !previous && this.eventMessages(message.accountId,group.id,message.transportId).length > 1;
    if (changed || duplicate || previous && previous.transportId!==message.transportId) this.invalidateSearch(message.accountId);
    if (changed || duplicate) {
      this.currentSummary(message.accountId,group,-Infinity);
      this.memory.invalidate(message.accountId,group.id);
    }
    if(changed || message.media?.viewOnce || message.media?.access==='expired')this.suppressAsr(message.accountId,message.conversationId,message.transportId);
  }
  drafts(accountId: string, conversationId?: string): Draft[] { return this.list('drafts', accountId, Draft, conversationId); }
  reviewDrafts(accountId: string, memberIds: string[]): Draft[] {
    return this.db.prepare(`SELECT payload FROM drafts WHERE account_id=?
      AND conversation_id IN (SELECT value FROM json_each(?))
      AND (json_extract(payload,'$.state')='pending' OR
        (json_extract(payload,'$.state')='stale' AND json_extract(payload,'$.reviewHold')=1))
      ORDER BY rowid`).all(accountId,JSON.stringify(memberIds)).map(row=>Draft.parse(JSON.parse(Payload.parse(row).payload)));
  }
  beginAiCall(accountId:string,conversationId:string,purpose:'reply'|'summary'|'asr',model:string) {
    const callId=randomUUID();
    // BEGIN IMMEDIATE serializes admission across connections. Commit before the network call.
    this.transaction(()=>{
      const at=Date.now();
      this.assertAiSpending(accountId,at);
      this.db.prepare(`INSERT INTO ai_usage(account_id,call_id,conversation_id,started_at,purpose,model,active_until)
        VALUES(?,?,?,?,?,?,?)`).run(accountId,callId,conversationId,at,purpose,model,this.monotonicMs()+AI_CALL_LEASE_MS);
    });
    // Keep an unknown-cost row even if the request times out or the process stops.
    return (usage?:{promptTokens:number|null;completionTokens:number|null;totalTokens:number|null;costUsd:number|null})=>{
      this.db.prepare(`UPDATE ai_usage SET active_until=NULL,prompt_tokens=?,completion_tokens=?,total_tokens=?,cost_usd=?
        WHERE account_id=? AND call_id=? AND cost_usd IS NULL AND prompt_tokens IS NULL
          AND completion_tokens IS NULL AND total_tokens IS NULL`)
        .run(usage?.promptTokens ?? null,usage?.completionTokens ?? null,usage?.totalTokens ?? null,usage?.costUsd ?? null,accountId,callId);
    };
  }

  private aiLimits(accountId:string) {
    const row=this.db.prepare('SELECT warning_usd AS warningUsd,stop_usd AS stopUsd FROM ai_limits WHERE account_id=?').get(accountId);
    return AiLimits.parse(row ?? {warningUsd:null,stopUsd:null});
  }

  saveAiLimits(accountId:string,requestId:string,input:unknown,expectedInput:unknown) {
    const limits=AiLimits.parse(input),expected=AiLimits.parse(expectedInput);
    const hash=historyDigest(['ai-limits',limits,expected]);
    return this.transaction(()=>{
      const saved=this.request(accountId,requestId);
      if(saved){
        if(saved.hash!==hash)throw new DomainError('request_id_conflict');
        return AiLimits.parse(saved.result);
      }
      const current=this.aiLimits(accountId);
      if(current.warningUsd!==expected.warningUsd || current.stopUsd!==expected.stopUsd)
        throw new DomainError('ai_limits_changed',409);
      this.db.prepare(`INSERT INTO ai_limits(account_id,warning_usd,stop_usd) VALUES(?,?,?)
        ON CONFLICT(account_id) DO UPDATE SET warning_usd=excluded.warning_usd,stop_usd=excluded.stop_usd`)
        .run(accountId,limits.warningUsd,limits.stopUsd);
      this.saveRequest(accountId,requestId,hash,limits);
      return limits;
    });
  }

  private aiLimitStatus(accountId:string,limits:z.infer<typeof AiLimits>,month:{knownCostUsd:number|null;unknownCostCalls:number}) {
    const {warningUsd,stopUsd}=limits;
    const spent=month.knownCostUsd ?? 0;
    // Decimal costs can sum one floating-point step below the threshold.
    const reached=(limit:number|null)=>limit!==null && limit-spent<=Number.EPSILON*spent;
    const blockedReason=reached(stopUsd) ? 'ai_monthly_limit' :
      stopUsd!==null && (month.unknownCostCalls>0 || this.db.prepare(
        'SELECT 1 FROM ai_usage WHERE account_id=? AND active_until>? LIMIT 1').get(accountId,this.monotonicMs())) ? 'ai_cost_unknown' : null;
    return {...limits,warningReached:reached(warningUsd),blockedReason} as const;
  }

  assertAiSpending(accountId:string,at:number) {
    const limits=this.aiLimits(accountId);
    if(limits.stopUsd===null)return;
    const {monthStart,monthEnd}=utcPeriods(at);
    const month=this.aiUsage(accountId,undefined,monthStart,monthEnd);
    const {blockedReason}=this.aiLimitStatus(accountId,limits,month);
    if(blockedReason)throw new AiSpendingError(blockedReason);
  }

  aiUsagePeriods(accountId:string,at:number,memberIds?:string[]) {
    const periods=utcPeriods(at);
    const today=this.aiUsage(accountId,memberIds,periods.dayStart,periods.dayEnd);
    const month=this.aiUsage(accountId,memberIds,periods.monthStart,periods.monthEnd);
    return {...periods,today,month,lifetime:this.aiUsage(accountId,memberIds),
      ...(memberIds ? {} : {limits:this.aiLimitStatus(accountId,this.aiLimits(accountId),month)})};
  }

  aiUsage(accountId:string,memberIds?:string[],start=Number.MIN_SAFE_INTEGER,end=Number.MAX_SAFE_INTEGER) {
    const rows=this.db.prepare(`SELECT purpose,COUNT(*) AS calls,SUM(cost_usd) AS knownCostUsd,
      COUNT(*)-COUNT(cost_usd) AS unknownCostCalls,SUM(total_tokens) AS reportedTokens
      FROM ai_usage WHERE account_id=? AND started_at>=? AND started_at<? ${memberIds ? 'AND conversation_id IN (SELECT value FROM json_each(?))' : ''}
      GROUP BY purpose ORDER BY purpose`).all(accountId,start,end,...(memberIds ? [JSON.stringify(memberIds)] : []));
    const byPurpose=z.array(z.object({purpose:z.enum(['reply','summary','asr']),calls:z.number(),
      knownCostUsd:z.number().nullable(),unknownCostCalls:z.number(),reportedTokens:z.number().nullable()})).parse(rows);
    return {
      calls:byPurpose.reduce((n,row)=>n+row.calls,0),
      knownCostUsd:byPurpose.every(row=>row.knownCostUsd===null) ? null : byPurpose.reduce((n,row)=>n+(row.knownCostUsd ?? 0),0),
      unknownCostCalls:byPurpose.reduce((n,row)=>n+row.unknownCostCalls,0),
      byPurpose,
    };
  }

  draftUsage(accountId: string, memberIds: string[], day: number): { attempts: number; accountBackgroundAttempts: number } {
    return z.object({attempts:z.number(),accountBackgroundAttempts:z.number()}).parse(this.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN conversation_id IN (SELECT value FROM json_each(?)) THEN attempts ELSE 0 END),0) AS attempts,
      COALESCE(SUM(background_attempts),0) AS accountBackgroundAttempts
      FROM draft_usage WHERE account_id=? AND day=?`).get(JSON.stringify(memberIds),accountId,day));
  }
  recordDraftAttempt(accountId: string, conversationId: string, day: number, background: boolean): void {
    this.db.prepare('DELETE FROM draft_usage WHERE account_id=? AND day<?').run(accountId,day);
    this.db.prepare(`INSERT INTO draft_usage VALUES (?,?,?,1,?) ON CONFLICT(account_id,day,conversation_id) DO UPDATE SET
      attempts=attempts+1, background_attempts=background_attempts+excluded.background_attempts`).run(accountId,day,conversationId,Number(background));
  }
  draft(accountId: string, id: string): Draft | undefined { return this.read('drafts', accountId, id, Draft); }
  saveDraft(record: Draft): void { this.put('drafts', Draft.parse(record)); }
  grants(accountId: string, conversationId?: string): Grant[] { return this.list('delegations', accountId, Grant, conversationId); }
  saveGrant(record: Grant): void { this.put('delegations', Grant.parse(record)); }
  outboxes(accountId: string, conversationId?: string): Outbox[] { return this.list('outbox', accountId, Outbox, conversationId).map(outbox => this.projectOutbox(outbox)); }
  outbox(accountId: string, id: string): Outbox | undefined { const outbox = this.read('outbox', accountId, id, Outbox); return outbox ? this.projectOutbox(outbox) : undefined; }
  saveOutbox(record: Outbox): void {
    if (!this.db.isTransaction) {this.transaction(()=>this.saveOutbox(record));return;}
    const outbox=Outbox.parse(record);
    const previous=this.read('outbox',record.accountId,record.id,Outbox);
    this.put('outbox', {...outbox,components:outbox.components.map(({outgoingReceipt: _receipt,...part}) => part)});
    const transports=new Set([...(previous?.components ?? []),...outbox.components].map(part=>part.transportId));
    for (const id of transports) if (id) this.tasks.recheck(record.accountId,this.waCanonical(record.accountId,record.conversationId),id);
  }
  proposal(accountId: string, id: string): Proposal | undefined { return this.read('owner_actions', accountId, id, Proposal); }
  saveProposal(record: Proposal): void { this.put('owner_actions', Proposal.parse(record)); }
  request(accountId: string, id: string): { hash: string; result: unknown } | undefined {
    const row = this.db.prepare('SELECT payload_hash,result FROM api_requests WHERE account_id=? AND request_id=?').get(accountId, id);
    if (!row) return undefined;
    const saved = Cached.parse(row);
    return { hash: saved.payload_hash, result: JSON.parse(saved.result) };
  }
  updateRequestResult(accountId: string, id: string, result: unknown): void {
    this.db.prepare('UPDATE api_requests SET result=? WHERE account_id=? AND request_id=?').run(JSON.stringify(result),accountId,id);
  }
  saveRequest(accountId: string, id: string, hash: string, result: unknown): void {
    this.db.prepare('INSERT INTO api_requests(account_id,request_id,payload_hash,result) VALUES(?,?,?,?)')
      .run(accountId, id, hash, JSON.stringify(result));
  }
}
