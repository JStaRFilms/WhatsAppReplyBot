import { z } from 'zod';
import { Snapshot, Message, Proposal, OutgoingReceipt } from './contracts.ts';
export const ProfileScope = z.object({
  profileId: z.string().min(1), accountId: z.string().min(1), revision: z.number().int().nonnegative(),
}).strict();
export type ProfileScope = z.infer<typeof ProfileScope>;
export const ProfileDescriptor = z.object({ profileId: z.string(), accountId: z.string(), label: z.string(), active: z.boolean() }).strict();
export type ProfileDescriptor = z.infer<typeof ProfileDescriptor>;
export const ProfileOperation = z.object({
  requestId: z.string(), kind: z.enum(['create','activate','repair']),
  state: z.enum(['pending','quiescing','restarting','completed','failed']), sourceScope: ProfileScope,
  targetProfileId: z.string().nullable(), resultScope: ProfileScope.nullable(), error: z.string().nullable(),
}).strict();
export type ProfileOperation = z.infer<typeof ProfileOperation>;
export const PcDisplay = z.object({ requestId: z.string().min(1).max(96), state: z.enum(['requested', 'ready', 'unavailable', 'expired']) }).strict();
export type PcDisplay = z.infer<typeof PcDisplay>;
export const SessionDiscovery = z.object({ protocol: z.literal(2), scope: ProfileScope, label: z.string(), transition: ProfileOperation.nullable(),
  capabilities: z.object({ pcQrDisplay: z.boolean().optional(), desktopBrowser: z.boolean().optional(), ownerInstructions: z.boolean().optional(), contactBookNames: z.boolean().optional(), historyPaging: z.boolean().optional(), privateMediaCache: z.boolean().optional(), conversationContinuity: z.boolean().optional(), writingGuidance: z.boolean().optional(), messageSearch: z.boolean().optional(), catchUp: z.literal(true).optional(), tasks: z.literal(true).optional() }).strict().optional(),
}).strict();
export type SessionDiscovery = z.infer<typeof SessionDiscovery>;
export const ProfileList = z.object({ profiles: z.array(ProfileDescriptor) }).strict();
export type ProfileList = z.infer<typeof ProfileList>;
const TransitionRequest = z.object({ requestId: z.string().min(1).max(96).regex(/^[A-Za-z0-9_-]+$/), confirm: z.literal(true) });
export const ProfileTransitionInput = z.discriminatedUnion('kind', [
  TransitionRequest.extend({ kind: z.literal('create'), label: z.string().min(1).max(80) }).strict(),
  TransitionRequest.extend({ kind: z.literal('activate'), profileId: z.string().min(1) }).strict(),
  TransitionRequest.extend({ kind: z.literal('repair') }).strict(),
]);
export type ProfileTransitionInput = z.infer<typeof ProfileTransitionInput>;
export const ProfileTransitionResult = z.object({ operation: ProfileOperation }).strict();
export type ProfileTransitionResult = z.infer<typeof ProfileTransitionResult>;
const Revision = z.number().int().nonnegative();
const RequestId = z.object({ requestId: z.string().min(1).max(96) }).strict();
const ReleaseRequest = RequestId.extend({expectedRevision:Revision});
export const DismissAllDraftsInput = RequestId;
export const DismissStaleDraftsInput = RequestId;
export const DraftBudget = z.object({
  attempts: Revision, automaticLimit: Revision, totalLimit: Revision, resetsAt: Revision,
  accountBackgroundAttempts: Revision, accountBackgroundLimit: Revision.nullable(),
}).strict();
export type DraftBudget = z.infer<typeof DraftBudget>;
export const DismissAllDraftsResult = z.object({ dismissedCount: Revision, draftIds: z.array(z.string()) }).strict();
export const DeleteMessageInput = RequestId;
export const EditMessageInput = DeleteMessageInput.extend({ text: z.string().trim().min(1).max(4000) }).strict();
export const MessageMutationResult = z.object({ state: z.enum(['accepted','unknown']), simulated: z.boolean(), messageId: z.string() }).strict();
export type MessageMutationResult = z.infer<typeof MessageMutationResult>;
const plainText = (points: number, bytes: number) => z.string().refine(text =>
  [...text].length <= points && new TextEncoder().encode(text).length <= bytes
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/u.test(text), 'Invalid plain text');
export const OwnerInstructions = z.object({ text: plainText(12000, 24000), revision: Revision }).strict();
export type OwnerInstructions = z.infer<typeof OwnerInstructions>;
export const OwnerInstructionsInput = ReleaseRequest.extend({ text: OwnerInstructions.shape.text }).strict();
export type OwnerInstructionsInput = z.infer<typeof OwnerInstructionsInput>;
export const OwnerInstructionsResponse = OwnerInstructions.extend({ extractionPrompt: z.string().optional() });
const guidanceFields = {text:plainText(1000,2000),replyEnabled:z.boolean()};
const validGuidance = ({text,replyEnabled}:{text:string;replyEnabled:boolean}) => !replyEnabled || !!text.trim();
export const WritingGuidance = z.object({...guidanceFields,revision:Revision}).strict().refine(validGuidance);
export type WritingGuidance = z.infer<typeof WritingGuidance>;
export const WritingGuidanceInput = ReleaseRequest.extend(guidanceFields).strict().refine(validGuidance);
export type WritingGuidanceInput = z.infer<typeof WritingGuidanceInput>;
export const ContinuityResetInput = RequestId;
const MemoryText = plainText(500, 1500).refine(text => !!text.trim());
const MemorySources = z.array(z.string().min(1).max(512)).min(1).max(8)
  .refine(ids => new Set(ids).size === ids.length);
