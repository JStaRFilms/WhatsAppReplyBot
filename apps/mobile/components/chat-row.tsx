import { memo, useMemo, useRef, useState, type ReactElement } from 'react';
import { PanResponder, Pressable, Text, View } from 'react-native';
import type { Conversation, Draft, Message } from '@replybot/core/contracts';
import type { Palette } from '../lib/theme';
import { fonts } from '../lib/theme';
import { useApp } from '../lib/app-state';
import { Avatar } from './avatar';
import { ChatBadge } from './chat-badge';
const time = new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit'});
export const ChatRow = memo(function ChatRow({ conversation: c, last, pending, palette, onOpen, localDraft, originalLocalDraft=false, unread, selected = false, wide = false, reviewDraft, actionsOpen=false, onActions }: {
  conversation: Conversation; last: Message | undefined; pending: boolean; unread:number; localDraft: boolean; originalLocalDraft?:boolean; palette: Palette; onOpen: (id: string) => void; selected?: boolean; wide?:boolean; reviewDraft?:Draft; actionsOpen?:boolean; onActions?:(id:string|null)=>void;
}) {
  const badge = reviewDraft?.state==='needs_owner' ? 'Needs you' : reviewDraft?.state==='pending' ? 'Draft' : reviewDraft?.state==='stale'
    ? reviewDraft.reviewHold && last?.direction==='inbound' && last.id!==reviewDraft.triggerMessageId ? 'New messages' : 'Outdated' : null;
  const swipe=onActions && c.kind==='direct' && !c.excluded && c.mode!=='never_reply' ? onActions : undefined;
  const row=<Pressable accessibilityRole="button" accessibilityLabel={'Open '+c.name} accessibilityState={{ selected }}
    accessibilityHint={swipe ? 'Swipe left or hold for AI controls' : undefined}
    onLongPress={swipe ? ()=>swipe(c.id) : undefined} onPress={() => swipe && actionsOpen ? swipe(null) : onOpen(c.id)}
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
  return swipe ? <SwipeActions conversation={c} open={actionsOpen} reveal={swipe}>{row}</SwipeActions> : row;
});

function SwipeActions({conversation:c,open,reveal,children}:{
  conversation:Conversation;open:boolean;reveal:(id:string|null)=>void;children:ReactElement;
}){
  const {status,control,palette}=useApp();
  const lock=useRef(false);
  const [busy,setBusy]=useState(false);
  const responder=useMemo(()=>PanResponder.create({
    onMoveShouldSetPanResponderCapture:(_,g)=>g.numberActiveTouches===1 && Math.abs(g.dx)>18
      && Math.abs(g.dx)>Math.abs(g.dy)*1.8 && (open || g.dx<0),
    onPanResponderRelease:(_,g)=>{
      if(g.dx<=-42)reveal(c.id);
      else if(g.dx>=42)reveal(null);
    },
  }),[c.id,open,reveal]);
  const apply=async(action:Parameters<typeof control>[1])=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);
    try{if(await control(c.id,action))reveal(null);}
    finally{lock.current=false;setBusy(false);}
  };
  const indefinite=!!c.pause?.indefinite || !!c.pause?.handover;
  const button=(action:Parameters<typeof control>[1],label:string,blocked:boolean)=>{
    const disabled=busy || status!=='online' || blocked;
    return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
      onPress={()=>void apply(action)} style={{flex:1,minHeight:48,padding:5,alignItems:'center',justifyContent:'center',
        borderRadius:10,backgroundColor:palette.surface,opacity:disabled?0.45:1}}>
      <Text style={{fontFamily:fonts.medium,fontSize:13,textAlign:'center',color:palette.text}}>{label}</Text>
    </Pressable>;
  };
  return <View {...responder.panHandlers}>
    {children}
    {open && <View style={{flexDirection:'row',gap:6,paddingHorizontal:12,paddingBottom:8}}>
      {button('resume','Resume AI',c.control!=='manual' || !!c.pause?.composing || !!c.pause?.sending)}
      {button('extend',c.control==='manual' && c.pause?.until ? 'Extend 5 min' : 'Snooze 5 min',indefinite)}
      {button('indefinite','Pause indefinitely',!!c.pause?.indefinite)}
    </View>}
  </View>;
}
