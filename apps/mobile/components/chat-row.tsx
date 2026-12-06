import { memo } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { Conversation, Draft, Message } from '@replybot/core/contracts';
import type { Palette } from '../lib/theme';
import { fonts } from '../lib/theme';
import { Avatar } from './avatar';
import { ChatBadge } from './chat-badge';
const time = new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit'});
export const ChatRow = memo(function ChatRow({ conversation: c, last, pending, palette, onOpen, localDraft, originalLocalDraft=false, unread, selected = false, wide = false, reviewDraft }: {
  conversation: Conversation; last: Message | undefined; pending: boolean; unread:number; localDraft: boolean; originalLocalDraft?:boolean; palette: Palette; onOpen: (id: string) => void; selected?: boolean; wide?:boolean; reviewDraft?:Draft;
}) {
  const badge = reviewDraft?.state==='needs_owner' ? 'Needs you' : reviewDraft?.state==='pending' ? 'Draft' : reviewDraft?.state==='stale'
    ? reviewDraft.reviewHold && last?.direction==='inbound' && last.id!==reviewDraft.triggerMessageId ? 'New messages' : 'Outdated' : null;
  return <Pressable accessibilityRole="button" accessibilityLabel={'Open '+c.name} accessibilityState={{ selected }} onPress={() => onOpen(c.id)}
    style={{ flexDirection:'row',alignItems:'center',gap:12,paddingLeft:wide ? 8 : 12,paddingRight:wide ? 8 : 16,paddingVertical:8,minHeight:wide ? 60 : 70,
      backgroundColor:selected ? palette.accentSoft : wide ? palette.surface : palette.background,
      borderRadius:wide && selected ? 8 : 0,borderBottomWidth:wide && !selected ? 1 : 0,borderColor:palette.border }}>
    <Avatar name={c.name} unread={unread} size={wide ? 40 : undefined}/><View style={{flex:1,minWidth:0,gap:wide ? 3 : 6}}>
      <Text numberOfLines={1} style={{fontFamily:fonts.semibold,fontSize:wide ? 14 : 17,color:palette.text}}>{c.name}</Text>
      <Text numberOfLines={1} style={{fontFamily:fonts.regular,fontSize:wide ? 13 : 14,color:!wide && pending ? palette.accent : palette.muted}}>
        {localDraft ? originalLocalDraft?'Draft on original identity':'Your draft' : last ? (last.text || (last.media ? last.media.kind.toUpperCase() : 'Message')) : 'Start conversation'}
      </Text>
    </View>
    <View style={{ alignItems: 'flex-end', gap: 6, maxWidth: '38%', flexShrink: 1 }}>
      <Text style={{fontFamily:fonts.regular,fontSize:wide ? 11 : 12,color:palette.muted}}>{last ? time.format(last.occurredAt) : ''}</Text>
      {wide && badge ? <Text style={{color:badge==='Needs you' ? palette.background : palette.accent,
        backgroundColor:badge==='Needs you' ? palette.text : palette.accentSoft,fontFamily:fonts.semibold,fontSize:11,borderRadius:10,paddingHorizontal:6,paddingVertical:2}}>{badge}</Text>
        : <ChatBadge conversation={c} pending={pending} compact={wide} colors={palette}/>}
    </View>
  </Pressable>;
});
