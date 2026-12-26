import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Modal, Pressable, ScrollView, Text, TextInput, View, type TextInputKeyPressEvent } from 'react-native';
import { useLocalSearchParams, useFocusEffect, useRouter } from 'expo-router';
import { ChevronDown, ChevronLeft, Image as ImageIcon, Mic, Search, SlidersHorizontal, Smile, WandSparkles, X } from 'lucide-react-native';
import { randomUUID } from '../../lib/uuid';
import { Draft, type Message, type Outbox, type OutgoingReceipt, type TranscriptRetry, OwnerAction } from '@replybot/core/contracts';
import { Image } from 'expo-image';
import { VoiceComposer, type VoiceComposerHandle } from '../../components/voice-composer';
import type { AudioClip } from '../../lib/audio-clip';
import { AttachmentPicker,type PickedImage } from '../../components/attachment-picker';
import { Page, Button } from '../../components/ui';
import { Avatar } from '../../components/avatar';
import { ChatBadge } from '../../components/chat-badge';
import { MediaViewer } from '../../components/media-viewer';
import { TaskSourceForm, sameTaskMessage, taskMessage } from '../../components/task-source';
import { MessageBubble } from '../../components/message-bubble';
import { DraftCard } from '../../components/draft-card';
import { DesktopDraftDock } from '../../components/desktop-draft-dock';
import { DesktopReactions, type ReactionAnchor } from '../../components/desktop-reactions';
import { PauseControls } from '../../components/pause-controls';
import { PermissionSheet } from '../../components/permission-sheet';
import { useSearchSession } from '../../lib/search-session';
import { useApp } from '../../lib/app-state';
import { ApiError, ReadError, sameScope } from '../../lib/api';
import { intentVisible, type PendingIntent } from '../../lib/pending-intents';
import { releaseMedia, releaseImage } from '../../lib/media-lease';
import { OutgoingStatus } from '../../components/outgoing-status';
import { useLocalDraft, useLocalDraftIds } from '../../lib/local-drafts';
import { chatFirstDark, fonts } from '../../lib/theme';
import { HistoryCache } from '../../lib/history-cache';
import { useDraftBudget } from '../../lib/draft-budget';
import { useConversationScroll } from '../../lib/conversation-scroll';
import { useComposerFocus } from '../../lib/composer-focus';
import { isForeground, useForeground } from '../../lib/foreground';

const emojis = ['😀','😂','😊','😍','🥰','😎','🤔','😮','😢','😭','👍','👎','❤️','🙏','🎉','🔥','✅','👋'];

type DeliveryState = 'pending' | 'failed' | 'unknown' | 'cancelled';
type ReactionFeedback = {
  id: string; accountId: string; conversationId: string; targetId: string; emoji: string;
  actor: 'owner' | 'assistant'; createdAt: number; order: number; transportId?: string | null;
  state: DeliveryState | 'accepted'; simulated?: boolean; detail?: string;
};
type PendingPart = { id: string; kind: 'text' | 'image' | 'audio'; text: string | null; createdAt?: number; receipt?: OutgoingReceipt; state: DeliveryState; simulated?: boolean };
const messageTime = new Intl.DateTimeFormat(undefined, {hour:'2-digit',minute:'2-digit'});
const deliveryState = (state: string): DeliveryState => state === 'unknown' || state === 'partial' || state === 'uncertain' ? 'unknown'
  : state === 'failed' ? 'failed' : state === 'cancelled' || state === 'stopped' ? 'cancelled' : 'pending';
type HistoryBounds = { hasOlder?: boolean | undefined; hasNewer?: boolean | undefined };
const echoed = (box: Outbox, transportId: string | null, messages: readonly Message[], window?: HistoryBounds) => {
  if (!transportId) return false;
  if (messages.some(message => message.accountId === box.accountId && message.conversationId === box.conversationId && message.direction === 'outbound' && message.transportId === transportId)) return true;
  if (window?.hasNewer) return true;
  const oldest = messages[0];
  if (window?.hasOlder && oldest && box.createdAt < oldest.occurredAt) return true;
  return false;
};

// Only immutable outbox component identity identifies a reaction event row.
// A normal emoji text, or Message.reaction (target badge metadata), is not one.
function reactionEvent(message: Message, outboxes: readonly Outbox[]): boolean {
  return message.direction === 'outbound' && outboxes.some(box => box.accountId === message.accountId && box.conversationId === message.conversationId
    && box.components.some(component => component.kind === 'reaction' && component.transportId === message.transportId));
}
function reactionFeedback(pending: readonly PendingIntent[], outboxes: readonly Outbox[]): ReactionFeedback[] {
  const feedback: ReactionFeedback[] = [];
  for (const box of outboxes) {
    const local = pending.find(row => row.scope.accountId === box.accountId && row.conversationId === box.conversationId && row.requestId === box.requestId
      && (!row.outbox || row.outbox.id === box.id));
    for (const component of box.components) if (component.kind === 'reaction' && component.reaction) feedback.push({
      id: component.id, accountId: box.accountId, conversationId: box.conversationId, targetId: component.reaction.targetMessageId, emoji: component.reaction.emoji,
      actor: box.origin === 'owner_manual' ? 'owner' : 'assistant', createdAt: box.createdAt, order: local?.order ?? 0, transportId: component.transportId,
      state: component.state === 'accepted' ? 'accepted' : deliveryState(local && ['queued','dispatching'].includes(component.state) ? local.phase : component.state), simulated: local?.simulated, detail: local?.detail,
    });
  }
  for (const row of pending) if (row.action && 'reaction' in row.action && !outboxes.some(box => box.accountId === row.scope.accountId
    && box.conversationId === row.conversationId && box.requestId === row.requestId && (!row.outbox || box.id === row.outbox.id))) feedback.push({
      id: row.requestId, accountId: row.scope.accountId, conversationId: row.conversationId, targetId: row.action.reaction.targetMessageId, emoji: row.action.reaction.emoji,
      actor: 'owner', createdAt: row.createdAt ?? 0, order: row.order, state: deliveryState(row.phase), simulated: row.simulated, detail: row.detail,
    });
  return feedback.sort((a,b) => a.createdAt-b.createdAt || a.order-b.order);
}
function projectReaction(message: Message, feedback: ReactionFeedback | undefined): Message {
  if (!feedback || feedback.accountId!==message.accountId || feedback.conversationId!==message.conversationId || feedback.targetId!==message.id
    || ['failed','cancelled'].includes(feedback.state)) return message;
  const observations = message.observedReactions ?? [];
  if (observations.some(observation => observation.transportId === feedback.transportId
    || feedback.state === 'accepted' && (observation.actor === 'owner' || observation.actor === 'assistant')
      && (observation.occurredAt >= feedback.createdAt || observation.source === 'live' && observation.transportId !== feedback.transportId))) return message;
  return { ...message, observedReactions: [...observations.filter(observation => observation.actor !== 'owner' && observation.actor !== 'assistant'), {
    actor: feedback.actor, actorId: message.accountId, transportId: 'local-reaction:'+feedback.id, emoji: feedback.emoji || null,
    occurredAt: feedback.createdAt, source: 'unknown',
  }] };
}
function pendingParts(row: PendingIntent, messages: readonly Message[], window?: HistoryBounds): PendingPart[] {
  if (row.outbox) return outboxParts(row.outbox, messages, row.simulated, row.phase, window);
  if (row.action?.kind === 'reaction') return [];
  return [{ id: row.requestId, kind: row.mediaKind ?? 'text', text: row.text, createdAt: row.createdAt, state: deliveryState(row.phase), simulated: row.simulated }];
}
function outboxParts(box: Outbox, messages: readonly Message[], simulated?: boolean, phase?: PendingIntent['phase'], window?: HistoryBounds): PendingPart[] {
  return box.components.flatMap(component => component.kind === 'reaction' || component.state === 'accepted' && echoed(box, component.transportId, messages, window) ? [] : [{
    id: component.id, kind: component.kind, text: component.text, createdAt: box.createdAt, receipt: component.outgoingReceipt,
    state: deliveryState(phase && ['queued','dispatching'].includes(component.state) ? phase : component.state), simulated,
  }]);
}