export const ContactMemory = z.object({
  id:z.string().uuid(), kind:z.enum(['fact','preference']), text:MemoryText, sourceIds:MemorySources,
  status:z.enum(['proposed','confirmed']), updatedAt:z.number(),
}).strict();
export const ContactMemories = z.object({
  consent:z.boolean(), revision:Revision, memories:z.array(ContactMemory),
}).strict();
export type ContactMemories = z.infer<typeof ContactMemories>;
export const ContactMemoriesWithReplyConsent = ContactMemories.extend({replyConsent:z.boolean()});
export type ContactMemoriesWithReplyConsent = z.infer<typeof ContactMemoriesWithReplyConsent>;
const MemoryTarget = ReleaseRequest.extend({id:ContactMemory.shape.id});
export const ContactMemoryInput = z.discriminatedUnion('action',[
  ReleaseRequest.extend({action:z.literal('consent'),consent:z.boolean()}),
  ReleaseRequest.extend({action:z.literal('reply_consent'),consent:z.boolean()}),
  ReleaseRequest.extend({action:z.literal('propose'),kind:ContactMemory.shape.kind,text:MemoryText,sourceIds:MemorySources,
    sourceVersions:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(8)})
    .refine(input=>input.sourceVersions.length===input.sourceIds.length),
  MemoryTarget.extend({action:z.literal('correct'),text:MemoryText}),
  MemoryTarget.extend({action:z.enum(['confirm','reject','delete'])}),
]);
export type ContactMemoryInput = z.infer<typeof ContactMemoryInput>;
export const ConversationSummary = z.object({ text: plainText(2400, 3000).refine(text => !!text.trim()),
  revision: Revision, updatedAt: z.number(), coveredCount: Revision }).strict();
export type ConversationSummary = z.infer<typeof ConversationSummary>;
export const ConversationContinuity = z.object({
  session: z.object({ state: z.enum(['active','idle']), messageCount: Revision,
    startedAt: z.number().nullable(), lastHumanActivityAt: z.number().nullable() }).strict(),
  summary: ConversationSummary.nullable(),
}).strict();
export type ConversationContinuity = z.infer<typeof ConversationContinuity>;
export const ContactNameSettings = z.object({ enabled: z.boolean(), revision: Revision,
  lastPhoneSyncAt: z.number().nonnegative().nullable(), lastPhoneImportRequestId: z.string().nullable(),
}).strict();
export type ContactNameSettings = z.infer<typeof ContactNameSettings>;
export const ContactNamesInput = ReleaseRequest.extend({ enabled: z.boolean() }).strict();
export type ContactNamesInput = z.infer<typeof ContactNamesInput>;
export const ContactNamesImportInput = ReleaseRequest.extend({ entries: z.array(z.object({
  conversationId: z.string().min(1).max(128), name: plainText(120, 512).refine(text => text.trim().length > 0 && !/[\t\r\n]/.test(text)),
}).strict()).max(500) }).strict();
export type ContactNamesImportInput = z.infer<typeof ContactNamesImportInput>;
export const ContactNamesImportResult = z.object({ settings: ContactNameSettings }).strict();
export type ContactNamesImportResult = z.infer<typeof ContactNamesImportResult>;
const count = z.number().int().nonnegative();
const MessageCounts = z.object({
  total:count, byDirection:z.record(Message.shape.direction,count), byAuthorship:z.record(Message.shape.authorship,count),
}).strict();
export const ContactInsights = z.object({
  asOf:z.number(), coverage:z.enum(['recorded','partial']),
  today:MessageCounts, month:MessageCounts, recorded:MessageCounts,
  recent:z.array(Message.pick({occurredAt:true,direction:true,authorship:true}).extend({
    receipt:OutgoingReceipt.shape.level.nullable(),
  }).strict()).max(20),
}).strict();
export type ContactInsights = z.infer<typeof ContactInsights>;

