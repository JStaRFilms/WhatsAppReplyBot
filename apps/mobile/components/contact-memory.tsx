import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { useLayoutEffect, useRef, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { ContactMemories, ContactMemory, ContactMemoryInput } from '@replybot/core/api';
import type { Message } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { randomUUID } from '../lib/uuid';
import { Button } from './ui';

export type MemoryChat = { messages: Message[]; onLocate: (id:string)=>void };
type Editor = {action:'correct'|'delete'; id:string} | {action:'propose'; source:Message} | {action:'erase'|'choose'};
const failures:Record<string,string> = {
  memory_revision_conflict:'Memory changed. Reload and review it before making another change.',
  memory_source_suppressed:'This message was already used. Choose another message after reloading.',
  memory_source_changed:'The message changed. Reload and review it before saving.',
  memory_source_unavailable:'This message is no longer available.',
  memory_limit:'Delete a memory before adding another.',
  ai_access_denied:'Memory is unavailable for this chat.',
  model_consent_required:'Enable AI in account settings to use memory.',
};

export function ContactMemoryDetails({conversationId,colors,messages,onLocate}:MemoryChat & {conversationId:string;colors:Palette}) {
  const {client,mutate}=useApp();
  const path='/v1/conversations/'+encodeURIComponent(conversationId)+'/memories';
  const [data,setData]=useState<ContactMemories | null>(null);
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  const [editor,setEditor]=useState<Editor | null>(null);
  const [text,setText]=useState('');
  const [kind,setKind]=useState<'fact'|'preference'>('fact');
  const [busy,setBusy]=useState(false);
  const current=useRef<ContactMemories | null>(null);
  const read=useRef<AbortController | null>(null);
  useLayoutEffect(()=>{
    const controller=new AbortController();read.current=controller;
    setEditor(null);setText('');setError('');setBusy(false);setData(null);
    void client.request(path,ContactMemories,undefined,controller.signal).then(result=>{
      if(!controller.signal.aborted){current.current=result;setData(result);}
    },()=>{if(!controller.signal.aborted)setError('Could not load memory. Check your connection and whether the service supports memory.');});
    return ()=>{controller.abort();current.current=null;};
  },[client,path,reload]);

  const copy={fontFamily:fonts.regular,color:colors.text,fontSize:15,lineHeight:21};
  const note={...copy,fontSize:13,color:colors.muted};
  const row={flexDirection:'row',flexWrap:'wrap',gap:6} as const;
  if(error)return <><Text accessibilityRole="alert" style={{...copy,color:colors.danger}}>{error}</Text>
    <Button label="Reload memory" colors={colors} onPress={()=>setReload(n=>n+1)}/></>;
  if(!data)return <Text style={note}>Loading memory…</Text>;

  const eligible=(m:Message)=>!m.deleted && !m.media && !m.statusReply && !m.reaction && m.source!=='unknown'
    && m.contentState!=='partial' && m.text.trim() && m.text!=='[Source unavailable]'
    && m.authorship===(m.direction==='inbound'?'contact_written':'owner_written')
    && !data.memories.some(item=>item.sourceIds.includes(m.id));
  const source=editor?.action==='propose' ? editor.source : null;
  const available=!source || messages.some(m=>m.id===source.id && m.text===source.text && m.editedAt===source.editedAt && eligible(m));
  const valid=ContactMemory.shape.text.safeParse(text.trim()).success;
  const change=async(action:ContactMemoryInput['action'],id?:string)=>{
    if(current.current!==data || !available)return;
    const controller=read.current;
    current.current=null;setBusy(true);
    try{
      const request=ContactMemoryInput.parse({requestId:randomUUID(),expectedRevision:data.revision,action,
        ...(action==='consent'?{consent:!data.consent}:action==='propose' && source?{
          kind,text:text.trim(),sourceIds:[source.id],sourceVersions:[await digestStringAsync(
            CryptoDigestAlgorithm.SHA256,JSON.stringify([source.id,source.text,source.editedAt]))],
        }:action==='correct'?{id,text:text.trim()}:{id})});
      if(read.current!==controller || controller?.signal.aborted)return;
      const result=await mutate(path,ContactMemories,request);
      if(read.current!==controller || controller?.signal.aborted)return;
      current.current=result;setData(result);setEditor(null);setText('');setBusy(false);
    }catch(e){
      if(read.current!==controller || controller?.signal.aborted)return;
      const code=e && typeof e==='object' && 'code' in e && typeof e.code==='string' ? e.code : '';
      setError(failures[code] ?? 'Could not verify the change. Reload memory to check what was saved.');
    }
  };
  const cancel=<Button label="Cancel" colors={colors} disabled={busy} secondary onPress={()=>{setEditor(null);setText('');}}/>;
  if(!data.consent)return <><Text style={copy}>Save facts and preferences you choose for this contact. Otherme never adds them automatically or uses them for replies.</Text>
    <Button label="Enable memory" colors={colors} disabled={busy} onPress={()=>void change('consent')}/></>;
  if(editor?.action==='erase')return <><Text style={copy}>Turn off memory and permanently erase all proposals and confirmed memories for this contact? Chat messages stay in place.</Text>
    <Button label="Erase all and turn off" colors={colors} disabled={busy} onPress={()=>void change('consent')}/>{cancel}</>;
  if(editor?.action==='choose'){
    const choices=messages.filter(eligible).reverse();
    return <>{cancel}<Text style={note}>{choices.length?'Choose a loaded message. Each message can be used only once, even if you delete the memory.':'No eligible text messages loaded. Open more chat history and try again.'}</Text>
      {choices.map(m=><Pressable key={m.id} accessibilityRole="button" style={{paddingVertical:8,borderTopWidth:1,borderColor:colors.border}}
        onPress={()=>{setEditor({action:'propose',source:m});setKind('fact');setText(m.text);}}>
        <Text style={note}>{m.direction==='outbound'?'You':'Contact'} · {new Date(m.occurredAt).toLocaleString()}</Text>
        <Text style={copy} numberOfLines={3}>{m.text}</Text></Pressable>)}</>;
  }
  if(editor?.action==='correct' || editor?.action==='propose')return <>
    {source && <><Text style={note}>{available?'Source message':'Source changed or unavailable. Choose another message.'}</Text>
      {available && <Text style={copy} numberOfLines={5} selectable>{source.text}</Text>}
      <View style={row}>{(['fact','preference'] as const).map(value=><Button key={value} label={value==='fact'?'Fact':'Preference'} colors={colors} secondary={kind!==value} disabled={busy} onPress={()=>setKind(value)}/>)}</View></>}
    {available && <><TextInput accessibilityLabel="Memory text" value={text} multiline editable={!busy} onChangeText={setText}
      style={{...copy,borderWidth:1,borderColor:colors.border,borderRadius:10,padding:10,maxHeight:160}}/>
      {!valid && <Text style={note}>Enter plain text up to 500 characters and 1,500 bytes.</Text>}
      <Button label={source?'Propose memory':'Save correction'} colors={colors} disabled={busy || !valid}
        onPress={()=>void change(editor.action,editor.action==='correct'?editor.id:undefined)}/></>}{cancel}</>;
  return <>
    {!editor && <><View style={row}><Button compact label="Add from chat" colors={colors} disabled={busy || data.memories.length>=100} onPress={()=>setEditor({action:'choose'})}/>
      <Button compact label="Turn off memory" secondary colors={colors} disabled={busy} onPress={()=>setEditor({action:'erase'})}/></View>
      <Text style={note}>{data.memories.length}/100 saved. Otherme does not use these memories for replies.</Text></>}
    {data.memories.slice().reverse().map(item=>{
      if(editor && (editor.action!=='delete' || editor.id!==item.id))return null;
      const button=(label:string,onPress:()=>void)=><Button label={label} colors={colors} compact secondary disabled={busy} onPress={onPress}/>;
      return <View key={item.id} style={{gap:8,borderTopWidth:1,borderColor:colors.border,paddingTop:10}}>
        <Text style={note}>{item.status==='confirmed'?'Confirmed':'Proposed'} · {item.kind} · {new Date(item.updatedAt).toLocaleString()}</Text>
        <Text selectable style={copy}>{item.text}</Text>
        {editor ? <>{button('Delete permanently',()=>void change('delete',item.id))}{cancel}</> : <View style={row}>
          {item.sourceIds.map((id,i)=><Button key={id} compact label={item.sourceIds.length===1?'View source':'Source '+(i+1)} secondary colors={colors} disabled={busy} onPress={()=>onLocate(id)}/>)}
          {button('Correct',()=>{setEditor({action:'correct',id:item.id});setText(item.text);})}
          {item.status==='proposed' && <>{button('Confirm',()=>void change('confirm',item.id))}{button('Reject',()=>void change('reject',item.id))}</>}
          {button('Delete',()=>setEditor({action:'delete',id:item.id}))}
        </View>}
      </View>;
    })}
  </>;
}
