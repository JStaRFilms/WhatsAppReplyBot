import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { HistoryPage, MessageSearchInput, MessageSearchPage, MessageSearchSource, type MessageSearchHit } from './api.ts';
import { DomainError, Message, type Conversation } from './contracts.ts';
import { historyDigest, partialMessage, type HistorySource, type RawHistoryEvidence } from './history.ts';

const key = randomBytes(32);
const sign = (value:unknown) => createHmac('sha256',key).update(JSON.stringify(value)).digest('base64url');
const budget = 500;
const Row = z.object({position:z.number().int().safe(),id:z.string(),at:z.number(),chat:z.string()});
type Row = z.infer<typeof Row>;
export type Group = {blocked:boolean; id:string; memberIds:string[]; mapped:string[]; contacts:[string,string,Conversation['kind']][]; sourceEpoch:number; revision:number};
type Evidence = {
  conversation:(id:string)=>Conversation|undefined;
  raw:(id:string,transport:string)=>{present:boolean;evidence:RawHistoryEvidence};
  resolve:(group:Group,copies:Message[])=>HistorySource|undefined;
};
const invalidCursor = () => new DomainError('invalid_search_cursor',422);
const unavailable = () => new DomainError('search_unavailable',503);
const changed = () => new DomainError('search_source_changed');

function excerpt(text:string,pattern:RegExp) {
  const match=pattern.exec(text);
  if (!match) return;
  const before=Array.from(text.slice(0,match.index)).slice(-56).join('');
  return Array.from(before+text.slice(match.index,match.index+480)).slice(0,240).join('');
}

// Request-local. Never project receipts here: their outbox disambiguation can scan a whole chat.
export class MessageSearch {
  constructor(private db:DatabaseSync,private account:string,private evidence:Evidence) {}

  private groups=new Map<string,Group>();
  group(chat:string):Group|undefined {
    const cached=this.groups.get(chat);
    if (cached) return cached;
    const canonical=(id:string)=>this.db.prepare('SELECT canonical FROM wa_aliases WHERE account_id=? AND alias=?').get(this.account,id)?.canonical ?? id;
    const id=canonical(chat);
    if (typeof id!=='string' || canonical(id)!==id) return;
    const aliases=this.db.prepare('SELECT alias FROM wa_aliases WHERE account_id=? AND canonical=? ORDER BY alias LIMIT 8').all(this.account,id);
    if (aliases.length>=8 || aliases.length && !/^\d+@s\.whatsapp\.net$/.test(id)) return;
    const mapped=[id], memberIds:string[]=[], contacts:Group['contacts']=[];
    for (const {alias} of aliases) {
      if (typeof alias!=='string' || !/^\d+@lid$/.test(alias)
        || this.db.prepare('SELECT 1 FROM wa_aliases WHERE account_id=? AND canonical=? LIMIT 1').get(this.account,alias)) return;
      mapped.push(alias);
    }
    let blocked=false;
    for (const member of mapped) {
      const c=this.evidence.conversation(member);
      if (!c && member!==id) continue;
      if (!c || c.id!==member || c.accountId!==this.account || c.kind!=='direct' && !(member!==id && c.kind==='unknown')) return;
      blocked ||= c.excluded || c.mode==='never_reply';
      memberIds.push(member); contacts.push([member,c.contactId,c.kind]);
    }
    if (!memberIds.includes(chat)) return;
    const state=this.db.prepare('SELECT source_epoch,revision FROM history_group_state WHERE account_id=? AND conversation_id=?').get(this.account,id);
    const revision=state ? Number(state.revision) : Math.max(...memberIds.map(member=>Number(this.db.prepare(
      'SELECT revision FROM history_versions WHERE account_id=? AND conversation_id=?').get(this.account,member)?.revision ?? 0)));
    const group={id,blocked,memberIds:memberIds.sort(),mapped,contacts,revision,sourceEpoch:Number(state?.source_epoch ?? 0)};
    for (const member of memberIds) this.groups.set(member,group);
    return group;
  }

  // Keep the equality and range seeks separate. A tuple/OR on this expression index
  // can walk all newer rows, including every previous page of a timestamp tie.
  private *branch(chat:string|undefined,edge:Row|undefined,newer:boolean,limit:number) {
    const order=newer?'ASC':'DESC', op=newer?'>':'<', at="json_extract(payload,'$.occurredAt')";
    const scope=chat===undefined?'message_search_time WHERE account_id=?':'message_paging WHERE account_id=? AND conversation_id=?';
    const params=chat===undefined?[this.account]:[this.account,chat];
    const sql=`SELECT rowid AS position,id,${at} AS at,conversation_id AS chat FROM messages INDEXED BY ${scope}`;
    if (edge) {
      for (const row of this.db.prepare(`${sql} AND ${at}=? AND id${op}? ORDER BY id ${order} LIMIT ?`).iterate(...params,edge.at,edge.id,limit)) {
        yield Row.parse(row); limit--;
      }
    }
    if (!limit) return;
    const range=edge?` AND ${at}${op}?`:'';
    for (const row of this.db.prepare(`${sql}${range} ORDER BY ${at} ${order},id ${order} LIMIT ?`).iterate(...params,...(edge?[edge.at]:[]),limit)) yield Row.parse(row);
  }

