import { memo, useMemo, useRef, useState } from 'react';
import { Animated, PanResponder, Platform, Pressable, Text, View } from 'react-native';
import { Pencil, Reply, SmilePlus, Trash2 } from 'lucide-react-native';
import type { Message } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { fonts } from '../lib/theme';
import { AudioPlayback } from './audio-playback';
import { MediaAttachment } from './media-attachment';
import { groupMessageReactions } from '../lib/message-reactions';
import { OutgoingStatus } from './outgoing-status';
const web = Platform.OS === 'web';
const webSwipeStyle: { touchAction?: 'pan-y' } = web ? { touchAction: 'pan-y' } : {};
const webNoOutline = web ? ({ outlineStyle: 'none', outlineWidth: 0 } as Record<string, unknown>) : undefined;
const time = new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit'});
export const MessageBubble = memo(function MessageBubble({ message, quoted, onSelect, onQuote, onEdit, onDelete, onQuoteSource, onOpenMedia, visible=false, active=true }: { message: Message; active?:boolean; visible?:boolean; onOpenMedia?:(message:Message)=>void; onQuoteSource?:(id:string)=>void; quoted?: Message; onSelect: (message: Message) => void; onQuote: (message: Message) => void; onEdit?: (message: Message) => void; onDelete?: (message: Message) => void }) {
  const { palette, snapshot } = useApp(); const owner = message.direction === 'outbound';
  const deleted = message.deleted === true;
  const media = deleted ? null : message.media;
  const text = deleted ? '' : media?.kind === 'video' && message.text === '[Unsupported attachment]' ? '' : message.text;
  const canEdit = owner && !deleted && !media && !!text.trim() && !!onEdit;
  const canDelete = owner && !deleted && !!onDelete;
  const reactions = deleted ? [] : groupMessageReactions(message);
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
      onSelect(message);
    },
  } : {};
  return <View {...webRowProps} style={{ alignItems: owner ? 'flex-end' : 'flex-start', paddingBottom: 6 }}>
    <View style={{ flexDirection: owner ? 'row-reverse' : 'row', alignItems: 'center', gap: 6, maxWidth: '100%' }}>
    <Animated.View {...swipe.panHandlers} style={{ ...webSwipeStyle, maxWidth: web ? '82%' : '86%', flexShrink: 1, transform: [{ translateX: translation }] }}>
    <View {...webBubbleProps} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 16,
        borderTopRightRadius: owner ? 4 : 16, borderTopLeftRadius: owner ? 16 : 4,
        backgroundColor: owner ? palette.outgoing : palette.surface }}>
    {deleted ? <Text style={{ fontFamily: fonts.regular, fontStyle: 'italic', color: owner ? palette.outgoingMuted : palette.muted, fontSize: 15, lineHeight: 22 }}>
      This message was deleted
    </Text> : <Pressable accessibilityRole="button" accessibilityLabel={'Message: '+(text || media?.kind || 'attachment')} accessibilityHint="Swipe right to quote. Hold to quote or react."
      style={webNoOutline}
      onPress={web ? () => { if (!hasWebSelection()) setTapped(value => !value); } : undefined}
      onLongPress={() => onSelect(message)}>
      {message.quotedMessageId && <Pressable accessibilityRole="button" accessibilityLabel="View original quoted message" onPress={()=>{if(message.quotedMessageId)onQuoteSource?.(message.quotedMessageId);}} style={{ padding: 9, borderLeftWidth: 3, borderColor: palette.accent, backgroundColor: palette.background, borderRadius: 8, marginBottom: 8 }}>
        <Text style={{ fontFamily: fonts.semibold, color: palette.accent, fontSize: 12 }}>{quoted?.direction === 'outbound' ? 'You' : 'Quoted message'}</Text>
        <Text numberOfLines={2} style={{ fontFamily: fonts.regular, color: palette.muted, fontSize: 13 }}>{quoted?.deleted ? 'This message was deleted' : quoted?.text || quoted?.media?.kind || 'Original source not loaded. Tap to locate it.'}</Text>
      </Pressable>}
      {message.statusReply && <Text style={{ color: palette.muted, fontFamily: fonts.regular, fontSize: 12, marginBottom: 8 }}>
        {message.statusContext ? 'Reply to your status: '+message.statusContext : 'Reply to your status · original unavailable'}
      </Text>}
      {media?.kind==='audio' ? <AudioPlayback message={message} active={active}/> : media && <MediaAttachment message={message} visible={active && visible} onOpen={onOpenMedia}/>}
      {!!text && <Text selectable style={{ fontFamily: fonts.regular, color: palette.text, fontSize: 16, lineHeight: 24 }}>{text}</Text>}
    </Pressable>}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 4, marginTop: 4 }}>
      <Text style={{ fontFamily: fonts.regular, fontSize: 12, textAlign: 'right', flexShrink: 1, color: owner ? palette.outgoingMuted : palette.muted }}>
        {owner ? message.authorship === 'assistant_written' ? 'AI · ' : message.authorship === 'owner_edited_assistant' ? 'Edited by you · ' : 'You · ' : ''}
        {!deleted && message.editedAt !== undefined ? 'Edited · ' : ''}
        {time.format(message.occurredAt)}
      </Text>
      {!deleted && owner && <OutgoingStatus receipt={message.outgoingReceipt} simulated={snapshot?.demo}/>}
      </View>
    </View>
    </Animated.View>
    {web && !deleted && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, padding: 3, borderRadius: 20,
      backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border,
      opacity: showWebActions ? 1 : 0, pointerEvents: showWebActions ? 'auto' : 'none' }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Reply to message"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); onQuote(message); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        <Reply size={16} color={palette.muted} strokeWidth={2}/>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="React to message"
        onFocus={() => setActionFocused(true)} onBlur={() => setActionFocused(false)}
        onPress={() => { setTapped(false); onSelect(message); }}
        style={state => ({ width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
          backgroundColor: (state.pressed || ('hovered' in state && Boolean(state.hovered))) ? palette.accentSoft : 'transparent' })}>
        <SmilePlus size={16} color={palette.muted} strokeWidth={2}/>
      </Pressable>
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
      {reactions.map(({emoji,actors})=><Pressable key={emoji} accessibilityRole="button" accessibilityLabel={emoji+' · '+actors.join(', ')} onPress={() => onSelect(message)} style={{borderRadius:16,backgroundColor:palette.surface,borderWidth:1,borderColor:palette.border,paddingHorizontal:8,paddingVertical:3}}>
        <Text style={{fontSize:14,color:palette.text}}>{emoji}{actors.length>1 ? ' '+actors.length : ''}</Text>
      </Pressable>)}
    </View>}
  </View>;
});
