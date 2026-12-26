import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { Proposal, Conversation, type Mode } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { Button, ErrorNotice, SecondaryHeader } from './ui';
import { ConversationContinuityDetails } from './conversation-continuity';
import { ContactInsightsDetails } from './contact-insights';
import { DelegationActivityDetails } from './delegation-activity';
import { AiUsage } from './ai-usage';
import { ContactMemoryDetails, type MemoryChat } from './contact-memory';
import { WritingGuidanceDetails } from './writing-guidance';
import { DateTimeField } from './date-time-field';
const labels={never_reply:'AI off',draft_only:'Drafts only',auto_reply:'Auto reply'};
export function PermissionSheet({conversation,visible,onClose,desktop=false,colors,memory,guidanceAvailable=false,continuityAvailable=false}: {
  conversation:Conversation;visible:boolean;onClose:()=>void;desktop?:boolean;colors?:Palette;memory?:MemoryChat;guidanceAvailable?:boolean;continuityAvailable?:boolean;
}) {
  const {palette:theme,perform,status,sessionKey}=useApp();
  const palette=colors ?? theme;
  const [proposal,setProposal]=useState<Proposal | null>(null);
  const [mode,setMode]=useState<Mode>(conversation.mode ?? 'draft_only');
  const [limit,setLimit]=useState('20');const [unlimited,setUnlimited]=useState(false);
  const [minutes,setMinutes]=useState<number | null>(null);const [dated,setDated]=useState(false);
  const [end,setEnd]=useState(()=>new Date(Date.now()+86400000));const [riskAccepted,setRiskAccepted]=useState(false);
  const [busy,setBusy]=useState(false);const lock=useRef(false);
  const [detail,setDetail]=useState<'continuity'|'memory'|'guidance'|'insights'|'delegation' | null>(null);
  const heading=useRef<Text>(null);
  const opener=useRef<View>(null);
  const showInsights=visible && detail==='insights';
  const guidanceOpener=useRef<View>(null);
  const showGuidance=visible && detail==='guidance';
  const delegationOpener=useRef<View>(null);
  const showDelegation=visible && detail==='delegation';
  const activeOpener=showInsights ? opener : showGuidance ? guidanceOpener : showDelegation ? delegationOpener : null;
  const restoreFocus=useRef<typeof opener | null>(null);
  useEffect(()=>{
    const target=activeOpener ? heading.current : visible ? restoreFocus.current?.current : null;
    restoreFocus.current=activeOpener;
    if(!target)return;
    const frame=requestAnimationFrame(()=>{
      if(process.env.EXPO_OS==='web')target.focus();
      else AccessibilityInfo.sendAccessibilityEvent(target,'focus');
    });
    return()=>cancelAnimationFrame(frame);
  },[activeOpener,visible]);
  useEffect(()=>{if(visible){setMode(conversation.mode ?? 'draft_only');setProposal(null);setRiskAccepted(false);}setDetail(null);},[visible,conversation.id,conversation.contactId]);
  useEffect(()=>{setRiskAccepted(false);},[limit,unlimited,minutes,dated,end]);
  const units=unlimited ? null : Number(limit);
  const expiresAt=dated ? end.getTime() : minutes===null ? null : Date.now()+minutes*60000;
  const validLimit=units===null || /^\d+$/.test(limit) && Number.isSafeInteger(units) && units>0;
  const validEnd=expiresAt===null || Number.isFinite(expiresAt) && expiresAt>Date.now();
  const risky=mode==='auto_reply' && (units===null || units>20 || expiresAt===null || expiresAt>Date.now()+86400000);
  const apply=async()=>{
    if(lock.current)return;lock.current=true;setBusy(true);
    try{
      if(proposal){
        const result=await perform('/v1/owner-actions/'+encodeURIComponent(proposal.id)+'/confirm',Conversation,{payloadHash:proposal.payloadHash});
        if(result){setProposal(null);onClose();}
      }else{
        const result=await perform('/v1/conversations/'+encodeURIComponent(conversation.id)+'/owner-actions',Proposal,
          {kind:'configure',mode,...(mode==='auto_reply' ? {maxUnits:units,expiresAt,acknowledgeRisk:riskAccepted} : {})});
        if(result)setProposal(result);
      }
    }finally{lock.current=false;setBusy(false);}
  };
  const close=()=>{if(!busy){setProposal(null);setDetail(null);onClose();}};
  const showContinuity=visible && continuityAvailable && detail==='continuity';
  const back=detail ? ()=>setDetail(null) : close;
  return <Modal visible={visible} transparent animationType={desktop ? 'none' : 'slide'} onRequestClose={back}>
    <View style={{flex:1,justifyContent:desktop ? 'center' : 'flex-end',paddingHorizontal:desktop ? 20 : 0,backgroundColor:'#00000088'}}>
      <Pressable style={desktop ? {position:'absolute',top:0,right:0,bottom:0,left:0} : {flex:1}} accessibilityLabel="Close permissions" onPress={close}/>
      <ScrollView key={activeOpener ? detail : 'rules'} nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={{padding:22,gap:16,paddingBottom:desktop ? 22 : 36}}
        style={{flexGrow:desktop ? 0 : 1,maxHeight:'85%',width:'100%',maxWidth:desktop ? 540 : 680,alignSelf:'center',backgroundColor:desktop ? palette.surface : palette.background,
          borderRadius:desktop ? 14 : 0,borderTopLeftRadius:desktop ? 14 : 22,borderTopRightRadius:desktop ? 14 : 22,borderWidth:desktop ? 1 : 0,borderColor:palette.border}}>
        {showInsights ? <>
          <SecondaryHeader title="Contact insights" titleRef={heading} colors={palette} onBack={back}/>
          <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>{conversation.name}</Text>
          <ContactInsightsDetails focusHeading={()=>heading.current?.focus()} key={sessionKey} conversation={conversation} colors={palette} desktop={desktop}/>
        </> : showDelegation ? <>
          <SecondaryHeader title="Delegation activity" titleRef={heading} colors={palette} onBack={back}/>
          <DelegationActivityDetails conversation={conversation} colors={palette}/>
        </> : showGuidance ? <>
          <SecondaryHeader title="Writing guidance" titleRef={heading} colors={palette} onBack={back}/>
          <Text style={{fontFamily:fonts.medium,fontSize:15,color:palette.text}}>{conversation.name}</Text>
          {guidanceAvailable ? <WritingGuidanceDetails key={JSON.stringify([sessionKey,conversation.id,conversation.contactId])} conversationId={conversation.id} contactId={conversation.contactId} colors={palette}/>
            : <Text style={{color:palette.muted}}>Writing guidance is unavailable. Check your connection and AI permissions.</Text>}
        </> : visible && detail==='memory' ? <>
          <SecondaryHeader title="Contact memory" colors={palette} onBack={back}/>
          <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>{conversation.name}</Text>
          {memory ? <ContactMemoryDetails key={conversation.contactId} conversationId={conversation.id} colors={palette} {...memory}/>
            : <Text style={{color:palette.muted}}>Memory is unavailable. Check your connection and contact permissions.</Text>}
        </> : showContinuity ? <>
          <SecondaryHeader title="Conversation continuity" colors={palette} onBack={back}/>
          <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>{conversation.name}</Text>
          <ConversationContinuityDetails conversationId={conversation.id} colors={palette}/>
        </> : <>
        {desktop ? <Text accessibilityRole="header" style={{fontFamily:fonts.semibold,fontSize:20,color:palette.text}}>Reply rules</Text>
          : <SecondaryHeader title={conversation.name} colors={palette} disabled={busy} onBack={proposal ? ()=>setProposal(null) : close}/>}
        {!proposal && <View style={{gap:4}}>
          <Text selectable style={{fontFamily:fonts.medium,fontSize:15,color:palette.text}}>
            {desktop ? conversation.name : conversation.kind==='group' ? 'WhatsApp group' : 'WhatsApp contact'}
            {conversation.kind==='direct' && /^\d+@s\.whatsapp\.net$/.test(conversation.id) ? ' · +'+conversation.id.split('@')[0] : ''}
          </Text>
          <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>
            {conversation.excluded || conversation.kind!=='direct' ? 'AI off' : labels[conversation.mode ?? 'draft_only']}
            {conversation.control==='manual' ? ' · Paused' : ''}
          </Text>
        </View>}
        {!proposal && <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
          <Button label="Insights" buttonRef={opener} compact secondary style={{minHeight:44}} colors={palette} disabled={busy} onPress={()=>setDetail('insights')}/>
          {conversation.kind==='direct' && <Button label="Delegation activity" buttonRef={delegationOpener} compact secondary style={{minHeight:44}} colors={palette} disabled={busy} onPress={()=>setDetail('delegation')}/>}
          {guidanceAvailable && <Button label="Writing guidance" buttonRef={guidanceOpener} compact secondary style={{minHeight:44}} colors={palette} disabled={busy} onPress={()=>setDetail('guidance')}/>}
          {memory && <Button label="Contact memory" compact secondary colors={palette} disabled={busy} onPress={()=>setDetail('memory')}/>}
          {continuityAvailable && <Button label="Conversation continuity" compact secondary colors={palette} disabled={busy} onPress={()=>setDetail('continuity')}/>}
        </View>}
        <ErrorNotice/>
        {proposal ? <>
          <Text style={{fontFamily:fonts.regular,fontSize:16,lineHeight:24,color:palette.text}}>
            {labels[proposal.mode ?? mode]}{proposal.mode==='auto_reply' ? '\n'+(proposal.maxUnits===null ? 'Unlimited actions' : proposal.maxUnits+' actions')+' · '+(proposal.expiresAt===null ? 'No expiry' : 'Until '+new Date(proposal.expiresAt).toLocaleString()) : ''}{conversation.control==='manual' && proposal.mode!=='never_reply' ? '\nResume AI' : ''}?
          </Text>
          {proposal.riskAccepted && <Text style={{color:palette.manual,fontFamily:fonts.regular,fontSize:13,lineHeight:19}}>AI can send incorrect messages and incur ongoing API charges. You can pause at any time.</Text>}
          <Button label={busy ? 'Applying…' : 'Confirm'} disabled={busy || status!=='online'} onPress={()=>{void apply();}}/>
          {desktop && <Button label="Back" secondary disabled={busy} onPress={()=>setProposal(null)}/>}
        </> : <>
          {(['never_reply','draft_only','auto_reply'] as const).map(value=><Pressable key={value} accessibilityRole="radio" accessibilityState={{checked:mode===value}} accessibilityLabel={labels[value]} onPress={()=>setMode(value)} disabled={busy} style={{flexDirection:'row',alignItems:'center',gap:12,paddingVertical:10,minHeight:48}}>
            <View style={{width:18,height:18,borderRadius:9,borderWidth:mode===value ? 5 : 1,borderColor:mode===value ? palette.accent : palette.muted}}/>
            <View style={{flex:1,gap:4}}><Text style={{fontFamily:fonts.medium,fontSize:16,color:palette.text}}>{labels[value]}</Text>
              {desktop && <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>{value==='never_reply' ? 'Otherme never drafts or replies here.'
                : value==='draft_only' ? 'Review replies before sending. Returning to Draft only does not reset today’s limit.' : 'Allow Otherme to send within the limits you set.'}</Text>}
            </View>
          </Pressable>)}
          {mode==='auto_reply' && <>
            <Text style={{fontFamily:fonts.medium,color:palette.text,fontSize:14}}>Reply limit</Text>
            <View style={{flexDirection:'row',gap:8,flexWrap:'wrap'}}>{[5,20].map(n=><Button key={n} label={String(n)} secondary={unlimited || limit!==String(n)} disabled={busy} onPress={()=>{setUnlimited(false);setLimit(String(n));}}/>)}
              <Button label="Unlimited" secondary={!unlimited} disabled={busy} onPress={()=>setUnlimited(true)}/></View>
            <TextInput accessibilityLabel="Custom reply limit" value={unlimited ? '' : limit} placeholder={unlimited ? 'Unlimited' : 'Custom number'} placeholderTextColor={palette.muted} keyboardType="number-pad" maxLength={15} editable={!busy}
              onChangeText={value=>{setUnlimited(false);setLimit(value);}} style={{backgroundColor:palette.surface,color:palette.text,fontFamily:fonts.regular,padding:12,borderRadius:10,borderWidth:1,borderColor:palette.border}}/>
            <Text style={{fontFamily:fonts.medium,color:palette.text,fontSize:14}}>Duration</Text>
            <View style={{flexDirection:'row',gap:8,flexWrap:'wrap'}}>{[30,60,1440,2880].map(n=><Button key={n} label={n<60 ? n+' min' : n/60+' hr'} secondary={dated || minutes!==n} disabled={busy} onPress={()=>{setDated(false);setMinutes(n);}}/>)}
              <Button label="Indefinitely" secondary={dated || minutes!==null} disabled={busy} onPress={()=>{setDated(false);setMinutes(null);}}/>
              <Button label="Choose date" secondary={!dated} disabled={busy} onPress={()=>setDated(true)}/></View>
            {dated && <DateTimeField value={end} onChange={setEnd}/>}
            {(!validLimit || !validEnd) && <Text style={{fontFamily:fonts.regular,color:palette.danger,fontSize:13}}>Choose a positive whole number and a future end time.</Text>}
            <Text style={{fontFamily:fonts.regular,color:palette.muted,fontSize:12}}>Reactions count toward the limit.</Text>
            {risky && <Pressable accessibilityRole="checkbox" accessibilityState={{checked:riskAccepted}} accessibilityLabel="Accept extended automation risk" onPress={()=>setRiskAccepted(v=>!v)} disabled={busy} style={{flexDirection:'row',alignItems:'center',gap:10,minHeight:48}}>
              <Text style={{color:palette.manual,fontSize:22}}>{riskAccepted ? '☑' : '☐'}</Text>
              <Text style={{flex:1,color:palette.manual,fontFamily:fonts.regular,fontSize:13,lineHeight:19}}>AI can send incorrect messages and incur ongoing API charges. I accept this longer or unlimited run.</Text>
            </Pressable>}
          </>}
          <Button label={busy ? 'Saving…' : 'Save'} disabled={busy || status!=='online' || mode==='auto_reply' && (!validLimit || !validEnd || risky && !riskAccepted)} onPress={()=>{void apply();}}/>
          {desktop && <Button label="Close" secondary disabled={busy} onPress={close}/>}
          {visible && <AiUsage key={JSON.stringify([sessionKey,conversation.id])} conversationId={conversation.id} colors={palette}/>}
        </>}
        </>}
      </ScrollView>
    </View>
  </Modal>;
}
