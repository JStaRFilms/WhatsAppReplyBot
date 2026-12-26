import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { CatchUpDigest, CatchUpInput } from './api.ts';
import { DomainError } from './contracts.ts';
import type { Group, MessageSearch } from './message-search.ts';

const Row=z.object({position:z.number().int().safe(),id:z.string(),chat:z.string(),at:z.number(),transport:z.string().min(1)});
const columns=`rowid AS position,id,conversation_id AS chat,json_extract(payload,'$.occurredAt') AS at,
  json_extract(payload,'$.transportId') AS transport`;
const time="json_extract(payload,'$.occurredAt')";
const budget=500;

export function reviewWindow(input:CatchUpInput,asOf:number) {
  const parsed=CatchUpInput.safeParse(input);
  if (!parsed.success || !Number.isSafeInteger(asOf) || asOf<0) throw new DomainError('invalid_review_input',422);
  const {start,end}='lookbackHours' in parsed.data
    ? {start:Math.max(0,asOf-parsed.data.lookbackHours*3_600_000),end:asOf} : parsed.data;
  if (end>asOf || start>=end) throw new DomainError('invalid_review_input',422);
  return {start,end,asOf};
}

export function readCatchUp(db:DatabaseSync,account:string,history:MessageSearch,window:ReturnType<typeof reviewWindow>):CatchUpDigest {
  const {start,end,asOf}=window;
  const rows=db.prepare(`SELECT ${columns} FROM messages INDEXED BY message_search_time
    WHERE account_id=? AND ${time}>=? AND ${time}<? ORDER BY ${time} DESC,id DESC LIMIT ?`).all(account,start,end,budget+1);
  const later=db.prepare(`SELECT ${columns} FROM messages INDEXED BY message_paging
    WHERE account_id=? AND conversation_id=? AND ${time}>=? AND ${time}<=? ORDER BY ${time},id LIMIT ?`);
  const populated=db.prepare('SELECT 1 FROM messages INDEXED BY message_paging WHERE account_id=? AND conversation_id=? LIMIT 1');
  const excluded=new Set<string>(),checked=new Set<string>();
  const items:CatchUpDigest['items']=[];
  let partial=rows.length>budget,remaining=budget;

  // Include timestamp ties. An ID breaks display ties but cannot establish reply order.
  function unanswered(group:Group,at:number) {
    for (const member of group.memberIds) {
      if (!remaining) {partial=true;return false;}
      const records=later.all(account,member,at,asOf,remaining+1);
      if (records.length>remaining) {remaining=0;partial=true;return false;}
      remaining-=records.length;
      for (const record of records) {
        const row=Row.parse(record);
        const {first}=history.eligible(group,row,'activity');
        if (!first || first.occurredAt!==row.at) {partial=true;return false;}
        if (first.direction==='inbound') continue;
        if (!first.media && !first.text.trim() && (first.reaction || first.observedReactions?.length)) continue;
        if (row.at===at || !first.media && !first.text.trim()) partial=true;
        return false;
      }
    }
    return true;
  }

  for (const record of rows.slice(0,budget)) {
    const row=Row.parse(record);
    const group=history.group(row.chat);
    if (!group || group.id.endsWith('@lid')) {partial=true;continue;}
    if (group.blocked) {
      excluded.add(JSON.stringify([group.id,row.transport]));
      continue;
    }
    if (checked.has(group.id)) continue;
    // Raw-only mappings are valid. A message without a contact policy is not.
    if (group.mapped.some(id=>!group.memberIds.includes(id) && populated.get(account,id))) {
      checked.add(group.id);partial=true;continue;
    }
    const {first}=history.eligible(group,row,'activity');
    if (!first || first.occurredAt!==row.at) {partial=true;checked.add(group.id);continue;}
    if (first.direction!=='inbound' || first.authorship!=='contact_written' || first.media || !first.text.trim() || first.id!==row.id) continue;
    checked.add(group.id);
    if (items.length===20 || !Number.isSafeInteger(row.at)) {partial=true;continue;}
    if (unanswered(group,row.at)) items.push({conversationId:group.id,messageId:first.id,occurredAt:row.at,reason:'no_later_reply_found'});
  }
  return CatchUpDigest.parse({...window,incompleteHistory:true,partial,excludedActivity:excluded.size,items});
}
