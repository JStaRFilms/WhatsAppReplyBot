import type { ClientSnapshot } from '@replybot/core/api';
import type { Component, Conversation, Grant, Outbox } from '@replybot/core/contracts';

type Outcomes = Record<Component['state'], number>;
type Allowance = Pick<Grant, 'maxUnits' | 'successfulUnits' | 'reservedUnits' | 'expiresAt'> & {
  expired: boolean;
  remainingUnits: number | null;
  automatic: Outcomes;
  approved: Outcomes;
  evidence: 'empty' | 'consistent' | 'missing' | 'inconsistent';
};

export type DelegationActivity =
  | { status: 'unavailable' }
  | ({ openNeedsOwner: number; handoverHold: boolean } & (
    | { status: 'none' | 'ambiguous' }
    | { status: 'active'; allowance: Allowance }
  ));

function emptyOutcomes(): Outcomes {
  return { queued: 0, dispatching: 0, unknown: 0, accepted: 0, failed: 0, cancelled: 0 };
}

function duplicateIds(records: { id: string }[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { id } of records) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return duplicates;
}

function summarize(grant: Grant, rows: Outbox[], now: number): Allowance {
  const { maxUnits, successfulUnits, reservedUnits, expiresAt } = grant;
  const remaining = maxUnits === null ? null : maxUnits - successfulUnits - reservedUnits;
  const automatic = emptyOutcomes();
  const approved = emptyOutcomes();
  const duplicateRows = duplicateIds(rows);
  const duplicateParts = duplicateIds(rows.flatMap(row => row.components));
  let inconsistent = remaining !== null && remaining < 0;
  for (const row of rows) {
    // Never choose between conflicting copies by snapshot order.
    if (!row.id || duplicateRows.has(row.id)) {
      inconsistent = true;
      continue;
    }
    if (!row.components.length || row.units !== row.components.length) inconsistent = true;
    const counts = row.origin === 'assistant_auto' ? automatic : approved;
    for (const part of row.components) {
      if (!part.id || duplicateParts.has(part.id)) {
        inconsistent = true;
        continue;
      }
      counts[part.state]++;
    }
  }
  const accepted = automatic.accepted + approved.accepted;
  // Unknown components keep their reservation until the workflow resolves them.
  const reserved = automatic.queued + automatic.dispatching + automatic.unknown
    + approved.queued + approved.dispatching + approved.unknown;
  const evidence = inconsistent || accepted > successfulUnits || reserved > reservedUnits ? 'inconsistent'
    : accepted < successfulUnits || reserved < reservedUnits ? 'missing'
    : rows.length ? 'consistent' : 'empty';
  return {
    maxUnits, successfulUnits, reservedUnits, expiresAt, expired: expiresAt !== null && expiresAt <= now,
    remainingUnits: remaining === null ? null : Math.max(0, remaining), automatic, approved, evidence,
  };
}

/** Active is the stored grant state, not permission to send. Counts describe components, not receipts. */
export function delegationActivity(
  snapshot: ClientSnapshot | null | undefined,
  selected: Pick<Conversation, 'accountId' | 'id'>,
  now: number,
): DelegationActivity {
  const { accountId, id } = selected;
  if (!snapshot || snapshot.accountId !== accountId) return { status: 'unavailable' };
  const chats = snapshot.conversations.filter(c => c.accountId === accountId && c.id === id);
  const chat = chats[0];
  if (!chat || chats.length !== 1) return { status: 'unavailable' };

  const matches = (record: { accountId: string; conversationId: string }) =>
    record.accountId === accountId && record.conversationId === id;
  const open = snapshot.drafts.filter(d => matches(d) && d.state === 'needs_owner');
  const handovers = { openNeedsOwner: new Set(open.map(d => d.id)).size, handoverHold: !!chat.pause?.handover };
  const grants = snapshot.grants.filter(matches);
  const active = grants.filter(g => g.state === 'active');
  const grant = active[0];
  if (!grant) return { ...handovers, status: 'none' };
  if (!grant.id || active.length !== 1 || grants.some(g => g !== grant && g.id === grant.id)) {
    return { ...handovers, status: 'ambiguous' };
  }
  const rows = snapshot.outbox.filter(row => matches(row) && row.grantId === grant.id
    && (row.origin === 'assistant_auto' || row.origin === 'assistant_approved'));
  return { ...handovers, status: 'active', allowance: summarize(grant, rows, now) };
}