export default function ConversationScreen() {
  const { id, draftId, from, nav } = useLocalSearchParams<{ id: string; draftId?: string; from?: string; nav?: string }>();
  const router = useRouter();
  const [selectedTaskScope,setSelectedTaskScope]=useState<string | null>(null);
  const activeTaskGesture=useRef<number | null>(null);
  const invalidateTask=useCallback(()=>{activeTaskGesture.current=null;setSelectedTaskScope(null);},[]);
  const foreground = useForeground(invalidateTask);
  const localDraftIds=useLocalDraftIds();
  const { snapshot, snapshotFresh, palette:theme, dark, mutate, intents, refresh, history, status, reportError, composer, viewedMessages, client, discovery, mediaCache, clock, acceptedScope, sessionKey } = useApp();
  const [isDesktopWeb, setIsDesktopWeb] = useState(() => process.env.EXPO_OS === 'web' && typeof window !== 'undefined' && window.innerWidth >= 900);
  useEffect(() => {
    if (process.env.EXPO_OS !== 'web' || typeof window === 'undefined') return;
    const sync = () => setIsDesktopWeb(window.innerWidth >= 900);
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);
  const palette = isDesktopWeb && dark ? chatFirstDark : theme;
  const pending = useSyncExternalStore(intents.subscribe, intents.get, intents.get);
  const [composerIdentity] = useState(randomUUID);
  const turns = useRef(new Map<string, number>());
  const draftOffsets = useRef(new Map<string, number>());
  const knownMedia=useRef(new Map<string,Message>());
  const search=useSearchSession(),searchButton=useRef<View>(null);
  // A popped screen may still be mounted while the origin is already active.
  const activeRoute=search?.selected===id && search.nav===nav;
  const covered=search && (search.covered || !activeRoute);
  const target=activeRoute && search.target?.source.conversationId===id ? search.target : undefined;
  const stored = useSyncExternalStore(history.subscribe,() => history.get(id),() => undefined);
  const cached = target?.window ?? stored;
  const scopedOutboxes = [...(snapshot?.outbox ?? [])];
  for (const row of pending) if (row.outbox) {
    const index=scopedOutboxes.findIndex(box => box.accountId === row.scope.accountId && box.conversationId === row.conversationId && box.requestId === row.requestId);
    if(index<0)scopedOutboxes.push(row.outbox);else if(scopedOutboxes[index]?.id===row.outbox.id)scopedOutboxes[index]=row.outbox;
  }
  const messages = (cached?.messages ?? []).filter(message => !reactionEvent(message, scopedOutboxes));
  const reactions = reactionFeedback(pending, scopedOutboxes);
  const matchesTarget = (value: ReactionFeedback, message: Message) => value.accountId === message.accountId && value.conversationId === message.conversationId && value.targetId === message.id;
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [paging,setPaging] = useState(false);
  const pendingLocation=useRef<{source:string;draftId?:string;bodyLocated?:boolean;contextArrived?:boolean} | null>(null);
  const pagingRead=useRef(0),jumpRequests=useRef(new Set<string>()),selectedNavigation=useRef<string | null>(null);
  const autoNewer=useRef<string | null>(null),pageBusy=useRef(false);
  const {text,setText,ready:draftReady}=useLocalDraft(id);
  const [attachment,setAttachment]=useState<PickedImage | null>(null);
  const [audioClip,setAudioClip]=useState<AudioClip | null>(null);
  const [audioBusy,setAudioBusy]=useState(false);
  useEffect(()=>()=>{if(audioClip)releaseMedia(audioClip,()=>audioClip.release());},[audioClip]);
  const [picking,setPicking]=useState(false);
  const pickerBusy=useRef(false);
  const [viewer,setViewer]=useState<Message | null>(null);
  const viewerOpen=useRef(false);
  const activeId=useRef(id);activeId.current=id;
  const activeClient=useRef(client);activeClient.current=client;
  const alive=useRef(true);
  const occupied=!!text || !!attachment || picking || !!audioClip || audioBusy;
  const volatileAudio=useRef({audioClip,audioBusy,text});volatileAudio.current={audioClip,audioBusy,text};
  useEffect(()=>()=>{
    const local=volatileAudio.current;
    if((local.audioClip || local.audioBusy) && !local.text)void composer(id,false).catch(()=>{});
  },[id,composer]);
  useEffect(()=>()=>{if(attachment)releaseMedia(attachment,()=>releaseImage(attachment));},[attachment]);
  const composerState=useRef<{id:string;hasText:boolean} | null>(null);
  const [composerRetry,setComposerRetry]=useState(0);
  const [quote, setQuote] = useState<Message | null>(null); const [selected, setSelected] = useState<Message | null>(null);
  const [selectedMode, setSelectedMode] = useState<'actions' | 'edit' | 'delete' | 'task'>('actions');
  const [editDraftText, setEditDraftText] = useState('');
  const [mutating, setMutating] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [dismissingAll, setDismissingAll] = useState(false);
  const selectedGesture=useRef(0);
  const quoteFocusRevision=useRef<number | null>(null);
  const selectMessage=(message:Message)=>{selectedGesture.current++;setSelectedMode('actions');setMutationError(null);setReactionPicker(false);changeSelected(message);};
  const openEditMessage=(message:Message)=>{selectedGesture.current++;setSelectedMode('edit');setEditDraftText(message.text);setMutationError(null);setReactionPicker(false);changeSelected(message);};
  const openDeleteMessage=(message:Message)=>{selectedGesture.current++;setSelectedMode('delete');setMutationError(null);setReactionPicker(false);changeSelected(message);};
  const composeRevision=useRef(0);
  const composeScope=useRef({id,client});
  if(composeScope.current.id!==id || composeScope.current.client!==client){composeScope.current={id,client};composeRevision.current++;}
  const editText=(value:string)=>{composeRevision.current++;setText(value);};
  const editQuote=(value:Message | null)=>{composeRevision.current++;setQuote(value);};
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [reactionPicker, setReactionPicker] = useState(false);
  const [reactionEmoji, setReactionEmoji] = useState('');
  const [reactionAnchor,setReactionAnchor]=useState<ReactionAnchor | null>(null);
  const [recentReactions,setRecentReactions]=useState<string[]>([]);
  useEffect(()=>setRecentReactions([]),[client]);
  const voice = useRef<VoiceComposerHandle>(null);
  const [selection, setSelection] = useState<{start:number;end:number} | undefined>();
  const [permissions, setPermissions] = useState(false); const [pauseState, setPauseState] = useState<'idle'|'pending'|'acknowledged'|'failed'>('idle');
  const [drafting, setDrafting] = useState(false);
  const draftRequest = useRef<string | null>(null);
  const [draftFeedback, setDraftFeedback] = useState<{text:string;draft?:Draft} | null>(null);
  const [resolvedDraftIds, setResolvedDraftIds] = useState<string[]>([]);
  const [draftUnconfirmed,setDraftUnconfirmed]=useState(false);
  const [openDraftId,setOpenDraftId]=useState<string | null>(draftId ?? null);
  const [editingDock,setEditingDock]=useState(false);
  const draftUnknownScope=useRef<{id:string;client:typeof client} | null>(null);
  const [focused, setFocused] = useState(false);
  const focusedRef = useRef(false);
  const typing=useComposerFocus(id,client,focused && !viewer,foreground,!!text || !!quote || !!attachment);
  const {input}=typing;
  const sizeComposer = useCallback(()=>{
    const field = input.current;
    if (!isDesktopWeb || typeof HTMLTextAreaElement==='undefined' || !(field instanceof HTMLTextAreaElement)) return;
    const scrollTop = field.scrollTop;
    field.style.height='0px';
    const natural = field.scrollHeight;
    const max = Math.min(196,Math.max(44,Math.floor(window.innerHeight*0.3)));
    field.style.height=Math.max(44,Math.min(natural,max))+'px';
    field.style.overflowY=natural>max ? 'auto' : 'hidden';
    field.scrollTop=scrollTop;
  },[input,isDesktopWeb]);
  useLayoutEffect(sizeComposer,[sizeComposer,text,editingDock,id]);
  useEffect(()=>{
    if (!isDesktopWeb || typeof HTMLTextAreaElement==='undefined' || !(input.current instanceof HTMLTextAreaElement)) return;
    const field=input.current;
    let width=field.clientWidth;
    const observer=new ResizeObserver(()=>{
      if(field.clientWidth!==width){width=field.clientWidth;sizeComposer();}
    });
    observer.observe(field);
    window.addEventListener('resize',sizeComposer);
    return ()=>{observer.disconnect();window.removeEventListener('resize',sizeComposer);};
  },[id,input,isDesktopWeb,sizeComposer]);
  const quoteMessage=(message:Message | null)=>{editQuote(message);typing.focus();};
  const viewedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const viewedProbe = useRef<(() => void) | undefined>(undefined);
  const cancelViewed = useCallback(() => { clearTimeout(viewedTimer.current);viewedProbe.current?.();viewedProbe.current=undefined; }, []);
  const scrolling = useConversationScroll(history, id, !!cached, cancelViewed, cached, client,target?.source.messageId);
  const { scroll, position, positioned } = scrolling;
  const dialogs=useRef({id,client,reaction:false,permissions:false,pause:false,revision:0});
  if(dialogs.current.id!==id || dialogs.current.client!==client)dialogs.current={id,client,reaction:false,permissions:false,pause:false,revision:0};
  const dialogScope=dialogs.current;
  const [dialogChange,setDialogChange]=useState(0);
  const setDialogVisible=useCallback((kind:'reaction'|'permissions'|'pause',open:boolean)=>{
    if(dialogs.current!==dialogScope || !alive.current || dialogScope[kind]===open)return;
    dialogScope[kind]=open;dialogScope.revision++;cancelViewed();setDialogChange(value=>value+1);
  },[dialogScope,cancelViewed]);
  const pauseDialogVisibility=useCallback((open:boolean)=>setDialogVisible('pause',open),[setDialogVisible]);
  const changeSelected=(message:Message | null,anchor:ReactionAnchor | null=null)=>{
    activeTaskGesture.current=null;
    setDialogVisible('reaction',message!==null);setSelected(message);setSelectedTaskScope(message ? taskScope : null);setReactionAnchor(anchor);if(message===null){setSelectedMode('actions');setMutationError(null);setEditDraftText('');setReactionPicker(false);setReactionEmoji('');}};
  const changePermissions=(open:boolean)=>{
    if(open && isDesktopWeb)setOpenDraftId(null);
    setDialogVisible('permissions',open);setPermissions(open);
  };
  useEffect(()=>{
    if (reactionAnchor && (!isDesktopWeb || !focused || !foreground || viewer)) changeSelected(null);
  },[reactionAnchor,isDesktopWeb,focused,foreground,viewer]);
  // Closing a dialog starts a new measured, uncovered settling interval.
  useLayoutEffect(()=>{scrolling.refreshRows?.();},[dialogScope,dialogChange]);
  const group=snapshot?.historyGroups?.find(group=>group.id===id || group.memberIds.includes(id));
  const memberIds=group?.memberIds ?? [id];
  const readOnly=!!group && group.id!==id;
  const c = snapshot?.conversations.find(c => c.id === id);
  const selectedDraft=snapshot?.drafts.find(draft=>draft.id===draftId && memberIds.includes(draft.conversationId));
  useLayoutEffect(()=>{setOpenDraftId(draftId ?? null);setEditingDock(false);},[id,draftId,from,client]);
  useLayoutEffect(() => {
    alive.current=true;
    setPauseState('idle'); setHistoryError(null);setPaging(false);pageBusy.current=false;autoNewer.current=null;pendingLocation.current=null;pagingRead.current++;jumpRequests.current.clear();selectedNavigation.current=null;
    setViewer(null);viewerOpen.current=false;pickerBusy.current=false;mediaCache?.setViewerOpen(false);
    quoteFocusRevision.current=null;
    setReactionPicker(false);setReactionEmoji('');setReactionAnchor(null);setSelectedMode('actions');setEditDraftText('');setMutationError(null);setMutating(false);setDismissingAll(false);
    setEmojiOpen(false); setSelection(undefined); setQuote(null); setSelected(null);invalidateTask();setPermissions(false);
    setAttachment(null);setPicking(false);setAudioClip(null);setAudioBusy(false);
    setDraftFeedback(null);setResolvedDraftIds([]);setDrafting(false);setDraftUnconfirmed(false);draftUnknownScope.current=null;draftRequest.current=null;turns.current.clear();draftOffsets.current.clear();knownMedia.current.clear();
    composerState.current=null; seenMessage.current=null;
    return () => { alive.current=false; draftRequest.current=null; cancelViewed();viewerOpen.current=false;mediaCache?.setViewerOpen(false); };
  }, [id,history,client,cancelViewed]);
  useFocusEffect(useCallback(() => {
    focusedRef.current = true; setFocused(true);
    return () => { focusedRef.current = false; setFocused(false); invalidateTask(); typing.clear(); cancelViewed(); };
  }, [id, history, typing.clear, cancelViewed, invalidateTask]));
  useEffect(() => { if (c?.control === 'assistant_allowed') setPauseState('idle'); }, [c?.control]);
  const last = snapshot?.lastMessages.find(m => group ? m.id===group.lastMessageId : m.conversationId === id);
  const loadedVersion = useRef<string | null>(null);
  const pendingHistory = useRef<{history:HistoryCache;version:string;request:Promise<unknown>} | null>(null);
  const [readyVersion, setReadyVersion] = useState<string | null>(null);
  const historyVersion=group?.revision ?? snapshot?.historyVersions[id] ?? 0;
  const version = JSON.stringify([id,draftId,historyVersion,last?.id,last?.text,last?.reaction,last?.media?.access]);
  const retryHistory = useRef(false);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  useEffect(() => {
    if (retryHistory.current && focused && foreground && status==='online' && !paging) {
      retryHistory.current=false;
      setHistoryAttempt(attempt=>attempt+1);
    }
  }, [snapshot, focused, foreground, status, paging]);
  useEffect(() => {
    retryHistory.current=false;
    if (covered || !id || status !== 'online' || paging || loadedVersion.current===version && history.get(id) && !history.get(id)?.stale) return;
    let active = true;
    const previous = pendingHistory.current;
    void (async () => {
      // A new version must not adopt the response from an older in-flight fetch.
      if (previous?.history === history && previous.version !== version) await previous.request.catch(() => {});
      if (!active || search?.current()===false) return;
      const openingDraft=!isDesktopWeb && selectedDraft && selectedNavigation.current!==selectedDraft.id;
      if(openingDraft){selectedNavigation.current=selectedDraft.id;pendingLocation.current={source:selectedDraft.triggerMessageId,draftId:selectedDraft.id};finishLocation(selectedDraft.triggerMessageId);}
      const currentPage=history.get(id);
      const followTail=!openingDraft && !pendingLocation.current && !currentPage?.hasNewer && scrolling.position.following && scrolling.position.editor===null;
      if(!followTail)scrolling.preserve?.();
      const request = selectedDraft && pendingLocation.current?.source===selectedDraft.triggerMessageId && !currentPage?.messages.some(message=>message.id===selectedDraft.triggerMessageId)
        && discovery?.capabilities?.historyPaging ? history.around(id,selectedDraft.triggerMessageId)
        : followTail && currentPage && discovery?.capabilities?.historyPaging && typeof history.latest==='function' ? history.latest(id)
        : history.load(id, loadedVersion.current !== version || !!currentPage?.stale);
      pendingHistory.current = { history, version, request };
      await request;
      if (active) { loadedVersion.current = version; setReadyVersion(version); setHistoryError(null); }
    })().catch(e => {
      if (!active) return;
      retryHistory.current = e instanceof ReadError;
      setHistoryError(e instanceof Error ? e.message : 'Could not load messages.');
    });
    return () => { active = false; };
  }, [id, history, version, status, paging, historyAttempt,covered]);
  useEffect(()=>{
    if(covered || !draftReady || status!=='online' || !id || readOnly)return;
    const hasText=occupied;
    if(composerState.current?.id===id&&composerState.current.hasText===hasText)return;
    let active=true;let retry:ReturnType<typeof setTimeout> | undefined;
    setPauseState('pending');
    void composer(id,hasText).then(()=>{
      if(active){composerState.current={id,hasText};setPauseState('acknowledged');}
    }).catch(e=>{
      if(active){composerState.current=null;setPauseState('failed');reportError(e instanceof Error?e.message:'AI pause was not acknowledged.');retry=setTimeout(()=>setComposerRetry(n=>n+1),2000);}
    });
    return()=>{active=false;clearTimeout(retry);};
  },[id,occupied,draftReady,status,composer,composerRetry,readOnly,covered]);
  useLayoutEffect(()=>{
    if(!target)return;
    pendingLocation.current=null;pendingHistory.current=null;jumpRequests.current.clear();
    pagingRead.current++;pageBusy.current=false;setPaging(false);cancelViewed();
  },[target,cancelViewed]);
  useEffect(()=>{
    if(!target || !search || !focused || !foreground || !scrolling.settled || !scrolling.sourceVisible(target.source.messageId))return;
    const current=()=>search.current() && focusedRef.current && isForeground() && currentScreen() && scrolling.isVisibilityCurrent();
    if(!current())return;
    // Confirm against a second physical read, not the requested scroll offset.
    return scrolling.verifyVisibility(()=>{
      if(!current() || !search.confirm(target))return;
      selectedNavigation.current=draftId ?? null;
      loadedVersion.current=version;setReadyVersion(version);setHistoryError(null);
      autoNewer.current='search';
    },current);
  },[target,focused,foreground,scrolling.settled,scrolling.visibilityRevision,version]);
  const seenMessage = useRef<string | null>(null);
  useEffect(() => {
    cancelViewed();
    const visible=new Set(scrolling.visibleIds ?? []);
    const ids=messages.filter(message=>visible.has(message.id) && message.direction==='inbound'
      && !cached?.unavailableSourceIds?.includes(message.id)).map(message=>message.id).slice(0,100);
    const key=JSON.stringify([historyVersion,ids]),dialogRevision=dialogScope.revision;
    if (covered || !ids.length || !discovery?.capabilities?.historyPaging || !focused || !foreground || !positioned || !scrolling.settled || historyError || cached?.stale || paging || viewer || dialogScope.reaction || dialogScope.permissions || dialogScope.pause
      || readyVersion !== version || status !== 'online' || seenMessage.current === key) return;
    let active=true;
    const current=()=>active && search?.current()!==false && dialogs.current===dialogScope && dialogScope.revision===dialogRevision && !dialogScope.reaction && !dialogScope.permissions && !dialogScope.pause && !viewerOpen.current
      && focusedRef.current && isForeground() && !position.dragging && position.target===null && scrolling.isVisibilityCurrent?.()!==false
      && currentScreen() && history.get(id)===cached;
    viewedTimer.current = setTimeout(() => {
      if(!current())return;
      viewedProbe.current=scrolling.verifyVisibility?.(()=>{
        if(!current())return;
        seenMessage.current = key;
        void viewedMessages(id, ids).catch(() => { if (seenMessage.current === key) seenMessage.current = null; });
      },current);
    }, 600);
    return ()=>{active=false;cancelViewed();};
  }, [covered,id, cached, historyVersion, version, readyVersion, focused, foreground, positioned, scrolling.visibilityRevision, scrolling.settled, historyError, paging, viewer, dialogScope, dialogChange, status, viewedMessages, position, cancelViewed]);
  useEffect(()=>{
    if(!draftUnconfirmed || draftFeedback?.draft || !c || draftUnknownScope.current?.id!==id || draftUnknownScope.current.client!==client)return;
    const available=snapshot?.drafts.filter(draft=>draft.accountId===snapshot.accountId && draft.conversationId===id
      && draft.workflowVersion===c.workflowVersion && ['pending','needs_owner'].includes(draft.state)).sort((a,b)=>b.createdAt-a.createdAt)[0];
    if(available)setDraftFeedback({text:'A current draft is available. The earlier request outcome is still unconfirmed.',draft:available});
  },[snapshot,id,c,draftUnconfirmed,draftFeedback]);
  const currentScreen = () => alive.current && activeId.current===id && activeClient.current===client;
  const taskMembers=discovery?.capabilities?.tasks && c && snapshot ? snapshot.conversations
    .filter(member=>memberIds.includes(member.id) && member.accountId===c.accountId
      && (member.kind==='direct' || (member.kind==='unknown' && member.id.endsWith('@lid'))))
    .map(member=>[member.id,member.contactId]) : [];
  const taskScope=discovery?.capabilities?.tasks===true && snapshotFresh && status==='online' && acceptedScope
    && snapshot?.accountId===acceptedScope.accountId && sameScope(acceptedScope,snapshot.profileScope) && sameScope(acceptedScope,discovery.scope)
    && c?.kind==='direct' && c.accountId===acceptedScope.accountId && !!c.contactId && !readOnly && memberIds.includes(id)
    && focused && foreground && !covered && !target && !viewer && cached && !cached.stale && !historyError
    && (!group || cached.sourceEpoch===group.sourceEpoch)
    ? JSON.stringify([sessionKey,id,nav,draftId,from,c.contactId,taskMembers,group?.sourceEpoch]) : null;
  const eligibleTask=(m:Message)=>!!taskScope && m.accountId===c?.accountId && memberIds.includes(m.conversationId)
    && !cached?.unavailableSourceIds?.includes(m.id) && taskMessage(m)
    && taskMembers.some(([memberId])=>memberId===m.conversationId);
  const taskAvailable=selected && selectedTaskScope===taskScope && eligibleTask(selected)
    && messages.some(m=>sameTaskMessage(m,selected));
  useLayoutEffect(()=>{
    if(selectedMode==='task' && !taskAvailable)changeSelected(null);
    else if(selectedTaskScope && !taskAvailable)setSelectedTaskScope(null);
  },[selectedMode,selectedTaskScope,taskAvailable]);
  const taskGesture=selectedGesture.current;
  const openTask=(message:Message)=>{
    if(!currentScreen() || !focusedRef.current || !isForeground() || search?.current()===false || history.get(id)!==cached)return;
    typing.clear();
    selectMessage(message);
    activeTaskGesture.current=selectedGesture.current;
    setSelectedMode('task');
  };
  const closeViewer=()=>{
    if(!currentScreen())return;
    viewerOpen.current=false;mediaCache?.setViewerOpen(false);voice.current?.setViewerBlocked(false);setViewer(null);scrolling.restore?.();
  };
  const openViewer=(message:Message)=>{
    if(!currentScreen() || !discovery?.capabilities?.privateMediaCache || viewerOpen.current)return;
    if(pickerBusy.current || voice.current?.isBusy() || voice.current?.setViewerBlocked(true)===false){setHistoryError('Close the picker or finish microphone preparation, recording or audio stop before opening media.');return;}
    viewerOpen.current=true;cancelViewed();scrolling.preserve?.();pendingLocation.current=null;pagingRead.current++;history.cancelPageReads?.(id);pageBusy.current=false;setPaging(false);mediaCache.setViewerOpen(true);setViewer(message);
  };
  useLayoutEffect(()=>{if(viewer && (!focused || !foreground))closeViewer();},[viewer,focused,foreground]);
  useEffect(()=>{if(viewer){const current=messages.find(message=>message.id===viewer.id);
    const revoke=()=>{mediaCache.invalidate(viewer);closeViewer();};
    if(cached?.unavailableSourceIds?.includes(viewer.id) || current && (!current.media || current.media.viewOnce || current.media.access==='expired')){revoke();return;}
    if(viewer.media?.kind==='video'){
      const expiresAt=current?.media?.expiresAt ?? viewer.media.expiresAt;
      if(expiresAt!==null){let timer:ReturnType<typeof setTimeout>;
        const check=()=>{const remaining=expiresAt-clock.now();if(remaining<=0)revoke();else timer=setTimeout(check,Math.min(remaining,2147483647));};
        check();return()=>clearTimeout(timer);
      }
    }
  }},[cached,viewer,mediaCache,clock]);
  useEffect(()=>{if(!covered && focused && foreground)void mediaCache?.revalidate();},[mediaCache,historyVersion,focused,foreground,covered]);
  const requestDraft = async () => {
    if (!id || readOnly || draftRequest.current || status !== 'online') return;
    const requestId=randomUUID(); draftRequest.current=requestId;
    setDrafting(true);setDraftUnconfirmed(false);setDraftFeedback({text:isDesktopWeb ? 'Waiting for Otherme to finish the draft.' : 'Drafting. Waiting for the Windows service.'});
    try {
      const draft=await mutate('/v1/conversations/'+encodeURIComponent(id)+'/draft',Draft,{requestId});
      if(!currentScreen() || draftRequest.current!==requestId)return;
      if(draft.conversationId!==id || draft.accountId!==snapshot?.accountId) {
        setDraftFeedback({text:'The conversation changed. This draft is not available here.'});return;
      }
      setDraftFeedback({text:'Draft ready',draft});
      if(isDesktopWeb)setOpenDraftId(draft.id);
    } catch(error) {
      if(!currentScreen() || draftRequest.current!==requestId)return;
      const unconfirmed=!(error instanceof ApiError) || error.code==='service_error';
      draftUnknownScope.current=unconfirmed?{id,client}:null;
      setDraftUnconfirmed(unconfirmed);
      setDraftFeedback({text:!unconfirmed && error instanceof ApiError ? error.message+' Review the conversation before requesting another draft.'
        : 'Draft outcome unconfirmed. Refresh status to check for a current draft. Do not repeat the request yet.'});
    } finally {
      if(currentScreen() && draftRequest.current===requestId){draftRequest.current=null;setDrafting(false);}
    }
  };
  const sendComposed=async()=>{
    if(!id || readOnly || !draftReady || status!=='online' || (!text.trim() && !attachment && !audioClip))return;
    const revision=composeRevision.current;
    scrolling.latest();
    try {
      const before=new Set(intents.get().map(row=>row.requestId));
      const capture=intents.enqueue({conversationId:id,composerIdentity,revision,text:text.trim(),quotedMessageId:quote?.id ?? null,
        ...(attachment?{image:attachment}:{}),...(audioClip?{clip:audioClip}:{})},()=>{
        if(!currentScreen() || composeRevision.current!==revision)return;
        composeRevision.current++;setText('');setAttachment(null);setAudioClip(null);setQuote(null);
      });
      const captured=intents.get().find(row=>row.conversationId===id && row.revision===revision && !before.has(row.requestId));
      if(captured)jumpRequests.current.add(captured.requestId);
      await capture;
    } catch(error){if(currentScreen())reportError(error instanceof Error?error.message:'Message could not be saved. Your composition is unchanged.');}
  };
  const onComposerKey = (event:TextInputKeyPressEvent)=>{
    const key=event.nativeEvent;
    if (key.key!=='Enter' || 'shiftKey' in key && key.shiftKey || 'isComposing' in key && key.isComposing || 'keyCode' in key && key.keyCode===229) return;
    if ('altKey' in key && key.altKey || 'ctrlKey' in key && key.ctrlKey || 'metaKey' in key && key.metaKey) return;
    event.preventDefault();
    if (!covered && search?.current()!==false && !('repeat' in key && key.repeat) && focusedRef.current && !viewerOpen.current && !picking && !audioBusy) void sendComposed();
  };
  const restoreIntent=(row:PendingIntent)=>{
    void intents.restore(row.requestId,value=>{
      if(!currentScreen() || row.conversationId!==id || readOnly || text || quote || attachment || audioClip || picking || audioBusy)return false;
      composeRevision.current++;setText(value.text);
      setQuote(messages.find(message=>message.id===value.quotedMessageId) ?? null);
      if(value.mediaKind)reportError('Attachment unavailable here. Reattach it explicitly before sending.');
      else if(value.quotedMessageId && !messages.some(message=>message.id===value.quotedMessageId))reportError('The original quote is unavailable. Select a valid quote before sending.');
      return true;
    }).catch(error=>{if(currentScreen())reportError(error instanceof Error?error.message:'Could not restore this message.');});
  };
  const holdComposer=async()=>{
    if(readOnly || viewerOpen.current)throw new Error('Close the viewer and open the current conversation before choosing media.');
    await composer(id,true);
    if(!alive.current || activeId.current!==id || activeClient.current!==client)throw new Error('Conversation changed. Try again.');
    composerState.current={id,hasText:true};setPauseState('acknowledged');
  };
  const openDesktopReaction=(message:Message,anchor:ReactionAnchor)=>{
    if(!currentScreen() || !focusedRef.current || viewerOpen.current)return;
    selectedGesture.current++;setSelectedMode('actions');changeSelected(message,anchor);
  };
  const chooseReaction=(emoji:string)=>{
    if(!selected || readOnly || status!=='online' || busy || !currentScreen())return;
    const action=OwnerAction.safeParse({kind:'reaction',reaction:{targetMessageId:selected.id,emoji},reason:emoji ? 'Owner manual reaction.' : 'Owner removed reaction.'});
    if(!action.success){reportError('Choose one emoji for a reaction.');return;}
    const revision=selectedGesture.current;
    void intents.enqueue({conversationId:id,composerIdentity:composerIdentity+':reaction',revision,text:'',quotedMessageId:null,action:action.data},()=>{})
      .catch(error=>{if(currentScreen())reportError(error instanceof Error?error.message:'Reaction could not be saved.');});
    if (emoji && reactionAnchor) setRecentReactions(previous=>[emoji,...previous.filter(value=>value!==emoji)].slice(0,12));
    changeSelected(null);
  };
  const submitEdit=async()=>{
    if(!selected || readOnly || status!=='online' || mutating || !editDraftText.trim() || !currentScreen())return;
    const target=selected, nextText=editDraftText.trim();
    setMutating(true);setMutationError(null);
    try {
      const result=await client.editMessage(id,target.id,nextText,randomUUID());
      if(!currentScreen())return;
      if(result.state==='unknown'){setMutationError('Edit outcome unconfirmed. Refresh to check; do not resend.');return;}
      changeSelected(null);
      void refresh();
      void pageHistory('refresh');
    } catch(error) {
      if(currentScreen())setMutationError(error instanceof Error ? error.message : 'Message could not be edited.');
    } finally { if(currentScreen())setMutating(false); }
  };
  const submitDelete=async()=>{
    if(!selected || readOnly || status!=='online' || mutating || !currentScreen())return;
    const target=selected;
    setMutating(true);setMutationError(null);
    try {
      const result=await client.deleteMessage(id,target.id,randomUUID());
      if(!currentScreen())return;
      if(result.state==='unknown'){setMutationError('Delete outcome unconfirmed. Refresh to check; do not resend.');return;}
      changeSelected(null);
      void refresh();
      void pageHistory('refresh');
    } catch(error) {
      if(currentScreen())setMutationError(error instanceof Error ? error.message : 'Message could not be deleted.');
    } finally { if(currentScreen())setMutating(false); }
  };
  const dismissAllDrafts=async()=>{
    if(!id || readOnly || status!=='online' || dismissingAll || !currentScreen())return;
    setDismissingAll(true);
    try {
      await client.dismissAllDrafts(id,randomUUID());
      if(!currentScreen())return;
      setDraftFeedback(null);
      void refresh();
    } catch(error) {
      if(currentScreen())reportError(error instanceof Error ? error.message : 'Could not dismiss drafts.');
    } finally { if(currentScreen())setDismissingAll(false); }
  };
  const busy=picking || audioBusy;
  const turnDrafts=new Map<string,Draft>();
  const localDraft=draftFeedback?.draft;
  const allDrafts=[...(localDraft?[localDraft]:[]),...(snapshot?.drafts ?? [])];
  for(const original of allDrafts)if(memberIds.includes(original.conversationId)){
    const physical=snapshot?.conversations.find(value=>value.id===original.conversationId);
    const draft=physical && physical.workflowVersion>original.workflowVersion && original.state==='pending' ? {...original,state:'stale' as const} : original;
    const previous=turnDrafts.get(draft.triggerMessageId);
    if(!previous || draft.createdAt>previous.createdAt || draft.id===previous.id && draft.revision>=previous.revision)turnDrafts.set(draft.triggerMessageId,draft);
  }
  if(selectedDraft){const shown=turnDrafts.get(selectedDraft.triggerMessageId);if(!shown || shown.id!==selectedDraft.id)turnDrafts.set(selectedDraft.triggerMessageId,selectedDraft);}
  const feedbackDraft=localDraft ? turnDrafts.get(localDraft.triggerMessageId) : undefined;
  const draftOutcome=feedbackDraft ? feedbackDraft.state==='stale' ? 'The conversation changed. This draft is outdated.'
    : feedbackDraft.action.kind==='silence' ? 'No reply suggested. '+feedbackDraft.action.reason
    : feedbackDraft.action.kind==='handover' || feedbackDraft.state==='needs_owner' ? 'Needs your input. '+feedbackDraft.action.reason
    : feedbackDraft.state==='pending' ? 'Draft ready' : 'Draft '+feedbackDraft.state : draftFeedback?.text;
  const pageHistory=async(direction:'older'|'newer'|'latest'|'refresh')=>{
    if(covered || search?.current()===false)return;
    if(pageBusy.current && direction!=='latest')return;const request=++pagingRead.current;
    cancelViewed();
    if(direction==='latest'){
      pendingLocation.current=null;history.cancelPageReads?.(id);scrolling.latest();
    }else scrolling.preserve?.();
    if(direction==='latest' || direction==='refresh')autoNewer.current=null;
    pageBusy.current=true;setPaging(true);
    try {await (direction==='refresh' || !discovery?.capabilities?.historyPaging ? history.load(id,true):history[direction](id));
      if(!currentScreen() || request!==pagingRead.current)return;
      loadedVersion.current=version;setHistoryError(null);setReadyVersion(version);if(direction!=='latest')scrolling.restore?.();
    }catch(error){if(currentScreen() && request===pagingRead.current)setHistoryError(error instanceof Error?error.message:'Could not load this page.');}
    finally {if(currentScreen() && request===pagingRead.current){pageBusy.current=false;setPaging(false);}}
  };
  useEffect(()=>{
    if(covered || !focused || !foreground || viewer || status!=='online' || historyError || paging || pageBusy.current || !cached?.hasNewer
      || !scrolling.settled || !scrolling.atBottom || pendingLocation.current || position.editor!==null)return;
    const edge=JSON.stringify([id,cached.sourceEpoch,cached.revision,cached.afterCursor]);
    if(!cached.afterCursor || autoNewer.current==='search' || autoNewer.current===edge)return;
    autoNewer.current=edge;void pageHistory('newer');
  },[id,cached,focused,foreground,viewer,status,historyError,paging,scrolling.settled,scrolling.atBottom]);
  useEffect(()=>{for(const row of pending)if(jumpRequests.current.has(row.requestId) && row.phase==='accepted'){
    jumpRequests.current.delete(row.requestId);
    if(focused && foreground && position.following && discovery?.capabilities?.historyPaging)void pageHistory('latest');
  }},[pending,focused,foreground]);
  const locateSource=async(source:string,selectedId?:string)=>{
    cancelViewed();
    if(cached?.unavailableSourceIds?.includes(source)){setHistoryError('The original source has conflicting copies and is unavailable.');return;}
    const request=++pagingRead.current;pageBusy.current=false;scrolling.preserve?.();pendingLocation.current={source,draftId:selectedId};
    if(messages.some(message=>message.id===source)){history.cancelPageReads?.(id);history.pin?.(id,{id:source,offset:0});setPaging(false);finishLocation(source);return;}
    if(!discovery?.capabilities?.historyPaging){setHistoryError('This service only provides the latest message window. The original source is not loaded.');return;}
    pageBusy.current=true;setPaging(true);
    try {const page=await history.around(id,source);if(!currentScreen() || request!==pagingRead.current)return;
      if(!page.messages.some(message=>message.id===source) || page.unavailableSourceIds?.includes(source)){
        pendingLocation.current=null;setHistoryError('The original source is missing, conflicting or expired.');
      }else {loadedVersion.current=version;setHistoryError(null);setReadyVersion(version);}
    }catch(error){if(currentScreen() && request===pagingRead.current)setHistoryError(error instanceof Error?error.message:'The original source could not be loaded.');}
    finally {if(currentScreen() && request===pagingRead.current){pageBusy.current=false;setPaging(false);}}
  };
  const viewDraft=async()=>{if(feedbackDraft)await locateSource(feedbackDraft.triggerMessageId,feedbackDraft.id);};
  const displayedDrafts=[...turnDrafts.values()].filter(draft=>!resolvedDraftIds.includes(draft.id) && (['pending','needs_owner','stale'].includes(draft.state)
    || !isDesktopWeb && (draft.id===draftId || draft.id===localDraft?.id && !['approved','dismissed'].includes(draft.state))));
  const inReview = from==='review';
  const draftMode = c?.kind==='direct' && !c.excluded && (c.mode==='draft_only' || c.mode===null);
  const dockDraft = isDesktopWeb ? displayedDrafts.find(d=>d.id===openDraftId && (inReview || draftMode || d.state==='needs_owner'))
    ?? (inReview ? displayedDrafts.find(d=>d.id===draftId) : undefined)
    ?? displayedDrafts.filter(d=>d.state==='needs_owner' || draftMode && d.state==='pending')
      .sort((a,b)=>Number(b.state==='needs_owner')-Number(a.state==='needs_owner') || b.createdAt-a.createdAt)[0] : undefined;
  const displayedDraftIds=new Set(isDesktopWeb ? [] : displayedDrafts.map(draft=>draft.id));
  const turnIds=[...messages.map(message=>message.id),...[...turnDrafts].filter(([source,draft])=>displayedDraftIds.has(draft.id) && !messages.some(message=>message.id===source)).map(([source])=>source)];
  function finishLocation(source:string,measured=false){
    const target=pendingLocation.current;if(covered || !currentScreen() || target?.source!==source || scrolling.hasCurrentGeometry?.()===false)return;
    if(target.bodyLocated && scrolling.position.editor!==null){pendingLocation.current=null;return;}
    const actual=history.get(id)?.messages.some(message=>message.id===source);
    if(target.bodyLocated && (!actual || !target.contextArrived))return;
    if(target.bodyLocated && actual && !measured){requestAnimationFrame(()=>{if(pendingLocation.current===target)finishLocation(source,true);});return;}
    const offset=turns.current.get(source),card=target.draftId && displayedDraftIds.has(target.draftId)?draftOffsets.current.get(target.draftId):0;
    if(offset===undefined || card===undefined || !actual && !target.draftId)return;
    scrolling.locate(offset+card,()=>{
      if(pendingLocation.current!==target)return;
      if(actual)pendingLocation.current=null;else target.bodyLocated=true;
    });
  }
  useLayoutEffect(()=>{
    for(const message of messages){const previous=knownMedia.current.get(message.id);
      if(previous?.media && !message.media || cached?.unavailableSourceIds?.includes(message.id))mediaCache?.invalidate(previous ?? message);
    }
    knownMedia.current=new Map(messages.filter(message=>message.media).map(message=>[message.id,message]));
    const target=pendingLocation.current;
    if(target && !target.contextArrived && messages.some(message=>message.id===target.source))target.contextArrived=true;
    scrolling.retainRows?.(messages.map(message=>message.id),turnIds,layouts=>{
      if(!currentScreen() || history.get(id)!==cached)return;
      turns.current.clear();
      for(const [source,row] of layouts){
        turns.current.set(source,row.y);
        const draft=turnDrafts.get(source);if(draft)draftOffsets.current.set(draft.id,row.sourceY+row.sourceHeight);
      }
      const target=pendingLocation.current;if(target)finishLocation(target.source);
    });
  },[cached,turnIds.join('\n'),[...displayedDraftIds].join('\n')]);
  const renderPart=(part:PendingPart)=><View key={part.id} style={{gap:5}}>
    {part.kind!=='text' && <View accessibilityLabel={part.kind==='audio'?'Voice message':'Photo'} style={{flexDirection:'row',alignItems:'center',gap:10,minHeight:64}}>
      {part.kind==='audio'?<Mic size={26} color={palette.muted}/>:<ImageIcon size={32} color={palette.muted}/>}
      <Text style={{color:palette.text,fontFamily:fonts.regular,fontSize:15}}>{part.kind==='audio'?'Voice message':'Photo'}</Text>
    </View>}
    {!!part.text && <Text selectable style={{color:palette.text,fontFamily:fonts.regular,fontSize:15}}>{part.text}</Text>}
    <View style={{alignSelf:'flex-end',flexDirection:'row',alignItems:'center',gap:6,minHeight:18}}>
      {part.createdAt!==undefined && <Text style={{color:palette.muted,fontSize:11}}>{messageTime.format(part.createdAt)}</Text>}
      <OutgoingStatus receipt={part.receipt} deliveryState={part.state} simulated={part.simulated ?? snapshot?.demo}/>
    </View>
  </View>;
  const dismissableDrafts = (snapshot?.drafts ?? []).filter(d => memberIds.includes(d.conversationId) && (d.state === 'pending' || d.state === 'stale'));
  const showDismissAll = !readOnly && (dismissableDrafts.length >= 2 || (dismissableDrafts.length === 1 && dismissableDrafts[0]?.state === 'stale'));
  const showControls = !readOnly && !!c && c.kind === 'direct' && c.mode !== 'never_reply' && !c.excluded;
  // Effective chat policy includes alias exclusions. Group aiBlocked also covers pauses and quiet hours.
  const contactEligible = permissions && focused && foreground && status==='online' && showControls && acceptedScope?.accountId===c.accountId
    && snapshot?.modelConsent && (!id.includes('@') || /^\d+@s\.whatsapp\.net$/.test(id));
  const canDraft = showControls && c.control!=='manual';
  const draftDisabled = drafting || draftUnconfirmed || status!=='online';
  const [retries,setRetries]=useState<TranscriptRetry[]>([]);
  const [confirmation,setConfirmation]=useState<string|null>(null);
  const [retryStatus,setRetryStatus]=useState<Record<string,string>>({});
  const retryLock=useRef(false);
  const checkRetries=!covered && canDraft && !!snapshot?.modelConsent && focused && foreground && !viewer && !draftDisabled
    && !cached?.stale && !historyError && messages.some(m=>m.direction==='inbound' && m.media?.kind==='audio');
  useEffect(()=>{
    setRetries([]);setConfirmation(null);setRetryStatus({});
    if(!checkRetries)return;
    let active=true;
    void client.transcriptRetries(id).then(rows=>{if(active)setRetries(rows);}).catch(()=>{});
    return ()=>{active=false;};
  },[client,id,checkRetries,c?.workflowVersion,version]);
  const retryTranscript=async(row:TranscriptRetry)=>{
    if(!checkRetries || !currentScreen() || retryLock.current || confirmation!==row.attemptId)return;
    retryLock.current=true;setConfirmation(null);
    const attemptId=row.attemptId;
    const feedback=(text:string)=>setRetryStatus(previous=>({...previous,[attemptId]:text}));
    feedback('Transcribing…');
    try{
      await client.retryTranscript(id,row);
      if(currentScreen())feedback('Transcript saved. Request a draft when ready.');
    }catch{
      if(currentScreen())feedback('Transcript not confirmed. You may have been charged. Reopen this chat to check before trying again.');
    }finally{retryLock.current=false;}
  };
  const mobileBudget = useDraftBudget(c,!isDesktopWeb && canDraft && displayedDrafts.some(draft=>draft.state==='stale' && draft.conversationId===id),drafting);
  const mobileAllUsed = !!mobileBudget && mobileBudget.attempts>=mobileBudget.totalLimit;
  const updateDraft = {run:()=>{void requestDraft();},disabled:draftDisabled};
  const latestIncoming = messages.findLast(message=>message.direction==='inbound');
  const hasNewMessages = (draft:Draft) => {
    const isNew = (message:Message) => message.id!==draft.triggerMessageId && message.direction==='inbound' && message.occurredAt>draft.createdAt;
    return draft.state==='stale' && (!!latestIncoming && isNew(latestIncoming)
      || !!snapshot?.lastMessages?.some(message=>memberIds.includes(message.conversationId) && isNew(message)));
  };
  const controlActions = showDismissAll ? <>
    <Pressable accessibilityRole="button" accessibilityLabel={'Dismiss all drafts'} disabled={dismissingAll || status !== 'online'}
      onPress={() => { void dismissAllDrafts(); }}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0, minHeight: 34, paddingHorizontal: 12, borderRadius: 17, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border, opacity: dismissingAll || status !== 'online' ? 0.5 : 1 }}>
      <Text style={{ color: palette.muted, fontFamily: fonts.semibold, fontSize: 12, lineHeight: 16 }} numberOfLines={1}>
        {dismissingAll ? 'Dismissing…' : dismissableDrafts.length === 1 ? 'Dismiss stale draft' : 'Dismiss '+dismissableDrafts.length+' drafts'}
      </Text>
    </Pressable>
  </> : null;
  const resolveDraft = (resolvedId:string)=>{
    setOpenDraftId(current=>current===resolvedId ? null : current);
    setResolvedDraftIds(prev=>prev.includes(resolvedId)?prev:[...prev,resolvedId]);
    setDraftFeedback(current=>current?.draft?.id===resolvedId?null:current);
  };
  const afterDraftSend = ()=>{if(discovery?.capabilities?.historyPaging)void pageHistory('latest');else scrolling.latest();};
  const today=new Date();
  const yesterday=new Date(today);
  yesterday.setDate(today.getDate()-1);
  const header = <View style={{minHeight:isDesktopWeb ? 61 : 54,flexDirection:'row',alignItems:'center',paddingLeft:isDesktopWeb ? 17 : 4,paddingRight:isDesktopWeb ? 17 : 8,
    gap:isDesktopWeb ? 10 : 4,borderBottomWidth:1,borderColor:palette.border,backgroundColor:isDesktopWeb ? palette.surface : palette.background}}>
    {!isDesktopWeb && <Pressable accessibilityRole="button" accessibilityLabel="Back to Chats" onPress={() => router.dismissTo('/(tabs)')}
      style={{ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' }}>
      <ChevronLeft color={palette.text} size={24}/>
    </Pressable>}
    <Pressable accessibilityRole="button" accessibilityLabel={'View details for '+(c?.name ?? 'conversation')} disabled={!c}
      onPress={()=>changePermissions(true)} style={{flex:1,minWidth:0,flexDirection:'row',alignItems:'center',gap:9,paddingVertical:6}}>
      {c && <Avatar name={c.name} size={38}/>}
      <View style={{flex:1,minWidth:0,gap:2}}>
        <Text numberOfLines={1} style={{color:palette.text,fontFamily:fonts.semibold,fontSize:16}}>{c?.name ?? 'Conversation'}</Text>
        {!isDesktopWeb && c?.mode==='auto_reply' && c.control!=='manual' && <ChatBadge conversation={c} compact/>}
        {isDesktopWeb && c && <Text style={{fontFamily:fonts.regular,fontSize:12,color:palette.muted}}>{c.kind==='group' ? 'WhatsApp group' : 'WhatsApp chat'}</Text>}
      </View>
    </Pressable>
    <View style={{flexDirection:'row',alignItems:'center',gap:4,flexShrink:0}}>
      {c && search?.enabled && <Pressable ref={searchButton} accessibilityRole="button" accessibilityLabel="Search this chat"
        onPress={()=>search.show(searchButton.current,group?.id ?? id)} style={{width:40,height:40,alignItems:'center',justifyContent:'center'}}>
        <Search size={20} color={palette.text}/>
      </Pressable>}
      {!isDesktopWeb && canDraft && <Pressable accessibilityRole="button" accessibilityLabel="Draft reply"
        accessibilityState={{busy:drafting,disabled:draftDisabled || mobileAllUsed}} disabled={draftDisabled || mobileAllUsed}
        onPress={updateDraft.run} style={{width:40,height:40,alignItems:'center',justifyContent:'center',opacity:draftDisabled || mobileAllUsed ? 0.5 : 1}}>
        {drafting ? <ActivityIndicator size="small" color={palette.accent}/> : <WandSparkles size={20} color={palette.accent}/>}
      </Pressable>}
      {!isDesktopWeb && showControls && <PauseControls conversation={c} compact menuOnly onDialogVisibilityChange={pauseDialogVisibility}/>}
      {isDesktopWeb && showControls && c.control==='manual' && <ChatBadge conversation={c} compact colors={palette}/>}
      {isDesktopWeb && c && <Button compact colors={palette} secondary label={c.mode==='never_reply' || c.excluded || c.kind!=='direct' ? 'AI off'
        : c.mode==='auto_reply' ? 'Auto-reply' : c.mode==='draft_only' ? 'Draft only' : 'Default draft'} onPress={()=>changePermissions(true)}/>}
      {isDesktopWeb && showControls && <PauseControls conversation={c} menuOnly={!!c.pause?.handover} onDialogVisibilityChange={pauseDialogVisibility}/>}
      {isDesktopWeb && <Pressable accessibilityRole="button" accessibilityLabel="Close chat" onPress={() => router.dismissTo('/(tabs)')}
        style={{width:40,height:40,alignItems:'center',justifyContent:'center'}}>
        <X color={palette.text} size={20}/>
      </Pressable>}
      {!isDesktopWeb && c && <Pressable accessibilityRole="button" accessibilityLabel="Contact permissions" onPress={() => changePermissions(true)}
        style={{ width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' }}><SlidersHorizontal color={palette.muted} size={20}/></Pressable>}
    </View>
  </View>;
  if (!c) return <Page header={header} bottomInset><Text style={{ color: palette.muted, fontFamily: fonts.regular }}>{status==='connecting' ? 'Loading conversation…' : 'Conversation unavailable. Connect to the service first.'}</Text></Page>;
  const attachmentPicker = <AttachmentPicker key={'attachments:'+id} desktop={isDesktopWeb} colors={palette}
    audioDisabled={!!text.trim() || !!attachment} onPickAudio={()=>voice.current?.pickAudio()}
    disabled={!!viewer || readOnly || busy || !!audioClip || !draftReady || status!=='online'} onPick={image=>{
      if(!alive.current || activeId.current!==id || activeClient.current!==client){if(process.env.EXPO_OS==='web' && image.uri.startsWith('blob:'))URL.revokeObjectURL(image.uri);return;}
      composeRevision.current++;setAttachment(image);
    }} onBusyChange={value=>{pickerBusy.current=value;setPicking(value);}} beforePick={holdComposer}/>;
  return <Page scroll={false} header={header} bottomInset colors={palette} hideServiceStrip={status==='online' && (isDesktopWeb || snapshot?.connection==='connected' && !snapshot.demo)}>
    {readOnly && <View style={{padding:12,gap:8}}><Text style={{color:palette.muted}}>This is a retired identity. History and original pending work are read-only. Your local draft stays here.</Text><Button label="Open current conversation" secondary onPress={()=>router.push({pathname:'/conversation/[id]',params:{id:group.id}})}/></View>}
    {!isDesktopWeb && controlActions && <View style={{ paddingHorizontal: 12, paddingVertical: 6, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, borderBottomWidth: 1, borderColor: palette.border }}>{controlActions}</View>}
    {(snapshot?.conversations ?? []).filter(member=>member.id!==id && memberIds.includes(member.id) && (member.control==='manual' || member.pause?.composing || member.pause?.sending || member.pause?.handover || member.pause?.indefinite)).map(member=><View key={member.id} style={{paddingHorizontal:12,paddingVertical:6}}><Text style={{color:palette.muted,fontSize:12}}>Linked original identity: {member.name}. {member.pause?.sending?'Send in progress. ':''}{member.pause?.composing?'Composer hold. ':''}{member.pause?.handover?'Owner handover. ':''}{member.control==='manual'?'Manual control.':''} No request or local draft is moved.</Text><Button label="View original identity" secondary onPress={()=>router.push({pathname:'/conversation/[id]',params:{id:member.id}})}/></View>)}
    {localDraftIds.filter(original=>original!==id && memberIds.includes(original)).map(original=><View key={'local-'+original} style={{paddingHorizontal:12,paddingVertical:6}}><Text style={{color:palette.muted,fontSize:12}}>A local draft remains on the original identity. It is not moved into this composer.</Text><Button label="Open original local draft" secondary onPress={()=>router.push({pathname:'/conversation/[id]',params:{id:original}})}/></View>)}
    {!isDesktopWeb && draftFeedback && <View accessibilityLiveRegion="polite" style={{paddingHorizontal:16,paddingVertical:8,gap:4,borderBottomWidth:1,borderColor:palette.border}}>
      <Text style={{color:palette.text,fontFamily:fonts.regular,fontSize:13}}>{draftOutcome}</Text>
      {((draftUnconfirmed && !!draftFeedback.draft) || draftFeedback.text.startsWith('Draft ready.')) && <Text style={{color:palette.muted,fontSize:12}}>{draftFeedback.text}</Text>}
      {feedbackDraft && ['pending','needs_owner','stale'].includes(feedbackDraft.state) && feedbackDraft.action.kind!=='silence' && <Button label="View draft" secondary onPress={()=>{void viewDraft();}}/>}
      {draftUnconfirmed && <Button label="Refresh draft status" secondary disabled={status!=='online'} onPress={()=>{void refresh();}}/>}
    </View>}
    <View style={{ flex: 1, minHeight: 0 }}>
      {(historyError || cached?.stale || cached?.notice) && <View style={{padding:10,gap:6}}><Text accessibilityRole="alert" style={{color:palette.muted}}>{historyError ?? cached?.notice ?? 'Could not refresh messages.'}</Text><Button label="Refresh history" secondary disabled={paging || status!=='online'} onPress={()=>{void pageHistory('refresh');}}/></View>}
      {reactions.filter(value=>memberIds.includes(value.conversationId) && value.accountId===snapshot?.accountId && value.state==='unknown'
        && !messages.some(message=>matchesTarget(value,message) && !cached?.unavailableSourceIds?.includes(message.id))).map(value=><View key={'unlocated-'+value.id} style={{padding:10,gap:4}}>
        <Text accessibilityRole="alert" style={{color:palette.danger,fontSize:12}}>Reaction outcome unconfirmed. Do not resend.</Text>
        <Button label="View original source" secondary disabled={paging || status!=='online'} onPress={()=>{void locateSource(value.targetId);}}/>
      </View>)}
      {!discovery?.capabilities?.historyPaging && <Text style={{color:palette.muted,paddingHorizontal:12,fontSize:12}}>Latest message window only. Update the Windows service for older history.</Text>}
      <View style={{flex:1,minHeight:0,...(isDesktopWeb ? {
        backgroundImage:`radial-gradient(circle, ${palette.border}80 1px, transparent 1.4px)`,backgroundSize:'18px 18px',
      } : {})}}>
      <ScrollView key={'history:'+id} ref={scroll} contentInsetAdjustmentBehavior="never" keyboardDismissMode="none" keyboardShouldPersistTaps="always"
        accessibilityLabel="Conversation history" scrollEnabled style={{ flex: 1 }}
        onLayout={scrolling.onLayout} onContentSizeChange={scrolling.onContentSizeChange}
        onScrollBeginDrag={()=>{pendingLocation.current=null;if(autoNewer.current==='search')autoNewer.current=null;scrolling.onScrollBeginDrag();}} onScrollEndDrag={scrolling.onScrollEndDrag}
        onMomentumScrollBegin={()=>{pendingLocation.current=null;scrolling.onMomentumScrollBegin();}} onMomentumScrollEnd={scrolling.onMomentumScrollEnd}
        scrollEventThrottle={16} onScroll={scrolling.onScroll}>
        <View ref={scrolling.content} collapsable={false} testID="history-content" style={{width:'100%',maxWidth:isDesktopWeb ? undefined : 784,
          alignSelf:'center',paddingHorizontal:isDesktopWeb ? 34 : 12,paddingTop:14,paddingBottom:12+scrolling.editorSpace,gap:4}}>
        {!cached && <View style={{ padding: 24, alignItems: 'center' }}>{historyError ? <Text style={{ color: palette.muted, fontFamily: fonts.regular }}>Could not load messages.</Text> : <ActivityIndicator color={palette.accent}/>}</View>}
        {cached?.hasOlder && <Button label="Load older" secondary disabled={paging || status!=='online'} onPress={()=>{void pageHistory('older');}}/>}
        {turnIds.map((source,index)=>{
          const m=messages.find(message=>message.id===source),draft=turnDrafts.get(source);
          const date = m ? new Date(m.occurredAt) : null;
          const previous = messages[index-1];
          const dayBreak = date && (!previous || date.toDateString()!==new Date(previous.occurredAt).toDateString());
          const targetReactions=m?reactions.filter(value=>matchesTarget(value,m)):[],reaction=targetReactions.at(-1);
          const reactionUnknown=targetReactions.some(value=>value.state==='unknown');
          const projected=targetReactions.filter(value=>value.state!=='failed' && value.state!=='cancelled').at(-1);
          const retry=checkRetries && m?.direction==='inbound' && !m.deleted && m.media?.kind==='audio' && !m.media.viewOnce
            && m.media.access==='available' && (m.media.expiresAt===null || m.media.expiresAt>clock.now()) && !cached?.unavailableSourceIds?.includes(source)
            ? retries.find(row=>row.messageId===source && row.workflowVersion===c.workflowVersion) : undefined;
          const refs=scrolling.rowRefs?.(source);
          return <View key={source} ref={refs?.turn} collapsable={false} testID={'turn-'+source} onLayout={event=>{
            if(!currentScreen() || history.get(id)?.messages!==cached?.messages)return;
            const {y}=event.nativeEvent.layout;turns.current.set(source,y);
            scrolling.refreshRows?.();finishLocation(source);
          }}>
            {dayBreak && <Text style={{alignSelf:'center',borderWidth:1,borderColor:palette.border,borderRadius:18,backgroundColor:palette.surface,
              color:palette.muted,fontFamily:fonts.regular,fontSize:12,paddingHorizontal:11,paddingVertical:4,marginVertical:8}}>
              {date.toDateString()===today.toDateString() ? 'Today' : date.toDateString()===yesterday.toDateString() ? 'Yesterday' : date.toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'})}
            </Text>}
            <View key={m?'source':'missing-source'} ref={refs?.source} collapsable={false} onLayout={event=>{
              if(!currentScreen() || history.get(id)?.messages!==cached?.messages)return;
              const {y,height}=event.nativeEvent.layout;scrolling.refreshRows?.();
              // The card follows this measured sibling with no intervening margin. Keep its editor mounted when the source first arrives.
              if(draft)draftOffsets.current.set(draft.id,y+height);finishLocation(source);
            }}>{m ? cached?.unavailableSourceIds?.includes(source) ? <Text style={{color:palette.muted,padding:8}}>Original source unavailable. Its verified copies conflict.</Text> : <MessageBubble wide={isDesktopWeb} colors={palette} onReact={isDesktopWeb ? openDesktopReaction : undefined} message={projectReaction(m,projected)} active={focused && foreground && !viewer && !covered} visible={scrolling.visibleIds?.includes(m.id) ?? false}
              retainPreview={scrolling.previewIds?.includes(m.id) ?? false} onOpenMedia={openViewer} quoted={messages.find(q=>q.id===m.quotedMessageId)} onSelect={selectMessage} onQuote={quoteMessage}
              onAddTask={isDesktopWeb && readyVersion===version && eligibleTask(m) ? openTask : undefined} onEdit={readOnly ? undefined : openEditMessage} onDelete={readOnly ? undefined : openDeleteMessage} onQuoteSource={source=>{void locateSource(source);}}/>
              : <View style={{padding:8,gap:4}}><Text style={{color:palette.muted,fontSize:12}}>Original message not loaded.</Text><Button label="View original source" secondary disabled={paging || status!=='online'} onPress={()=>{void locateSource(source,draft?.id);}}/></View>}</View>
            {retry && <View style={{padding:8,gap:6}}>
              {retryStatus[retry.attemptId] ? <Text style={{color:palette.muted}}>{retryStatus[retry.attemptId]}</Text>
                : confirmation===retry.attemptId ? <>
                  <Text style={{color:palette.text}}>Send this voice note to OpenRouter again? The first attempt may have cost money. You may be charged again.</Text>
                  <Button label="Confirm paid retry" onPress={()=>{void retryTranscript(retry);}}/>
                  <Button label="Cancel" secondary onPress={()=>setConfirmation(null)}/>
                </> : <Button label="Retry transcription" secondary disabled={retryLock.current} onPress={()=>setConfirmation(retry.attemptId)}/>}
            </View>}
            {m && reaction && (reaction.state!=='accepted' || reactionUnknown) && !cached?.unavailableSourceIds?.includes(source) && <View accessibilityLabel="Reaction status" style={{alignSelf:'flex-end',paddingHorizontal:8,gap:4}}>
              <OutgoingStatus deliveryState={reactionUnknown?'unknown':reaction.state==='accepted'?undefined:reaction.state} simulated={reaction.simulated ?? snapshot?.demo}/>
              {reactionUnknown && <Text accessibilityRole="alert" style={{color:palette.danger,fontSize:12}}>Reaction outcome unconfirmed. Do not resend.</Text>}
              {reaction.state==='failed' && <Text accessibilityRole="alert" style={{color:palette.danger,fontSize:12}}>{reaction.detail ?? 'Reaction not sent.'}</Text>}
              {reaction.state==='cancelled' && <Text style={{color:palette.muted,fontSize:12}}>Reaction not submitted.</Text>}
            </View>}
            {draft && displayedDraftIds.has(draft.id) && <View key={'draft-'+draft.id} onLayout={event=>{if(currentScreen() && history.get(id)?.messages===cached?.messages){draftOffsets.current.set(draft.id,event.nativeEvent.layout.y);scrolling.refreshRows?.();finishLocation(source);}}} style={{paddingVertical:8}}><DraftCard draft={draft} sourceReady={!!m && !cached?.stale && !historyError && readyVersion===version && !cached?.unavailableSourceIds?.includes(source) && !readOnly && (!group || draft.conversationId===group.id)}
              newMessages={hasNewMessages(draft)} refreshDraft={draft.state==='stale' && canDraft && draft.conversationId===id && !mobileAllUsed ? updateDraft : undefined}
              onEditorFocus={scrolling.editorFocus} onEditorBlur={scrolling.editorBlur} onResolved={resolveDraft} onSent={afterDraftSend}/></View>}
          </View>;
        })}
        {pending.filter(row=>memberIds.includes(row.conversationId) && intentVisible(row,messages)).map(row=>{
          const parts=pendingParts(row,messages,cached);if(!parts.length)return null;
          return <View key={row.requestId} accessibilityLabel="Pending outgoing message" accessibilityLiveRegion="polite"
            style={{alignSelf:'flex-end',maxWidth:'86%',padding:12,gap:5,borderRadius:12,backgroundColor:palette.outgoing}}>
            {parts.map(renderPart)}
            {row.quotedMessageId && <Text style={{color:palette.muted,fontSize:12}}>Quoted reply</Text>}
            {['uncertain','failed','stopped'].includes(row.phase) && <Text accessibilityRole="alert" style={{color:palette.danger,fontSize:12}}>{row.detail ?? (row.phase==='uncertain'?'Send outcome unconfirmed. Do not resend.':'Message not sent.')}</Text>}
            {['failed','stopped','waiting'].includes(row.phase) && (row.conversationId===id && !readOnly ? <Button label="Restore to composer" secondary onPress={()=>restoreIntent(row)}/>
              : <Button label="View original pending identity" secondary onPress={()=>router.push({pathname:'/conversation/[id]',params:{id:row.conversationId}})}/>)}
          </View>;
        })}
        {scopedOutboxes.filter(box=>memberIds.includes(box.conversationId) && !pending.some(row=>row.scope.accountId===box.accountId && row.conversationId===box.conversationId && row.requestId===box.requestId)).map(box=>{
          const parts=outboxParts(box,messages,snapshot?.demo,undefined,cached);if(!parts.length)return null;
          return <View key={box.id} accessibilityLabel="Pending outgoing message" style={{alignSelf:'flex-end',maxWidth:'86%',padding:12,gap:5,borderRadius:12,backgroundColor:palette.outgoing}}>
            {parts.map(renderPart)}
            {['unknown','partial'].includes(box.state) && <Text accessibilityRole="alert" style={{color:palette.danger,fontSize:12}}>Send outcome unconfirmed. Do not resend. Later messages are waiting.</Text>}
          </View>;
        })}
        </View>
      </ScrollView>
      {(scrolling.showLatest || cached?.hasNewer) && <Pressable accessibilityRole="button" accessibilityLabel="Jump to latest message" onPress={()=>{void pageHistory('latest');}}
        style={{ position: 'absolute', right: 16, bottom: 12, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 10,
          minHeight: 48, borderRadius: 24, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border }}>
        <ChevronDown size={18} color={palette.accent}/><Text style={{ color: palette.accent, fontFamily: fonts.semibold, fontSize: 13 }}>Latest</Text>
      </Pressable>}
      </View>
      {isDesktopWeb && <DesktopDraftDock key={id} conversation={c} draft={dockDraft} latest={cached?.hasNewer ? undefined : messages.at(-1)}
        open={!!dockDraft && dockDraft.id===openDraftId} onOpen={()=>setOpenDraftId(dockDraft?.id ?? null)} onClose={()=>setOpenDraftId(null)}
        canDismiss={!readOnly && dockDraft?.conversationId===id}
        sourceReady={!!dockDraft && messages.some(m=>m.id===dockDraft.triggerMessageId) && !cached?.stale && !historyError && readyVersion===version
          && !cached?.unavailableSourceIds?.includes(dockDraft.triggerMessageId) && !readOnly && (!group || dockDraft.conversationId===group.id)}
        newMessages={!!dockDraft && hasNewMessages(dockDraft)}
        canDraft={canDraft && (draftMode || inReview && !!dockDraft)} drafting={drafting} draftDisabled={draftDisabled}
        notice={!draftFeedback || draftFeedback.draft && !draftUnconfirmed || !draftMode && !inReview ? undefined : draftOutcome}
        unconfirmed={draftUnconfirmed} onRefresh={()=>{void refresh();}}
        onDraft={updateDraft.run} onLocate={()=>{if(dockDraft)void locateSource(dockDraft.triggerMessageId);}}
        onTakeOver={()=>{setOpenDraftId(null);typing.focus();}} onResolved={resolveDraft} onSent={afterDraftSend} onEditVisibility={setEditingDock}/>}
      {emojiOpen && !(isDesktopWeb && editingDock) && <View accessibilityLabel="Emoji picker" style={{flexDirection:'row',flexWrap:'wrap',paddingHorizontal:16,paddingVertical:6,gap:4,backgroundColor:palette.surface}}>
        {emojis.map(emoji => <Pressable key={emoji} accessibilityRole="button" accessibilityLabel={'Insert '+emoji} style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' }}
          onPress={() => {
            const start=Math.min(selection?.start ?? text.length,text.length);
            const end=Math.min(selection?.end ?? start,text.length);
            const next=text.slice(0,start)+emoji+text.slice(end);
            if(next.length>4000)return;
            editText(next); setSelection({start:start+emoji.length,end:start+emoji.length});
            typing.focus();
          }}><Text style={{fontSize:24}}>{emoji}</Text></Pressable>)}
        <Pressable accessibilityRole="button" accessibilityLabel="Close emoji picker" style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' }} onPress={() => setEmojiOpen(false)}><X size={22} color={palette.muted}/></Pressable>
      </View>}
      <View style={isDesktopWeb && editingDock ? {display:'none'} : undefined}>
      {attachment && <View style={{flexDirection:'row',alignItems:'center',gap:12,padding:10,marginHorizontal:16,backgroundColor:palette.surface,borderRadius:12}}>
        <Image source={{uri:attachment.uri}} accessibilityLabel="Selected image preview" contentFit="contain" style={{width:110,height:100}}/>
        <Text style={{flex:1,color:palette.muted,fontFamily:fonts.regular,fontSize:13}}>Add a caption below</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Remove image" disabled={busy} style={{ minWidth: 48, minHeight: 48, justifyContent: 'center', alignItems: 'center' }} onPress={()=>{composeRevision.current++;setAttachment(null);}}><X color={palette.muted} size={20}/></Pressable>
      </View>}
      {quote && <View style={{padding:12,marginHorizontal:16,borderLeftWidth:3,borderColor:palette.accent,backgroundColor:palette.surface,flexDirection:'row',gap:8}}>
        <View style={{flex:1,minWidth:0,gap:3}}>{isDesktopWeb && <Text style={{color:palette.accent,fontFamily:fonts.semibold,fontSize:13}}>Replying to {quote.direction==='outbound' ? 'you' : c.name}</Text>}
          <Text numberOfLines={2} style={{fontFamily:fonts.regular,color:palette.muted,fontSize:13}}>{quote.text || quote.media?.kind}</Text></View>
        <Pressable accessibilityRole="button" accessibilityLabel="Remove quote" style={{ minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' }} onPress={() => editQuote(null)}><X size={18} color={palette.muted}/></Pressable>
      </View>}
      <VoiceComposer key={'voice:'+id} ref={voice} desktop={isDesktopWeb} colors={palette} clip={audioClip} active={focused && foreground && !viewer} scope={client} inactiveReason={!focused ? 'chat' : 'background'}
        disabled={!!viewer || readOnly || busy || !draftReady || status!=='online'} canSend={!!text.trim() || !!attachment || !!audioClip} sending={false}
        onSend={()=>{void sendComposed();}} onClip={clip=>{
          if(!alive.current || activeId.current!==id || activeClient.current!==client){clip?.release();return;}
          composeRevision.current++;setAudioClip(clip);
        }} onBusyChange={setAudioBusy} beforePick={holdComposer}>
        <View style={{flex:1,flexDirection:'row',alignItems:isDesktopWeb ? 'flex-end' : 'center',minWidth:0,minHeight:isDesktopWeb ? 44 : 48,
          borderWidth:isDesktopWeb ? 0 : 1,borderColor:palette.border,borderRadius:24,backgroundColor:palette.surface}}>
          {isDesktopWeb && attachmentPicker}
          <Pressable accessibilityRole="button" accessibilityLabel="Choose emoji" accessibilityState={{expanded:emojiOpen}}
            style={{width:isDesktopWeb ? 36 : 48,minHeight:isDesktopWeb ? 44 : 48,alignItems:'center',justifyContent:'center'}} onPress={()=>setEmojiOpen(open=>!open)}><Smile size={isDesktopWeb ? 19 : 21} color={palette.muted}/></Pressable>
          <TextInput ref={input} accessibilityLabel="Message" value={text} multiline maxLength={4000} placeholder={attachment ? 'Caption' : isDesktopWeb ? 'Type a message' : 'Message'} placeholderTextColor={palette.muted}
            editable={!readOnly && draftReady && !picking && !audioBusy && !audioClip} onChangeText={editText}
            onFocus={()=>{if(isDesktopWeb)setOpenDraftId(null);typing.onFocus();}} onBlur={typing.onBlur} selection={selection} onSelectionChange={event=>setSelection(event.nativeEvent.selection)}
            onKeyPress={isDesktopWeb ? onComposerKey : undefined} blurOnSubmit={isDesktopWeb ? false : undefined}
            style={[{flex:1,color:palette.text,fontFamily:fonts.regular,fontSize:isDesktopWeb ? 14 : 16,minWidth:0,
              ...(isDesktopWeb ? {height:44,lineHeight:20,paddingVertical:12,paddingHorizontal:7,textAlignVertical:'top' as const}
                : {maxHeight:132,paddingVertical:12,paddingHorizontal:0})},
              process.env.EXPO_OS==='web' ? ({outlineStyle:'none',outlineWidth:0} as Record<string,unknown>) : null]}/>
          {!isDesktopWeb && attachmentPicker}
        </View>
      </VoiceComposer>
      </View>
      {!readOnly && (!draftReady || status!=='online') && <Text accessibilityRole="alert" style={{color:palette.muted,fontSize:12,paddingHorizontal:16,paddingBottom:7}}>
        {!draftReady?'Loading your saved draft…':status==='connecting'?'Waiting for the active account to be confirmed.':'Connect to the service to send.'}
      </Text>}
      {pauseState === 'failed' && <Text style={{ color: palette.danger, fontFamily: fonts.regular, fontSize: 11, textAlign: 'center', paddingBottom: 7 }}>
        AI pause was not acknowledged.
      </Text>}
    </View>
    {viewer && focused && foreground && <MediaViewer key={viewer.id} message={viewer} onClose={closeViewer}
      canPlay={()=>{
        const current=messages.find(message=>message.id===viewer.id);
        return currentScreen() && viewerOpen.current && focusedRef.current && isForeground() && !pickerBusy.current && !voice.current?.isBusy()
          && !cached?.unavailableSourceIds?.includes(viewer.id) && (!current || !!current.media && !current.media.viewOnce && current.media.access!=='expired'
            && (current.media.expiresAt===null || current.media.expiresAt>clock.now()));
      }}/>}
    <PermissionSheet key={sessionKey+':'+id} conversation={c} visible={permissions} onClose={() => changePermissions(false)} desktop={isDesktopWeb} colors={palette}
      guidanceAvailable={!!contactEligible && discovery?.capabilities?.writingGuidance===true
        && sameScope(acceptedScope,discovery.scope) && sameScope(acceptedScope,snapshot?.profileScope)}
      memory={contactEligible ? {
          messages:cached?.stale || historyError || readyVersion!==version ? [] : messages.filter(m=>m.accountId===c.accountId
            && memberIds.includes(m.conversationId) && !cached?.unavailableSourceIds?.includes(m.id)),
          onLocate:source=>{if(currentScreen()){changePermissions(false);void locateSource(source);}},
        } : undefined}
      continuityAvailable={!readOnly && !!acceptedScope && discovery?.capabilities?.conversationContinuity === true}/>
    {isDesktopWeb && selected && reactionAnchor && focused && foreground && !viewer && <DesktopReactions anchor={reactionAnchor} message={selected} palette={palette} disabled={readOnly || busy || status!=='online'}
      recent={recentReactions} onReact={chooseReaction} onClose={()=>changeSelected(null)}/>}
    {/* Web's fade keeps the focus trap alive after close. Finish its opener return before accepting new input. */}
    <Modal transparent visible={selected !== null && !reactionAnchor && (selectedMode!=='task' || !!taskAvailable)} animationType={process.env.EXPO_OS==='web'?'none':'fade'} onRequestClose={() => changeSelected(null)}
      onDismiss={process.env.EXPO_OS==='web'?()=>{
        const revision=quoteFocusRevision.current;quoteFocusRevision.current=null;
        if(revision!==null && revision===composeRevision.current)typing.focus();
      }:undefined}>
      <KeyboardAvoidingView enabled={process.env.EXPO_OS!=='web'} behavior="height" style={{ flex: 1, justifyContent: process.env.EXPO_OS === 'web' ? 'center' : 'flex-end', alignItems: process.env.EXPO_OS === 'web' ? 'center' : 'stretch', paddingHorizontal: process.env.EXPO_OS === 'web' ? 16 : 0, backgroundColor: '#00000088' }}>
        <Pressable style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }} onPress={() => changeSelected(null)}/>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{padding:22,gap:12}}
          style={{ flexGrow:0, maxHeight:'95%', width: '100%', maxWidth: process.env.EXPO_OS === 'web' ? 440 : undefined, backgroundColor: palette.background, borderRadius: process.env.EXPO_OS === 'web' ? 22 : 0, borderTopLeftRadius: 22, borderTopRightRadius: 22, borderWidth: process.env.EXPO_OS === 'web' ? 1 : 0, borderColor: palette.border }}>
          {selected && <View style={{ padding: 10, borderLeftWidth: 3, borderColor: palette.accent, backgroundColor: palette.surface, borderRadius: 8 }}>
            <Text style={{ fontFamily: fonts.semibold, color: palette.accent, fontSize: 12 }}>{selected.direction === 'outbound' ? 'You' : (c?.name ?? 'Contact')}{selectedMode==='task' && ' · '+new Date(selected.occurredAt).toLocaleString()}</Text>
            <Text numberOfLines={2} style={{ fontFamily: fonts.regular, color: palette.muted, fontSize: 13 }}>{selected.text || selected.media?.kind || 'Attachment'}</Text>
          </View>}
          {!!mutationError && <Text accessibilityRole="alert" style={{ color: palette.danger, fontFamily: fonts.regular, fontSize: 13 }}>{mutationError}</Text>}
          {selectedMode==='task' ? selected && taskAvailable && <TaskSourceForm key={taskGesture}
            canSave={()=>activeTaskGesture.current===taskGesture && currentScreen() && focusedRef.current && isForeground()}
            message={selected} conversationId={id} contactId={c.contactId} colors={palette} onClose={()=>changeSelected(null)}/>
          : selectedMode === 'edit' && selected ? <>
            <TextInput accessibilityLabel="Edit message text" value={editDraftText} onChangeText={setEditDraftText} multiline maxLength={4000} autoFocus
              placeholder="Edit message" placeholderTextColor={palette.muted}
              style={{ color: palette.text, fontFamily: fonts.regular, fontSize: 16, minHeight: 88, maxHeight: 180, textAlignVertical: 'top', padding: 12, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border, borderRadius: 12 }}/>
            <Button label={mutating ? 'Saving edit…' : 'Save edit'} disabled={mutating || !editDraftText.trim() || editDraftText.trim() === selected.text.trim() || status !== 'online'} onPress={() => { void submitEdit(); }}/>
            <Button label="Cancel" secondary disabled={mutating} onPress={() => changeSelected(null)}/>
          </> : selectedMode === 'delete' && selected ? <>
            <Text style={{ color: palette.text, fontFamily: fonts.semibold, fontSize: 16 }}>Delete this message for everyone?</Text>
            <Text style={{ color: palette.muted, fontFamily: fonts.regular, fontSize: 13, lineHeight: 20 }}>This requests WhatsApp to delete the message for everyone in the chat and removes it from Otherme history.</Text>
            <Button label={mutating ? 'Deleting…' : 'Delete for everyone'} disabled={mutating || status !== 'online'} onPress={() => { void submitDelete(); }}/>
            <Button label="Cancel" secondary disabled={mutating} onPress={() => changeSelected(null)}/>
          </> : <>
            <Button label="Quote this message" onPress={() => {
              if(process.env.EXPO_OS==='web'){editQuote(selected);quoteFocusRevision.current=composeRevision.current;}
              else quoteMessage(selected);
              changeSelected(null);
            }}/>
            <View style={{ flexDirection: 'row', flexWrap:'wrap', gap:4 }}>{(reactionPicker ? emojis : ['👍','😂','❤️','🙏','🎉','😮','😢','🔥']).map(emoji =>
              <Pressable key={emoji} accessibilityRole="button" accessibilityLabel={'React '+emoji} disabled={readOnly || busy || status!=='online'} onPress={()=>chooseReaction(emoji)} style={{minWidth:48,minHeight:48,alignItems:'center',justifyContent:'center'}}><Text style={{fontSize:24}}>{emoji}</Text></Pressable>)}</View>
            {!reactionPicker ? <Button label="More emoji" secondary onPress={()=>setReactionPicker(true)}/> : <View style={{flexDirection:'row',alignItems:'center',gap:8}}>
              <TextInput accessibilityLabel="Another reaction emoji" placeholder="Paste or type one emoji" placeholderTextColor={palette.muted} value={reactionEmoji} onChangeText={setReactionEmoji} maxLength={64}
                style={{flex:1,color:palette.text,fontFamily:fonts.regular,fontSize:16}}/>
              <Button label="React" disabled={!reactionEmoji || busy || status!=='online'} onPress={()=>chooseReaction(reactionEmoji)}/>
            </View>}
            {selected && taskAvailable && readyVersion===version && <Button label="Add task" secondary onPress={()=>openTask(selected)}/>}
            {selected && (selected.observedReactions ? selected.observedReactions.some(r => (r.actor === 'owner' || r.actor === 'assistant') && !!r.emoji) : !!selected.reaction) && (
              <Button label="Remove my reaction" secondary disabled={readOnly || busy || status !== 'online'} onPress={() => chooseReaction('')}/>
            )}
            {selected && !readOnly && selected.direction === 'outbound' && !selected.deleted && !selected.media && !!selected.text.trim() && (
              <Button label="Edit message" secondary disabled={status !== 'online'} onPress={() => { setEditDraftText(selected.text); setMutationError(null); setSelectedMode('edit'); }}/>
            )}
            {selected && !readOnly && selected.direction === 'outbound' && !selected.deleted && (
              <Button label="Delete for everyone" secondary disabled={status !== 'online'} onPress={() => { setMutationError(null); setSelectedMode('delete'); }}/>
            )}
            <Button label="Cancel" secondary onPress={() => changeSelected(null)}/>
          </>}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  </Page>;
}