export const HistoryGroup = z.object({
  id: z.string(), memberIds: z.array(z.string()), revision: Revision, sourceEpoch: Revision,
  lastMessageId: z.string().nullable(), aiBlocked: z.boolean(),
}).strict();
export type HistoryGroup = z.infer<typeof HistoryGroup>;
export const HistoryPage = z.object({
  conversationId: z.string(), messages: z.array(Message).max(100), unavailableSourceIds: z.array(z.string()),
  revision: Revision, sourceEpoch: Revision, beforeCursor: z.string().max(2048).nullable(), afterCursor: z.string().max(2048).nullable(),
  hasOlder: z.boolean(), hasNewer: z.boolean(), latestMessageId: z.string().nullable(),
}).strict();
export type HistoryPage = z.infer<typeof HistoryPage>;
const SearchCursor = z.string().min(1).max(2048);
const SearchId = z.string().min(1).max(512);
export const MessageSearchInput = z.object({
  query: z.string().trim().min(1).pipe(plainText(128, 512)),
  conversationId: SearchId.optional(), cursor: SearchCursor.optional(),
}).strict();
export type MessageSearchInput = z.infer<typeof MessageSearchInput>;
export const MessageSearchSource = z.object({
  conversationId: SearchId, memberId: SearchId, messageId: SearchId,
  sourceEpoch: Revision, sourceVersion: z.string().min(1).max(512),
}).strict();
export type MessageSearchSource = z.infer<typeof MessageSearchSource>;
export const MessageSearchHit = MessageSearchSource.extend({
  occurredAt: Message.shape.occurredAt, direction: Message.shape.direction, authorship: Message.shape.authorship,
  snippet: plainText(240, 960),
});
export type MessageSearchHit = z.infer<typeof MessageSearchHit>;
export const MessageSearchPage = z.object({
  hits: z.array(MessageSearchHit).max(20), nextCursor: SearchCursor.nullable(),
  partial: z.boolean(), // Incomplete coverage, independent of pagination.
}).strict();
export type MessageSearchPage = z.infer<typeof MessageSearchPage>;

const clientRequestId = z.string().min(1).max(128);
const epochMs = z.int().nonnegative();
const validReviewWindow = ({start,end}: {start:number;end:number}) => end > start && end - start <= 30 * 86_400_000;
// The server checks absolute end times and resolves presets against its own clock.
export const CatchUpInput = z.union([
  z.object({clientRequestId, start:epochMs, end:epochMs}).strict().refine(validReviewWindow),
  z.object({clientRequestId, lookbackHours:z.literal([5,24,168,720])}).strict(),
]);
export type CatchUpInput = z.infer<typeof CatchUpInput>;
export const CatchUpDigest = z.object({
  start:epochMs, end:epochMs, asOf:epochMs, incompleteHistory:z.literal(true),
  partial:z.boolean(), excludedActivity:z.int().nonnegative(),
  items:z.array(z.object({
    conversationId:z.string().min(1), messageId:z.string().min(1), occurredAt:epochMs,
    reason:z.literal('no_later_reply_found'),
  }).strict()).max(20),
}).strict().refine(validReviewWindow).refine(({start,end,asOf,items}) =>
  end <= asOf && items.every(({occurredAt}) => occurredAt >= start && occurredAt < end));
export type CatchUpDigest = z.infer<typeof CatchUpDigest>;

