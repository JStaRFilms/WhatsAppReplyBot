import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { ChevronDown, ChevronUp } from 'lucide-react-native';
import { ContinuityResetInput, ConversationContinuity } from '@replybot/core/api';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { randomUUID } from '../lib/uuid';
import { Button } from './ui';

export function ConversationContinuityDetails({conversationId,colors}: {conversationId:string;colors:Palette}) {
  const {client,mutate,status}=useApp();
  const path='/v1/conversations/'+encodeURIComponent(conversationId)+'/continuity';
  const read=useRef<AbortController | null>(null);
  const resetting=useRef(false);
  const [data,setData]=useState<ConversationContinuity | null>(null);
  const [attempt,setAttempt]=useState(0);
  const [expanded,setExpanded]=useState(false);
  const [confirming,setConfirming]=useState(false);
  const [busy,setBusy]=useState(false);
  const [feedback,setFeedback]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    read.current=controller;
    void client.request(path,ConversationContinuity,undefined,controller.signal).then(result=>{
      if(!controller.signal.aborted)setData(result);
    },()=>{
      if(!controller.signal.aborted)setFeedback('Could not load conversation continuity.');
    });
    return()=>controller.abort();
  },[client,path,attempt]);

  const reset=async()=>{
    if(!confirming || !data?.summary || status!=='online' || resetting.current)return;
    const controller=read.current;
    if(!controller || controller.signal.aborted)return;
    resetting.current=true;setBusy(true);
    try {
      const result=await mutate(path+'/reset',ConversationContinuity,ContinuityResetInput.parse({requestId:randomUUID()}));
      if(controller.signal.aborted)return;
      setData(result);setExpanded(false);setConfirming(false);setFeedback('Summary reset.');
    } catch {
      if(controller.signal.aborted)return;
      setData(null);setExpanded(false);setConfirming(false);
      setFeedback('Could not confirm the reset. Reload to check the current summary.');
    } finally {
      resetting.current=false;
      if(!controller.signal.aborted)setBusy(false);
    }
  };
  const copy={fontFamily:fonts.regular,fontSize:14,lineHeight:21,color:colors.muted};
  const body={...copy,color:colors.text};
  const summary=data?.summary;
  const Chevron=expanded ? ChevronUp : ChevronDown;
  const disclosure=expanded ? 'Hide full summary' : 'Show full summary';
  return <>
    {!data && <>
      <Text accessibilityLiveRegion="polite" style={copy}>{feedback || 'Loading conversation continuity…'}</Text>
      {!!feedback && <Button label="Reload continuity" secondary colors={colors} style={{alignSelf:'flex-start'}}
        disabled={status!=='online'} onPress={()=>{setFeedback('');setAttempt(value=>value+1);}}/>}
    </>}
    {data && <>
      <View style={{gap:4}}>
        <Text style={copy}>{data.session.state==='active' ? 'Session active' : 'Session idle'} · {data.session.messageCount} messages in this session</Text>
        <Text style={copy}>A session goes idle after 60 minutes. A new session starts with up to 50 recent eligible messages.</Text>
      </View>
      {summary ? <View style={{gap:8}}>
        <Text accessibilityRole="header" style={{...body,fontFamily:fonts.semibold}}>Chat summary</Text>
        <Text style={copy}>One summary carries over between sessions. As the chat grows, Otherme rewrites it using the previous summary and newer messages. Some details may drop out.</Text>
        {!expanded && <Text numberOfLines={3} style={body}>{summary.text}</Text>}
        <Pressable accessibilityRole="button" accessibilityLabel={disclosure} accessibilityState={{expanded}}
          onPress={()=>setExpanded(value=>!value)} style={{flexDirection:'row',alignItems:'center',justifyContent:'space-between',minHeight:48,gap:12,borderTopWidth:1,borderBottomWidth:1,borderColor:colors.border}}>
          <Text style={{...body,fontFamily:fonts.semibold}}>{disclosure}</Text>
          <Chevron size={18} color={colors.muted}/>
        </Pressable>
        {expanded && <>
          <ScrollView nestedScrollEnabled style={{maxHeight:192}}><Text selectable style={body}>{summary.text}</Text></ScrollView>
          <Text style={copy}>Covers {summary.coveredCount} eligible messages from this chat. Updated {new Date(summary.updatedAt).toLocaleString()}.</Text>
        </>}
        {confirming ? <View style={{gap:8,padding:12,borderWidth:1,borderColor:colors.border,borderRadius:12}}>
          <Text style={body}>Reset this summary? WhatsApp messages and reply rules stay untouched. Pending AI drafts become outdated.</Text>
          <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
            <Button label={busy?'Resetting…':'Reset summary'} colors={colors} disabled={busy || status!=='online'} onPress={()=>{void reset();}}/>
            <Button label="Cancel" secondary colors={colors} disabled={busy} onPress={()=>setConfirming(false)}/>
          </View>
        </View> : <Button label="Reset summary" secondary colors={colors} style={{alignSelf:'flex-start'}}
          disabled={status!=='online'} onPress={()=>{setFeedback('');setConfirming(true);}}/>}
      </View> : <Text style={copy}>There’s no summary yet. Otherme can summarize earlier messages as this chat grows.</Text>}
      {!!feedback && <Text accessibilityLiveRegion="polite" style={copy}>{feedback}</Text>}
    </>}
    <Text style={copy}>Otherme does not keep long-term memories about this contact.</Text>
  </>;
}
