import { memo, useMemo, useRef, useState } from 'react';
import { Animated, PanResponder, Platform, Pressable, Text, View } from 'react-native';
import { ListPlus, Pencil, Reply, Smile, SmilePlus, Trash2 } from 'lucide-react-native';
import type { Message } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { AudioPlayback } from './audio-playback';
import { MediaAttachment } from './media-attachment';
import { groupMessageReactions } from '../lib/message-reactions';
import { OutgoingStatus } from './outgoing-status';
import type { ReactionAnchor } from './desktop-reactions';
const web = Platform.OS === 'web';
const webSwipeStyle: { touchAction?: 'pan-y' } = web ? { touchAction: 'pan-y' } : {};
const webNoOutline = web ? ({ outlineStyle: 'none', outlineWidth: 0 } as Record<string, unknown>) : undefined;
const time = new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit'});
export const MessageBubble = memo(function MessageBubble({ message, quoted, onSelect, onQuote, onAddTask, onEdit, onDelete, onQuoteSource, onOpenMedia, visible=false, retainPreview=false, active=true, wide=false, colors, onReact }: { message: Message; active?:boolean; visible?:boolean; retainPreview?:boolean; onOpenMedia?:(message:Message)=>void; onQuoteSource?:(id:string)=>void; quoted?: Message; onSelect: (message: Message) => void; onQuote: (message: Message) => void; onAddTask?: (message: Message) => void; onEdit?: (message: Message) => void; onDelete?: (message: Message) => void; wide?:boolean; colors?:Palette; onReact?:(message:Message,anchor:ReactionAnchor)=>void }) {
  const { palette:theme, snapshot } = useApp(); const palette=colors ?? theme; const owner = message.direction === 'outbound';
  const deleted = message.deleted === true;
  const media = deleted ? null : message.media;
  const text = deleted ? '' : media?.kind === 'video' && message.text === '[Unsupported attachment]' ? '' : message.text;
  const canEdit = owner && !deleted && !media && !!text.trim() && !!onEdit;
  const canDelete = owner && !deleted && !!onDelete;
  const reactions = deleted ? [] : groupMessageReactions(message);
  const reactionTrigger = useRef<View>(null);
  const openReactions = () => {
    if (!wide || !onReact) return onSelect(message);
    reactionTrigger.current?.measureInWindow((x,y,width,height)=>onReact(message,{x,y,width,height}));
  };
  const sticker=media?.kind==='sticker' || media?.kind==='animated_sticker';
  const photo=media?.kind==='image';
  const inlineTime = !deleted && !media && !message.quotedMessageId && !message.statusReply && !text.includes('\n');
  const footer = <View style={{flexDirection:'row',alignItems:'center',justifyContent:'flex-end',gap:4,
    alignSelf:'flex-end',marginTop:inlineTime ? 0 : 3,
    ...(sticker ? {backgroundColor:owner ? palette.outgoing : palette.surface,borderRadius:12,paddingHorizontal:7,paddingVertical:2} : {}),
    ...(photo ? {paddingHorizontal:6,paddingBottom:3} : {})}}>
    <Text style={{fontFamily:fonts.regular,fontSize:wide ? 11 : 12,textAlign:'right',flexShrink:1,color:owner ? palette.outgoingMuted : palette.muted}}>
      {owner ? message.authorship === 'assistant_written' ? 'AI · ' : message.authorship === 'owner_edited_assistant' ? 'Edited by you · ' : '' : ''}
      {!deleted && message.editedAt !== undefined ? 'Edited · ' : ''}{time.format(message.occurredAt)}
    </Text>
    {!deleted && owner && <OutgoingStatus receipt={message.outgoingReceipt} simulated={snapshot?.demo}/>}
  </View>;
  const [hovered, setHovered] = useState(false);
  const [actionFocused, setActionFocused] = useState(false);
  const [tapped, setTapped] = useState(false);
  const showWebActions = web && !deleted && (hovered || actionFocused || tapped);
  const translation = useRef(new Animated.Value(0)).current;
  const swipe = useMemo(() => {
    const reset = () => Animated.spring(translation, { toValue: 0, useNativeDriver: !web }).start();
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (event, gesture) => {
        if (deleted) return false;
        // Mouse drags must remain text selection. Touch swipes claim only a clear horizontal intent.
        if (web && 'type' in event.nativeEvent
          && typeof event.nativeEvent.type === 'string' && event.nativeEvent.type.startsWith('mouse')) return false;
        return gesture.numberActiveTouches === 1 && gesture.dx > 18 && gesture.dx > Math.abs(gesture.dy) * 1.8;
      },
      onPanResponderMove: (_, gesture) => translation.setValue(Math.max(0, Math.min(gesture.dx, 82))),
      onPanResponderRelease: (_, gesture) => { if (!deleted && gesture.dx >= 60 && Math.abs(gesture.dy) < 45) onQuote(message); reset(); },
      onPanResponderTerminate: reset,
      onPanResponderTerminationRequest: () => true,
    });
  }, [deleted, message, onQuote, translation]);
  const hasWebSelection = () => {
    const selected = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : '';
    return !!selected && selected.trim().length > 0;
  };
  const webRowProps = web && !deleted ? {
    onPointerEnter: () => setHovered(true),
    onPointerLeave: () => { setHovered(false); setTapped(false); },
  } : {};
  const webBubbleProps = web && !deleted ? {
    onContextMenu: (event: { preventDefault?: () => void }) => {
      if (hasWebSelection()) return;
      event.preventDefault?.();
      openReactions();
    },
  } : {};
  return <View {...webRowProps} style={{alignItems:owner ? 'flex-end' : 'flex-start',paddingBottom:2}}>
    <View style={{ flexDirection: owner ? 'row-reverse' : 'row', alignItems: 'center', gap: 6, maxWidth: '100%' }}>
    <Animated.View {...swipe.panHandlers} style={{ ...webSwipeStyle, maxWidth: web ? '82%' : '86%', flexShrink: 1, transform: [{ translateX: translation }] }}>
    <View {...webBubbleProps} style={{paddingHorizontal:sticker ? 0 : photo ? 3 : 11,paddingVertical:sticker ? 0 : photo ? 3 : 7,borderRadius:wide ? 11 : 16,
        borderTopRightRadius:wide ? owner ? 3 : 11 : owner ? 4 : 16,borderTopLeftRadius:wide ? owner ? 11 : 3 : owner ? 16 : 4,
        ...(inlineTime ? {flexDirection:'row' as const,flexWrap:'wrap' as const,justifyContent:'space-between' as const,columnGap:10,rowGap:2} : {}),
        borderWidth:wide && !owner && !sticker ? 1 : 0,borderColor:palette.border,maxWidth:wide ? 540 : undefined,
        backgroundColor:sticker ? 'transparent' : owner ? palette.outgoing : palette.surface}}>
    {deleted ? <Text style={{ fontFamily: fonts.regular, fontStyle: 'italic', color: owner ? palette.outgoingMuted : palette.muted, fontSize: 15, lineHeight: 22 }}>
      This message was deleted
    </Text> : <Pressable accessibilityRole="button" accessibilityLabel={'Message: '+(text || media?.kind || 'attachment')} accessibilityHint="Swipe right to quote. Hold to quote or react."
      style={[webNoOutline,inlineTime ? {flexShrink:1,minWidth:0,maxWidth:'100%'} : undefined]}
      onPress={web ? () => { if (!hasWebSelection()) setTapped(value => !value); } : undefined}
      onLongPress={openReactions}>
      {message.quotedMessageId && <Pressable accessibilityRole="button" accessibilityLabel="View original quoted message" onPress={()=>{if(message.quotedMessageId)onQuoteSource?.(message.quotedMessageId);}} style={{padding:wide ? 7 : 9,borderLeftWidth:wide ? 2 : 3,borderColor:palette.accent,backgroundColor:palette.background,borderRadius:wide ? 5 : 8,marginBottom:wide ? 5 : 8}}>
        <Text style={{ fontFamily: fonts.semibold, color: palette.accent, fontSize: 12 }}>{quoted?.direction === 'outbound' ? 'You' : 'Quoted message'}</Text>
        <Text numberOfLines={2} style={{ fontFamily: fonts.regular, color: palette.muted, fontSize: 13 }}>{quoted?.deleted ? 'This message was deleted' : quoted?.text || quoted?.media?.kind || 'Original source not loaded. Tap to locate it.'}</Text>
      </Pressable>}
      {message.statusReply && <Text style={{ color: palette.muted, fontFamily: fonts.regular, fontSize: 12, marginBottom: 8 }}>
        {message.statusContext ? 'Reply to your status: '+message.statusContext : 'Reply to your status · original unavailable'}
      </Text>}
      {media?.kind==='audio' ? <AudioPlayback message={message} active={active}/> : media && <MediaAttachment message={message} visible={active && visible} retainPreview={active && retainPreview} onOpen={onOpenMedia}/>}
      {!!text && <Text selectable style={{fontFamily:fonts.regular,color:palette.text,fontSize:wide ? 14 : 16,lineHeight:wide ? 20 : 21,...(photo ? {paddingHorizontal:7,paddingTop:6} : {})}}>{text}</Text>}
    </Pressable>}
      {footer}
    </View>
    </Animated.View>
    {web && !deleted && <View style={{flexDirection:'row',alignItems:'center',gap:2,padding:wide ? 0 : 3,borderRadius:20,
      backgroundColor:wide ? 'transparent' : palette.surface,borderWidth:wide ? 0 : 1,borderColor:palette.border,
      opacity: showWebActions ? 1 : 0, pointerEvents: showWebActions ? 'auto' : 'none' }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Reply to message"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); onQuote(message); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        <Reply size={16} color={palette.muted} strokeWidth={2}/>
      </Pressable>
      <View ref={reactionTrigger} collapsable={false}>
      <Pressable accessibilityRole="button" accessibilityLabel="React to message"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); openReactions(); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        {wide ? <Smile size={17} color={palette.muted} strokeWidth={1.8}/> : <SmilePlus size={16} color={palette.muted} strokeWidth={2}/>}
      </Pressable>
      </View>
      {wide && onAddTask && <Pressable accessibilityRole="button" accessibilityLabel="Add task"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); onAddTask(message); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        <ListPlus size={17} color={palette.muted} strokeWidth={2}/>
      </Pressable>}
      {canEdit && <Pressable accessibilityRole="button" accessibilityLabel="Edit message"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); onEdit(message); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        <Pencil size={15} color={palette.muted} strokeWidth={2}/>
      </Pressable>}
      {canDelete && <Pressable accessibilityRole="button" accessibilityLabel="Delete message"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); onDelete(message); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        <Trash2 size={15} color={palette.danger} strokeWidth={2}/>
      </Pressable>}
    </View>}
    </View>
    {reactions.length>0 && <View style={{flexDirection:'row',flexWrap:'wrap',gap:4,marginTop:2}}>
      {reactions.map(({emoji,actors})=><Pressable key={emoji} accessibilityRole="button" accessibilityLabel={emoji+' · '+actors.join(', ')} onPress={openReactions} style={{borderRadius:16,backgroundColor:palette.surface,borderWidth:1,borderColor:palette.border,paddingHorizontal:8,paddingVertical:3}}>
        <Text style={{fontSize:14,color:palette.text}}>{emoji}{actors.length>1 ? ' '+actors.length : ''}</Text>
      </Pressable>)}
    </View>}
  </View>;
});