  private *rows(group?:Group,edge?:Row,newer=false,limit=budget+1) {
    const branches=(group?.memberIds ?? [undefined]).map(id=>this.branch(id,edge,newer,limit));
    try {
      const heads=branches.map(b=>b.next().value);
      while (limit-->0) {
        let best:Row|undefined, index=0;
        for (const [i,row] of heads.entries()) {
          if (!row) continue;
          if (!best || (row.at-best.at || Buffer.compare(Buffer.from(row.id),Buffer.from(best.id)))*(newer?-1:1)>0) {
            best=row; index=i;
          }
        }
        if (!best) return;
        yield best;
        heads[index]=branches[index]?.next().value;
      }
    } finally { for (const branch of branches) branch.return(); }
  }

  private copies(group:Group,row:Row) {
    const transport=this.db.prepare("SELECT json_extract(payload,'$.transportId') AS transport FROM messages WHERE account_id=? AND rowid=?").get(this.account,row.position)?.transport;
    if (typeof transport!=='string' || !transport) throw unavailable();
    const lookup=this.db.prepare(`SELECT rowid AS position,id,payload FROM messages INDEXED BY message_transport_id
      WHERE account_id=? AND conversation_id=? AND json_extract(payload,'$.transportId')=?`);
    const records=group.memberIds.flatMap(member=>{
      const record=lookup.get(this.account,member,transport);
      if (!record) return [];
      const message=Message.parse(JSON.parse(z.string().parse(record.payload)));
      if (message.accountId!==this.account || message.conversationId!==member || message.id!==record.id || message.transportId!==transport) throw unavailable();
      return [{position:Number(record.position),message}];
    }).sort((a,b)=>a.position-b.position);
    return records.map(r=>r.message);
  }

  eligible(group:Group,row:Row,mode:'search'|'activity'='search') {
    const copies=this.copies(group,row), first=copies[0];
    if (!first || mode==='search' && first.id!==row.id) return {partial:false};
    if (copies.some(m=>partialMessage(m) || m.source==='unknown')) return {partial:true};
    if (copies.some(m=>m.deleted || m.statusReply || m.statusContext!==null || mode==='search' && (m.media || !m.text.trim()))) return {partial:false};
    const records=group.mapped.map(member=>this.evidence.raw(member,first.transportId));
    const raw=records.map(record=>record.evidence);
    if (raw.some(e=>e.unverifiedRaw || e.conflict)) return {partial:true};
    if (raw.some(e=>e.deleted || e.viewOnce || e.expiresAt!==null)) return {partial:false};
    if (mode==='activity' && first.media) {
      // A mapped alias can carry raw evidence even when it has no normalized copy.
      let identity:string|null=null;
      let timestamp:number|undefined;
      for (const {present,evidence} of records) {
        if (!present) continue;
        const media=evidence.activityMedia;
        if (!media || media.kind!==first.media.kind || media.direction!==first.direction || media.caption!==first.text
          || media.transportId!==first.transportId || !group.mapped.includes(media.chat)
          || identity && evidence.mediaIdentity && identity!==evidence.mediaIdentity
          || timestamp!==undefined && timestamp!==media.timestamp) return {partial:true};
        identity ??= evidence.mediaIdentity;
        timestamp=media.timestamp;
      }
    } else if (raw.some(e=>e.searchRestricted)) return {partial:false};
    const source=this.evidence.resolve(group,copies);
    if (source?.state!=='available' || source.unverifiedRaw || source.expiresAt!==null) return {partial:true};
    return {partial:false,first,copies,version:()=>sign([this.account,group.id,group.contacts,group.mapped,group.sourceEpoch,row.position,copies,raw])};
  }

  ordinaryText(memberId:string,messageId:string) {
    const group=this.group(memberId), row=this.anchor(messageId);
    if (!group || !row || row.chat!==memberId) return;
    const {first,copies}=this.eligible(group,row);
    if (first) return {group,first,copies};
  }

  private anchor(id:string) {
    const row=this.db.prepare(`SELECT rowid AS position,id,json_extract(payload,'$.occurredAt') AS at,conversation_id AS chat
      FROM messages WHERE account_id=? AND id=?`).get(this.account,id);
    return row && Row.parse(row);
  }

