import { useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { ContactInsights } from '@replybot/core/api';
import type { Conversation } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { Button } from './ui';

const periods={today:'Today',month:'This month',recorded:'Recorded'};
type Period=keyof typeof periods;
const authors={contact_written:'Contact',owner_written:'You',assistant_written:'AI',owner_edited_assistant:'AI drafts you edited',unknown:'Unknown'};
const directions={inbound:'Incoming',outbound:'Outgoing'};
const timestamp=new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',timeZone:'UTC'});

export function ContactInsightsDetails({conversation,colors,desktop,focusHeading}: {conversation:Conversation;colors:Palette;desktop:boolean;focusHeading:()=>void}) {
  const {client,status,acceptedScope,sessionKey}=useApp();
  const [period,setPeriod]=useState<Period>('recorded');
  const [attempt,setAttempt]=useState(0);
  const online=status==='online';
  const scoped=!!acceptedScope && acceptedScope.accountId===conversation.accountId;
  // Match results during render so a profile change never paints the previous chat's counts.
  const request=useMemo(()=>online && scoped ? {client,path:'/v1/conversations/'+encodeURIComponent(conversation.id)+'/insights'} : null,
    [online,scoped,client,conversation.id,sessionKey,attempt]);
  const [result,setResult]=useState<{request:typeof request;data:ContactInsights | null}>();
  useEffect(()=>{
    if(!request)return;
    const controller=new AbortController();
    const finish=(data:ContactInsights | null)=>{if(!controller.signal.aborted)setResult({request,data});};
    void request.client.request(request.path,ContactInsights,undefined,controller.signal).then(finish,()=>finish(null));
    return()=>controller.abort();
  },[request]);
  const refresh=()=>{
    if(process.env.EXPO_OS==='web')focusHeading();
    setAttempt(value=>value+1);
  };
  const copy={fontFamily:fonts.regular,fontSize:14,color:colors.muted};
  const body={...copy,color:colors.text};
  const heading={...body,fontFamily:fonts.semibold,fontSize:16};
  if(!online)return <Text style={copy}>Connect to Otherme to see contact insights.</Text>;
  if(request && result?.request!==request)return <Text accessibilityLiveRegion="polite" style={copy}>Loading insights…</Text>;
  if(!request || !result?.data)return <>
    <Text accessibilityLiveRegion="polite" style={copy}>Could not load insights.</Text>
    <Button label="Retry" secondary colors={colors} onPress={refresh}/>
  </>;

  const data=result.data;
  const counts=data[period];
  const partial=data.coverage==='partial';
  const start=new Date(data.asOf);
  start.setUTCHours(0,0,0,0);
  if(period==='month')start.setUTCDate(1);
  const recent=data.recent.filter(row=>row.occurredAt<=data.asOf && (period==='recorded' || row.occurredAt>=start.getTime())).slice(0,5);
  const countRow=(label:string,count:number)=><View key={label} accessible role={process.env.EXPO_OS==='web'?'group':undefined} accessibilityLabel={`${label}: ${partial ? 'at least ' : ''}${count}`}
    style={{flexDirection:'row',gap:12,alignItems:'baseline'}}>
    <Text style={{...body,flex:1}}>{label}</Text><Text style={{...body,fontFamily:fonts.medium}}>{count}</Text>
  </View>;
  return <>
    <Text accessibilityRole="header" style={heading}>Messages</Text>
    <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
      {(['today','month','recorded'] as const).map(value=><Button key={value} label={periods[value]} selected={period===value}
        compact secondary={period!==value} colors={colors} style={{minHeight:44}} onPress={()=>setPeriod(value)}/>)}
    </View>
    <Text style={copy}>Periods use UTC.</Text>
    {counts.total===0 ? <Text style={body}>{partial ? 'Partial coverage. There is not enough history to count messages for this period.' : 'No messages recorded for this period.'}</Text> : <>
      {partial && <Text style={body}>Partial coverage. All counts are minimums. Recent activity may be incomplete.</Text>}
      <View style={{gap:10}}>
        {countRow(period==='recorded' ? 'Recorded messages' : period==='today' ? 'Messages today' : 'Messages this month',counts.total)}
        {countRow('Incoming',counts.byDirection.inbound)}
        {countRow('Outgoing',counts.byDirection.outbound)}
      </View>
    </>}
    <Text style={copy}>Otherme may not have received every message, including older history.</Text>
    {counts.total>0 && <>
      <Text accessibilityRole="header" style={heading}>Who wrote them</Text>
      <View style={{gap:10}}>{(['contact_written','owner_written','assistant_written','owner_edited_assistant','unknown'] as const)
        .map(key=>countRow(authors[key],counts.byAuthorship[key]))}</View>
      {recent.length>0 && <Text accessibilityRole="header" style={heading}>Recent activity</Text>}
      {recent.map((row,index)=><View key={index} accessible style={{flexDirection:desktop ? 'row' : 'column',flexWrap:'wrap',gap:5,justifyContent:'space-between'}}>
        <Text style={body}>{directions[row.direction]} · {row.authorship==='owner_edited_assistant' ? 'AI draft you edited' : authors[row.authorship]}</Text>
        <Text style={copy}>{timestamp.format(row.occurredAt)} UTC</Text>
      </View>)}
    </>}
    <Button label="Refresh insights" secondary colors={colors} onPress={refresh}/>
  </>;
}
