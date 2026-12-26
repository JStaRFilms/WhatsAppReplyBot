import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Modal, ScrollView, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { CatchUpDigest, ClientSnapshot } from '@replybot/core/api';
import { sameScope } from '../lib/api';
import { useApp } from '../lib/app-state';
import { isForeground, useForeground } from '../lib/foreground';
import { useWideLayout } from '../lib/responsive';
import { fonts } from '../lib/theme';
import { randomUUID } from '../lib/uuid';
import { Button } from './ui';

const ranges = [[5,'Last 5 hours'],[24,'Last 24 hours'],[168,'Last 7 days'],[720,'Last 30 days']] as const;
type Hours = typeof ranges[number][0];
type Result = 'loading' | 'failed' | CatchUpDigest;

// Snapshot aiBlocked also covers pauses and quiet hours. Only identity and exclusions matter here.
function reviewIdentity(snapshot: ClientSnapshot) {
  return JSON.stringify([
    snapshot.conversations.map(c=>[c.id,c.accountId,c.contactId,c.kind,c.name,c.nameRevision,c.nameSource,c.excluded,c.mode==='never_reply']),
    snapshot.historyGroups?.map(g=>[g.id,g.sourceEpoch,g.memberIds]),
  ]);
}

function contactNames(snapshot: ClientSnapshot) {
  const chats = new Map(snapshot.conversations.map(c=>[c.id,c]));
  const names = new Map<string,string>();
  for (const group of snapshot.historyGroups ?? []) {
    const chat = chats.get(group.id);
    if (!chat || chat.kind!=='direct' || !group.memberIds.includes(group.id)) continue;
    if (group.memberIds.some(id=>{
      const member = chats.get(id);
      return !member || member.accountId!==snapshot.accountId || member.excluded || member.mode==='never_reply';
    })) continue;
    const name = chat.name.trim();
    const identifier = [chat.id,chat.contactId].some(id=>name===id || name===/^(\d+)(?::\d+)?@/.exec(id)?.[1]);
    names.set(chat.id, !name || identifier || chat.nameSource==='number' || chat.nameSource==='unknown'
      ? 'Unnamed contact' : name);
  }
  return names;
}

export function CatchUp() {
  const {client,discovery,acceptedScope,sessionKey,snapshot,snapshotFresh,palette} = useApp();
  const wide = useWideLayout(), insets = useSafeAreaInsets();
  const [open,setOpen] = useState(false);
  const [hours,setHours] = useState<Hours>(24);
  const [result,setResult] = useState<Result>();
  const request = useRef<AbortController | null>(null);
  const clear = useCallback(()=>{
    request.current?.abort();
    request.current = null;
    setResult(undefined);
  },[]);
  const close = useCallback(()=>{clear();setHours(24);setOpen(false);},[clear]);
  const foreground = useForeground(close);
  useFocusEffect(useCallback(()=>close,[close]));
  const supported = discovery?.capabilities?.catchUp && acceptedScope && snapshot && snapshot.accountId===acceptedScope.accountId
    && sameScope(acceptedScope,snapshot.profileScope) && sameScope(acceptedScope,discovery.scope);
  const active = !!supported && foreground && snapshotFresh;
  useLayoutEffect(()=>{
    close();
    return ()=>request.current?.abort();
  },[client,sessionKey,acceptedScope,active,close]);
  const identity = useMemo(()=>open && snapshot ? reviewIdentity(snapshot) : null,[open,snapshot]);
  useLayoutEffect(clear,[identity,clear]);
  if (!supported) return null;

  async function run() {
    if (!active || !isForeground() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setResult('loading');
    let next: Result;
    try {
      next = await client.catchUp({clientRequestId:randomUUID(),lookbackHours:hours},controller.signal);
    } catch { next = 'failed'; }
    if (request.current!==controller) return;
    request.current = null;
    try { client.assertActive(); } catch { close();return; }
    if (!isForeground()) { close();return; }
    setResult(next);
  }

  const digest = typeof result==='object' ? result : undefined;
  const names = digest && contactNames(snapshot);
  const items = digest?.items.filter(item=>names?.has(item.conversationId));
  const body = {color:palette.text,fontFamily:fonts.regular,fontSize:14};
  const muted = {...body,color:palette.muted,fontSize:13};
  return <View style={{alignSelf:wide?'center':'flex-start'}}>
    <Button label="Catch up" secondary compact={wide} disabled={!active} onPress={()=>setOpen(true)}/>
    {open && active && <Modal visible transparent accessibilityViewIsModal onRequestClose={close} animationType={wide?'none':'slide'}>
      <View style={{flex:1,paddingTop:insets.top,justifyContent:wide?'center':'flex-end',alignItems:'center',backgroundColor:'rgba(0,0,0,0.5)'}}>
        <View style={{width:wide?540:'100%',maxHeight:'94%',padding:16,paddingBottom:16+insets.bottom,gap:12,
          backgroundColor:palette.surface,borderTopLeftRadius:16,borderTopRightRadius:16,borderRadius:wide?16:0}}>
          <View style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between'}}>
            <Text accessibilityRole="header" style={{...body,fontSize:18,fontFamily:fonts.semibold}}>Catch up</Text>
            <Button label="Close" secondary compact={wide} onPress={close}/>
          </View>
          <ScrollView style={{flexShrink:1}} contentContainerStyle={{gap:12}}>
            <Text style={muted}>This checks only recorded messages. History may be incomplete.</Text>
            <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
              {ranges.map(([value,label])=><Button key={value} label={label} compact={wide} selected={hours===value}
                secondary={hours!==value} onPress={()=>{if (value!==hours) {clear();setHours(value);}}}/>)}
            </View>
            <Button label={result==='loading'?'Checking…':'Run catch up'} compact={wide} disabled={result==='loading'} onPress={()=>void run()}/>
            {result==='failed' && <Text accessibilityRole="alert" style={body}>Could not check messages. Try again.</Text>}
            {digest && items && <View style={{gap:10}}>
              <Text accessibilityLiveRegion="polite" style={body}>Checked {new Date(digest.start).toLocaleString()} to {new Date(digest.end).toLocaleString()} (local time)</Text>
              {(digest.partial || items.length!==digest.items.length) && <Text style={body}>Partial results. Some activity could not be shown.</Text>}
              <Text style={muted}>Excluded activity: {digest.excludedActivity}</Text>
              {!items.length && <Text style={body}>No matching chats to show.</Text>}
              {items.map(item=><View key={item.conversationId} style={{borderTopWidth:1,borderColor:palette.border,paddingTop:10,gap:4}}>
                <Text style={{...body,fontFamily:fonts.semibold}}>{names?.get(item.conversationId)}</Text>
                <Text style={muted}>No later reply found · {new Date(item.occurredAt).toLocaleString()}</Text>
              </View>)}
            </View>}
          </ScrollView>
        </View>
      </View>
    </Modal>}
  </View>;
}
