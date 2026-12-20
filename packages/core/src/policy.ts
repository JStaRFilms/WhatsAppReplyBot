import type { Conversation, Grant } from './contracts.ts';

// A snapshot checks many schedules at one instant. Reuse the local hour, not the policy result.
const hourFormatters = new Map<string, { formatter: Intl.DateTimeFormat; last?: { at: number; hour: number } } | null>();
export function inPermittedHours(conversation: Conversation, now: number): boolean {
  if (!conversation.hours) return true;
  const { timezone, start, end } = conversation.hours;
  let entry = hourFormatters.get(timezone);
  if (entry === undefined) {
    try { entry = { formatter: new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }) }; }
    catch { entry = null; }
    if (hourFormatters.size >= 64) hourFormatters.clear();
    hourFormatters.set(timezone, entry);
  }
  if (!entry) return false;
  try {
    if (entry.last?.at !== now) entry.last = { at: now, hour: Number(entry.formatter.format(now)) };
    const { hour } = entry.last;
    if (!Number.isFinite(hour)) return false;
    return start === end || (start < end ? hour >= start && hour < end : hour >= start || hour < end);
  } catch { return false; }
}

export function aiAccess(conversation: Conversation, accountId: string): boolean {
  return conversation.accountId === accountId && conversation.kind === 'direct'
    && !conversation.excluded && conversation.mode !== 'never_reply';
}

export function latestTen(conversations: Conversation[], accountId: string, now: number): string[] {
  return conversations.filter(c => aiAccess(c, accountId) && c.mode === null
    && c.control === 'assistant_allowed' && inPermittedHours(c, now))
    .sort((a, b) => b.lastHumanActivityAt - a.lastHumanActivityAt || a.id.localeCompare(b.id))
    .slice(0, 10).map(c => c.id);
}

export function automaticDecision(
  conversation: Conversation, conversations: Conversation[], accountId: string,
  now: number, source: 'live' | 'backfill' | 'replay' | 'unknown', grant: Grant | undefined,
): 'none' | 'draft' | 'auto' {
  if (source !== 'live' || !aiAccess(conversation, accountId)
    || conversation.control === 'manual' || !inPermittedHours(conversation, now)) return 'none';
  if (conversation.mode === 'auto_reply') {
    return grant?.accountId === accountId && grant.conversationId === conversation.id
      && grant.state === 'active' && (grant.expiresAt===null || grant.expiresAt > now)
      && (grant.maxUnits===null || grant.successfulUnits + grant.reservedUnits < grant.maxUnits) ? 'auto' : 'draft';
  }
  return conversation.mode === 'draft_only'
    || latestTen(conversations, accountId, now).includes(conversation.id) ? 'draft' : 'none';
}