const taskReference = z.string().min(1).max(512);
const taskSourceIds = {
  conversationId: taskReference, memberId: taskReference, messageId: taskReference, contactId: taskReference,
};
export const TaskSourceInput = z.object({
  ...taskSourceIds,
  // SHA-256 of JSON.stringify([id, text, editedAt ?? null, occurredAt, direction, authorship]).
  displayVersion: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type TaskSourceInput = z.infer<typeof TaskSourceInput>;
export const TaskSource = TaskSourceInput.extend({ sourceVersion: taskReference });
export type TaskSource = z.infer<typeof TaskSource>;

const taskTime = epochMs.max(8_640_000_000_000_000);
const taskFields = {
  text: z.string().trim().min(1).pipe(plainText(500, 1500)),
  dueAt: taskTime.max(Date.UTC(9999, 11, 31, 23, 59, 59, 999)).nullable(),
};
export const OwnerTask = z.object({
  id: z.string().uuid(), ...taskSourceIds, ...taskFields,
  completedAt: taskTime.nullable(), createdAt: taskTime, revision: Revision,
}).strict();
export type OwnerTask = z.infer<typeof OwnerTask>;
export const TaskGroup = z.enum(['due', 'upcoming', 'undated', 'done']);
export type TaskGroup = z.infer<typeof TaskGroup>;
const taskCursor = z.string().min(1).max(2048);
export const TaskListInput = z.object({ group: TaskGroup, cursor: taskCursor.optional() }).strict();
export type TaskListInput = z.infer<typeof TaskListInput>;
export const TaskPage = z.object({
  group: TaskGroup, asOf: taskTime, items: z.array(OwnerTask).max(20), nextCursor: taskCursor.nullable(),
}).strict();
export type TaskPage = z.infer<typeof TaskPage>;

const TaskTarget = ReleaseRequest.extend({ id: OwnerTask.shape.id });
export const TaskMutation = z.discriminatedUnion('action', [
  RequestId.extend({ action: z.literal('create'), source: TaskSource, ...taskFields }),
  TaskTarget.extend({ action: z.literal('update'), ...taskFields }),
  TaskTarget.extend({ action: z.enum(['complete', 'reopen', 'delete']) }),
]);
export type TaskMutation = z.infer<typeof TaskMutation>;
export const TaskReceipt = z.object({ id: OwnerTask.shape.id, revision: Revision, deleted: z.boolean() }).strict();
export type TaskReceipt = z.infer<typeof TaskReceipt>;

export const MediaVariant = z.enum(['preview','image','video']);
export type MediaVariant = z.infer<typeof MediaVariant>;
export const MediaSource = z.object({
  cacheNamespace: z.string().uuid(), conversationId: z.string(), messageId: z.string(), sourceVersion: z.string().regex(/^[a-f0-9]{64}$/),
  variant: MediaVariant, state: z.enum(['available','missing','deleted','expired','view_once','denied','unsupported','conflict']),
  mime: z.enum(['image/png','image/gif','image/jpeg','video/mp4']).nullable(), maxBytes: z.number().int().positive(),
  expiresAt: z.number().nullable(), validatedAt: z.number(), validUntil: z.number(),
}).strict();
export type MediaSource = z.infer<typeof MediaSource>;
export const ClientSnapshot = Snapshot.extend({
  historyGroups: z.array(HistoryGroup).optional(),
  taskErasureVersion: z.string().optional(),
  profileScope: ProfileScope.default({ profileId: 'original', accountId: 'whatsapp-owner', revision: 0 }),
  serverTime:z.number().default(0),
  lastMessages: z.array(Message), latestTenIds: z.array(z.string()), modelConsent: z.boolean(), unreadCounts: z.record(z.string(),z.number().int().nonnegative()).default({}),
  historyVersions:z.record(z.string(),z.number().int().nonnegative()).default({}),
});
export type ClientSnapshot = z.infer<typeof ClientSnapshot>;
export const AssistantResponse = z.object({
  text: z.string(), proposal: Proposal.nullable(), draftId: z.string().nullable(),
  candidates: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type AssistantResponse = z.infer<typeof AssistantResponse>;
export const AssistantTurn = z.object({
  id: z.string(), accountId: z.string(), role: z.enum(['owner', 'assistant']),
  text: z.string(), createdAt: z.number(), result: AssistantResponse.nullable(),
});
export type AssistantTurn = z.infer<typeof AssistantTurn>;