  search(input:MessageSearchInput):MessageSearchPage {
    const parsed=MessageSearchInput.safeParse(input);
    if (!parsed.success) throw new DomainError('invalid_search_input',422);
    const {query,conversationId,cursor}=parsed.data;
    const epoch=this.db.prepare('SELECT epoch FROM message_search_epochs WHERE account_id=?').get(this.account)?.epoch ?? 0;
    const tag=(fence:number,row:Row)=>sign([this.account,conversationId,query,epoch,fence,row]);
    let fence=Number(this.db.prepare('SELECT MAX(rowid) AS fence FROM messages INDEXED BY message_search_fence WHERE account_id=?').get(this.account)?.fence ?? 0);
    let edge:Row|undefined;
    if (cursor) {
      try {
        const [bound,position,signature]=z.tuple([z.number().int().safe(),z.number().int().safe(),z.string()]).parse(JSON.parse(Buffer.from(cursor,'base64url').toString()));
        edge=Row.parse(this.db.prepare(`SELECT rowid AS position,id,json_extract(payload,'$.occurredAt') AS at,conversation_id AS chat
          FROM messages WHERE account_id=? AND rowid=?`).get(this.account,position));
        if (bound>fence || tag(bound,edge)!==signature || Buffer.from(JSON.stringify([bound,position,signature])).toString('base64url')!==cursor) throw invalidCursor();
        fence=bound;
      } catch { throw invalidCursor(); }
    }
    const selected=conversationId===undefined?undefined:this.group(conversationId);
    if (conversationId!==undefined && !selected) return {hits:[],partial:true,nextCursor:null};
    const pattern=new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'iu');
    const hits:MessageSearchHit[]=[];
    let partial=false, scanned=0, nextCursor:string|null=null;
    for (const row of this.rows(selected,edge)) {
      if (edge && (scanned===budget || hits.length===20)) {
        nextCursor=Buffer.from(JSON.stringify([fence,edge.position,tag(fence,edge)])).toString('base64url'); break;
      }
      scanned++; edge=row;
      if (row.position>fence) continue;
      const group=selected ?? this.group(row.chat);
      if (!group) { partial=true; continue; }
      const result=this.eligible(group,row);
      partial ||= result.partial;
      if (!result.first) continue;
      const {id,direction,authorship,text,occurredAt}=result.first;
      const snippet=excerpt(text,pattern);
      if (!snippet) continue;
      const hit={conversationId:group.id,memberId:row.chat,messageId:id,sourceEpoch:group.sourceEpoch,sourceVersion:result.version(),
        direction,authorship,occurredAt,snippet};
      if (MessageSearchPage.shape.hits.element.safeParse(hit).success) hits.push(hit); else partial=true;
    }
    return MessageSearchPage.parse({hits,partial,nextCursor});
  }

  open(input:MessageSearchSource):HistoryPage {
    if (!MessageSearchSource.safeParse(input).success) throw new DomainError('invalid_search_input',422);
    const group=this.group(input.memberId), row=this.anchor(input.messageId);
    if (!group || !row || row.chat!==input.memberId || group.id!==input.conversationId || group.sourceEpoch!==input.sourceEpoch) throw changed();
    const result=this.eligible(group,row);
    if (!result.first || result.version()!==input.sourceVersion) throw changed();
    const fence=Math.max(...group.memberIds.map(id=>Number(this.db.prepare(`SELECT MAX(rowid) AS fence FROM messages INDEXED BY messages_conversation
      WHERE account_id=? AND conversation_id=?`).get(this.account,id)?.fence ?? 0)));
    const cursor=(m:Message)=>Buffer.from(JSON.stringify([1,this.account,group.id,historyDigest(group.memberIds),group.sourceEpoch,fence,m.occurredAt,m.id])).toString('base64url');
    const unavailableSourceIds:string[]=[];
    const side=(newer:boolean)=>{
      const messages:Message[]=[];
      let more=false,count=0;
      for (const neighbor of this.rows(group,row,newer,251)) {
        if (++count>250) {more=true;break;}
        const copies=this.copies(group,neighbor);
        if (copies[0]?.id!==neighbor.id) continue;
        if (messages.length===24) {more=true;break;}
        const source=this.evidence.resolve(group,copies);
        if (!source) throw unavailable();
        if (source.state==='conflict') unavailableSourceIds.push(neighbor.id);
        messages.push(source.message);
      }
      return {messages,more};
    };
    const older=side(false),newer=side(true);
    const first=older.messages.at(-1) ?? result.first,last=newer.messages.at(-1) ?? result.first;
    let latestMessageId:string|null=null;
    for (const candidate of this.rows(group)) {
      if (this.copies(group,candidate)[0]?.id===candidate.id) {latestMessageId=candidate.id;break;}
    }
    return HistoryPage.parse({conversationId:group.id,messages:[...older.messages.reverse(),result.first,...newer.messages],unavailableSourceIds,
      revision:group.revision,sourceEpoch:group.sourceEpoch,beforeCursor:cursor(first),afterCursor:cursor(last),
      hasOlder:older.more,hasNewer:newer.more,latestMessageId});
  }
}
