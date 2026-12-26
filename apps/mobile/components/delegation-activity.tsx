import { Text, View } from 'react-native';
import type { Conversation } from '@replybot/core/contracts';
import { sameScope } from '../lib/api';
import { useApp } from '../lib/app-state';
import { delegationActivity, type DelegationActivity } from '../lib/delegation-activity';
import { fonts, type Palette } from '../lib/theme';

type Allowance = Extract<DelegationActivity, { status: 'active' }>['allowance'];

function outcomes(counts: Allowance['automatic'], demo: boolean) {
  const parts = [];
  if (counts.accepted) parts.push(`${counts.accepted} ${demo ? (counts.accepted === 1 ? 'simulated acceptance' : 'simulated acceptances') : 'accepted by WhatsApp'}`);
  for (const state of ['queued', 'dispatching', 'unknown', 'failed', 'cancelled'] as const) {
    if (counts[state]) parts.push(`${counts[state]} ${state}`);
  }
  return parts.join(' · ') || 'None recorded';
}

export function DelegationActivityDetails({ conversation, colors }: { conversation: Conversation; colors: Palette }) {
  const { snapshot, acceptedScope, snapshotFresh, status } = useApp();
  const body = { fontFamily: fonts.regular, fontSize: 14, lineHeight: 21, color: colors.text };
  const note = { ...body, color: colors.muted, fontSize: 13 };
  const heading = { ...body, fontFamily: fonts.semibold, fontSize: 16 };
  const scoped = snapshot && sameScope(snapshot.profileScope, acceptedScope) && acceptedScope?.accountId === conversation.accountId
    && conversation.kind === 'direct' && snapshot.conversations.some(chat => chat.kind === 'direct'
      && chat.accountId === conversation.accountId && chat.id === conversation.id && chat.contactId === conversation.contactId);
  const activity = scoped && snapshot.serverTime > 0 && delegationActivity(snapshot, conversation, snapshot.serverTime);
  if (!activity || activity.status === 'unavailable') return <Text style={note}>Delegation activity is unavailable for this chat.</Text>;

  const { demo, serverTime } = snapshot;
  const grant = activity.status === 'active' ? activity.allowance : null;
  return <>
    <View style={{ gap: 4 }}>
      {demo && <Text style={body}>Simulated demo. No real WhatsApp sends.</Text>}
      {(status !== 'online' || !snapshotFresh) && <Text style={body}>{status !== 'online' ? 'Offline. ' : ''}Cached data may be out of date.</Text>}
      <Text style={note}>As of {new Date(serverTime).toLocaleString()}. This chat only. Linked chats are excluded.</Text>
    </View>
    {grant ? <>
      <View style={{ gap: 6 }}>
        <Text accessibilityRole="header" style={heading}>Grant limits</Text>
        <Text style={body}>{grant.maxUnits === null ? 'Unlimited actions' : `Action limit: ${grant.maxUnits}`} · {grant.expiresAt === null ? 'No expiry'
          : `${grant.expired ? 'Expired' : 'Expires'} ${new Date(grant.expiresAt).toLocaleString()}`}</Text>
        <Text style={body}>{demo ? 'Simulated acceptances' : 'Accepted by WhatsApp'}: {grant.successfulUnits}</Text>
        <Text style={body}>Reserved: {grant.reservedUnits} · Remaining: {grant.remainingUnits ?? 'Unlimited'}</Text>
        {grant.remainingUnits === 0 && grant.maxUnits === grant.successfulUnits + grant.reservedUnits && <Text style={body}>{grant.successfulUnits === grant.maxUnits ? 'Limit exhausted.' : 'Reservations account for the rest of the limit.'}</Text>}
        <Text style={note}>Replies and reactions count separately. Unknown outcomes stay reserved.</Text>
      </View>
      <View style={{ gap: 6 }}>
        <Text accessibilityRole="header" style={heading}>Recorded outcomes</Text>
        {grant.evidence === 'missing' && <Text style={body}>Some records are missing from this breakdown.</Text>}
        {grant.evidence === 'inconsistent' && <Text style={body}>Records conflict. Counts may be inaccurate.</Text>}
        <Text style={body}>Automatic: {outcomes(grant.automatic, demo)}</Text>
        <Text style={body}>Owner-approved: {outcomes(grant.approved, demo)}</Text>
        <Text style={note}>Records may be incomplete. Acceptance does not confirm delivery or a read receipt.</Text>
      </View>
    </> : <Text style={body}>{activity.status === 'none' ? 'No active grant recorded.' : 'Conflicting records. Cannot identify the current grant.'}</Text>}
    <View style={{ gap: 6 }}>
      <Text accessibilityRole="header" style={heading}>Handovers for this chat</Text>
      <Text style={body}>Waiting for you: {activity.openNeedsOwner} · Handover hold: {activity.handoverHold ? 'On' : 'Off'}</Text>
      <Text style={note}>Handovers cover the whole chat, regardless of grant.</Text>
    </View>
  </>;
}
