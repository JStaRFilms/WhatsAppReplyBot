import { z } from 'zod';
import emojiRegex from 'emoji-regex';

export const Mode = z.enum(['never_reply', 'draft_only', 'auto_reply']);
export const Hours = z.object({
  timezone: z.string(),
  start: z.number().int().min(0).max(23),
  end: z.number().int().min(0).max(23),
}).strict();
export const PauseState = z.object({
  until: z.number().nullable(), indefinite: z.boolean(), handover: z.boolean(),
  composing: z.boolean(), typingUntil: z.number().nullable(), sending: z.boolean(),
  catchUpMessageId: z.string().nullable(),
  manualPause: z.boolean().optional(),
});
export type PauseState = z.infer<typeof PauseState>;
export const NameSource = z.enum(['wa_saved', 'phone_matched', 'wa_notify', 'wa_verified', 'number', 'unknown', 'legacy']);
export type NameSource = z.infer<typeof NameSource>;
export const OutgoingReceipt = z.object({
  level: z.enum(['sent', 'delivered', 'read']), observedAt: z.number().nonnegative(),
  source: z.enum(['wa_status', 'wa_recipient']),
}).strict();
export type OutgoingReceipt = z.infer<typeof OutgoingReceipt>;
export const Conversation = z.object({
  id: z.string().min(1), accountId: z.string().min(1), contactId: z.string().min(1),
  name: z.string(), nameSource: NameSource.optional(), nameRevision: z.number().int().nonnegative().optional(), kind: z.enum(['direct', 'group', 'status_broadcast', 'unknown']),
  mode: Mode.nullable(), excluded: z.boolean(), control: z.enum(['assistant_allowed', 'manual']),
  workflowVersion: z.number().int().positive(), policyVersion: z.number().int().positive(),
  lastHumanActivityAt: z.number().nonnegative(), hours: Hours.nullable(), pause: PauseState.nullable().optional(),
});
export type Conversation = z.infer<typeof Conversation>;
export type Mode = z.infer<typeof Mode>;
export const Media = z.object({
  kind: z.enum(['image', 'sticker', 'animated_sticker', 'gif', 'audio', 'video', 'document']),
  access: z.enum(['available', 'missing', 'expired', 'unsupported']),
  fixture: z.enum(['image', 'sticker', 'gif']).nullable(),
  description: z.string().max(512), viewOnce: z.boolean(),
  expiresAt: z.number().nullable(), duration:z.number().nonnegative().optional(), mime: z.string().optional(), width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
});
export const ReactionObservation = z.object({
  actor: z.enum(['owner', 'assistant', 'contact', 'unknown']), actorId: z.string().min(1),
  transportId: z.string().min(1), emoji: z.string().max(64).nullable(),
  occurredAt: z.number().nonnegative(), source: z.enum(['live', 'backfill', 'replay', 'unknown']),
  localTimestamp: z.literal(true).optional(),
});
export type ReactionObservation = z.infer<typeof ReactionObservation>;
export const ImageUpload = z.object({
  id: z.string().uuid(), mime: z.literal('image/jpeg'),
  width: z.number().int().positive(), height: z.number().int().positive(),
});
export type ImageUpload = z.infer<typeof ImageUpload>;
export const TranscriptRetry = z.object({
  messageId:z.string().min(1).max(256),attemptId:z.string().uuid(),workflowVersion:z.number().int().nonnegative(),
}).strict();
export type TranscriptRetry = z.infer<typeof TranscriptRetry>;
export const AudioUpload = z.object({
  id:z.string().uuid(), mime:z.literal('audio/ogg; codecs=opus'), duration:z.number().positive().max(300),
});
export type AudioUpload = z.infer<typeof AudioUpload>;
export const AudioTranscript = z.object({text:z.string().max(12000),uncertain:z.boolean()}).strict();
export type AudioTranscript = z.infer<typeof AudioTranscript>;
export const AsrSource = z.object({
  accountId:z.string().min(1).max(128), profileId:z.string().min(1).max(128),
  conversationId:z.string().min(1).max(128), messageId:z.string().min(1).max(512), transportId:z.string().min(1).max(128),
  contentId:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type AsrSource = z.infer<typeof AsrSource>;
export const AsrProvenance = z.object({
  adapter:z.string().min(1).max(128), model:z.string().min(1).max(128), normalizer:z.string().min(1).max(128),
}).strict();
export type AsrProvenance = z.infer<typeof AsrProvenance>;
export const Message = z.object({
  id: z.string(), accountId: z.string(), conversationId: z.string(), transportId: z.string(),
  direction: z.enum(['inbound', 'outbound']), outgoingReceipt: OutgoingReceipt.optional(),
  contentState: z.enum(['partial', 'complete']).optional(), contentRecovered: z.boolean().optional(),
  authorship: z.enum(['owner_written', 'assistant_written', 'owner_edited_assistant', 'contact_written', 'unknown']),
  text: z.string().max(100_000), occurredAt: z.number(),
  editedAt: z.number().nonnegative().optional(), editedLocally: z.literal(true).optional(), deleted: z.literal(true).optional(),
  source: z.enum(['live', 'backfill', 'replay', 'unknown']),
  quotedMessageId: z.string().nullable(), statusReply: z.boolean(), statusContext: z.string().max(2000).nullable(),
  media: Media.nullable(), reaction: z.string().nullable(), observedReactions: z.array(ReactionObservation).optional(),
});
export type Message = z.infer<typeof Message>;
const Reason = z.string().min(1).max(512);
export const SingleEmoji = z.string().min(1).max(64).refine(value => {
  if (/^\p{Emoji_Modifier}$/u.test(value)) return false;
  const matches = value.match(emojiRegex());
  return matches?.length === 1 && matches[0] === value;
}, 'Expected one Unicode emoji');
const Reaction = z.object({ targetMessageId: z.string().min(1), emoji: SingleEmoji }).strict();
export const Action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('silence'), reason: Reason }).strict(),
  z.object({ kind: z.literal('handover'), reason: Reason }).strict(),
  z.object({ kind: z.literal('text'), text: z.string().trim().min(1).max(4000), quotedMessageId: z.string().min(1).nullable().optional(), reason: Reason }).strict(),
  z.object({ kind: z.literal('text_sequence'), messages: z.array(z.object({
    text: z.string().trim().min(1).max(4000), quotedMessageId: z.string().min(1).nullable().optional(),
  }).strict()).min(2).max(5), reason: Reason }).strict().refine(action => action.messages.reduce((total, message) => total + message.text.length, 0) <= 4000, 'Sequence exceeds 4000 characters'),
  z.object({ kind: z.literal('reaction'), reaction: Reaction, reason: Reason }).strict(),
  z.object({ kind: z.literal('reaction_plus_text'), reaction: Reaction, text: z.string().trim().min(1).max(4000), quotedMessageId: z.string().min(1).nullable().optional(), reason: Reason }).strict(),
]);
export type Action = z.infer<typeof Action>;
export function normalizeGeneratedAction(proposed: Action): Action {
  const action = Action.parse(proposed);
  const prose = (text: string) => text.replace(/[\t\p{Zs}]*\u2014[\t\p{Zs}]*/gu, ', ');
  const reason = prose(action.reason);
  if (action.kind === 'text_sequence') return Action.parse({ ...action, reason,
    messages: action.messages.map(message => ({ ...message, text: prose(message.text) })) });
  return Action.parse('text' in action ? { ...action, reason, text: prose(action.text) } : { ...action, reason });
}
export const OwnerImageAction = z.object({
  kind: z.literal('image'), uploadId: z.string().uuid(), caption: z.string().max(4000), reason: Reason,
}).strict();
export type OwnerImageAction = z.infer<typeof OwnerImageAction>;
export const OwnerAudioAction = z.object({
  kind:z.literal('audio'),uploadId:z.string().uuid(),reason:Reason,
}).strict();
export type OwnerAudioAction = z.infer<typeof OwnerAudioAction>;
const OwnerReactionRemoval = z.object({ kind: z.literal('reaction'), reason: Reason,
  reaction: Reaction.extend({ emoji: z.literal('') }),
}).strict();
export const OwnerAction = z.union([Action, OwnerImageAction, OwnerAudioAction, OwnerReactionRemoval]);
export type OwnerAction = z.infer<typeof OwnerAction>;
export const Draft = z.object({
  id: z.string(), accountId: z.string(), conversationId: z.string(), triggerMessageId: z.string(),
  workflowVersion: z.number(), policyVersion: z.number(), sourceEpoch: z.number().int().nonnegative().optional(), revision: z.number().int().positive(),
  action: Action, audioSourceIds:z.array(z.string().min(1)).max(4).optional(), state: z.enum(['pending', 'needs_owner', 'approved', 'dismissed', 'stale', 'resolved']),
  createdAt: z.number(), handoverAt: z.number().nullable().optional(), edited: z.boolean(),
  guidanceGeneration:z.number().int().nonnegative().optional(),
  reviewHold: z.literal(true).optional(), memoryRevision:z.number().int().positive().optional(),
});
export type Draft = z.infer<typeof Draft>;
export const Grant = z.object({
  id: z.string(), accountId: z.string(), conversationId: z.string(), expiresAt: z.number().positive().nullable(),
  maxUnits: z.number().int().positive().nullable(), successfulUnits: z.number().int().nonnegative(),
  reservedUnits: z.number().int().nonnegative(), state: z.enum(['active', 'revoked', 'ended']),
});
export type Grant = z.infer<typeof Grant>;
export const Component = z.object({
  id: z.string(), kind: z.enum(['text', 'reaction', 'image', 'audio']), text: z.string().nullable(), uploadId: z.string().uuid().optional(),
  reaction: Reaction.extend({ emoji: z.union([SingleEmoji, z.literal('')]) }).nullable(),
  quotedMessageId: z.string().min(1).nullable().optional(),
  delayAfterPreviousMs: z.number().int().nonnegative().optional(), dueAt: z.number().nonnegative().nullable().optional(),
  state: z.enum(['queued', 'dispatching', 'accepted', 'cancelled', 'unknown', 'failed']),
  transportId: z.string().nullable(), outgoingReceipt: OutgoingReceipt.optional(),
});
export type Component = z.infer<typeof Component>;
export const Outbox = z.object({
  memoryRevision: Draft.shape.memoryRevision, guidanceGeneration: Draft.shape.guidanceGeneration,
  id: z.string(), accountId: z.string(), conversationId: z.string(), requestId: z.string(),
  workflowVersion: z.number(), policyVersion: z.number(), sourceEpoch: z.number().int().nonnegative().optional(), action: OwnerAction, audioSourceIds:z.array(z.string().min(1)).max(4).optional(),
  origin: z.enum(['owner_manual', 'assistant_approved', 'assistant_auto']),
  state: z.enum(['queued', 'dispatching', 'accepted', 'cancelled', 'unknown', 'failed', 'partial']),
  components: z.array(Component).min(1).max(5), quotedMessageId: z.string().nullable(),
  grantId: z.string().nullable(), units: z.number(), transportId: z.string().nullable(),
  authoredAs: z.enum(['owner_written', 'assistant_written', 'owner_edited_assistant']), createdAt: z.number(),
});
export type Outbox = z.infer<typeof Outbox>;
export const Proposal = z.object({
  id: z.string(), accountId: z.string(), conversationId: z.string(),
  kind: z.enum(['change_mode', 'resume', 'delegate', 'configure']), mode: Mode.nullable(),
  maxUnits: z.number().int().positive().nullable(), expiresAt: z.number().positive().nullable(),
  riskAccepted:z.boolean().default(false),
  workflowVersion: z.number(), policyVersion: z.number(), confirmBy: z.number(), consumed: z.boolean(),
  payloadHash: z.string().length(64),
});
export type Proposal = z.infer<typeof Proposal>;
export const Snapshot = z.object({
  demo: z.boolean(), connection: z.enum(['disconnected', 'connecting', 'qr', 'connected', 'error']), model: z.enum(['local-demo', 'openai/gpt-6-luna']),
  accountId: z.string(), conversations: z.array(Conversation), drafts: z.array(Draft), grants: z.array(Grant),
  outbox: z.array(Outbox),
});
export type Snapshot = z.infer<typeof Snapshot>;

export function actionUnits(action: OwnerAction): number {
  return action.kind === 'text_sequence' ? action.messages.length : action.kind === 'reaction_plus_text' ? 2 : action.kind === 'text' || action.kind === 'reaction' || action.kind === 'image' || action.kind === 'audio' ? 1 : 0;
}
export class DomainError extends Error {
  constructor(public readonly code: string, public readonly status = 409) { super(code); }
}
