import { useLayoutEffect, useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { WritingGuidance, WritingGuidanceInput } from '@replybot/core/api';
import { ApiError } from '../lib/api';
import { useApp } from '../lib/app-state';
import { fonts, type Palette } from '../lib/theme';
import { randomUUID } from '../lib/uuid';
import { Button } from './ui';

// A timed-out POST can commit after the next GET. Keep only the revision fence across mounts.
const writes = new Map<string,Promise<number | undefined>>();

export function WritingGuidanceDetails({conversationId,contactId,colors}:{conversationId:string;contactId:string;colors:Palette}) {
  const {client,mutate}=useApp();
  const path='/v1/conversations/'+encodeURIComponent(conversationId)+'/writing-guidance?contactId='+encodeURIComponent(contactId);
  const scope=client.scope;
  const endpoint=new URL(client.baseUrl.replace(/\/$/,'')+path).href;
  const key=JSON.stringify([endpoint,scope?.profileId,scope?.accountId,scope?.revision]);
  const [saved,setSaved]=useState<WritingGuidance | null>(null);
  const [text,setText]=useState('');
  const [busy,setBusy]=useState(false);
  const [confirmClear,setConfirmClear]=useState(false);
  const [uncertain,setUncertain]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [reload,setReload]=useState(0);
  const current=useRef<WritingGuidance | null>(null);
  const read=useRef<AbortController | null>(null);

  useLayoutEffect(()=>{
    const controller=new AbortController();read.current=controller;
    setSaved(null);setBusy(false);setConfirmClear(false);setText('');setError('');setNotice('');setUncertain(false);
    const load=async()=>{
      const pending=writes.get(key);
      const fence=pending && await pending;
      if(controller.signal.aborted)return;
      try {
        const result=await client.request(path,WritingGuidance,undefined,controller.signal);
        if(controller.signal.aborted)return;
        if(fence!==undefined && result.revision<=fence)setUncertain(true);
        else if(pending && writes.get(key)===pending)writes.delete(key);
        current.current=result;setSaved(result);setText(result.text);
      } catch {
        if(!controller.signal.aborted)setError('Could not load writing guidance. Check your connection and AI permissions.');
      }
    };
    void load();
    return ()=>{controller.abort();current.current=null;};
  },[client,path,key,reload]);

  const copy={fontFamily:fonts.regular,color:colors.text,fontSize:15,lineHeight:21};
  const note={...copy,fontSize:13,color:colors.muted};
  const check=<Button label="Reload saved guidance" secondary colors={colors} disabled={busy} onPress={()=>setReload(n=>n+1)}/>;
  if(error)return <>
    <Text accessibilityRole="alert" style={{...copy,color:colors.danger}}>{error}</Text>
    {saved && text!==saved.text && <><Text style={note}>Copy your edits before reloading. Reloading replaces them.</Text><Text selectable style={copy}>{text}</Text></>}
    {check}
  </>;
  if(!saved)return <Text style={note}>Loading writing guidance…</Text>;

  const change=async(action:'save'|'enable'|'disable'|'clear')=>{
    if(current.current!==saved)return;
    const controller=read.current;
    current.current=null;setBusy(true);setNotice('');
    try {
      const input=WritingGuidanceInput.parse({requestId:randomUUID(),expectedRevision:saved.revision,
        text:action==='clear' ? '' : action==='save' ? text : saved.text,
        replyEnabled:action==='save' ? saved.replyEnabled : action==='enable'});
      const write=mutate(path,WritingGuidance,input);
      const revision=saved.revision;
      const settled=write.then(()=>undefined,e=>uncertain || !(e instanceof ApiError) ? revision : undefined);
      writes.set(key,settled);
      void settled.then(fence=>{if(fence===undefined && writes.get(key)===settled)writes.delete(key);});
      const result=await write;
      if(controller?.signal.aborted)return;
      current.current=result;setSaved(result);setUncertain(false);setConfirmClear(false);
      if(action!=='disable')setText(result.text);
      setNotice(action==='clear' ? 'Guidance cleared. Use in replies is off.' : action==='save' ? 'Guidance saved.' : result.replyEnabled ? 'Use in replies is on.' : 'Use in replies is off.');
    } catch(e) {
      if(controller?.signal.aborted)return;
      setError(e instanceof ApiError && e.code==='writing_guidance_revision_conflict'
        ? 'Guidance changed elsewhere. Reload and review it before saving.'
        : 'Could not confirm the change. Reload to check what was saved. Nothing was retried.');
    } finally {if(!controller?.signal.aborted)setBusy(false);}
  };
  if(uncertain)return <>
    <Text accessibilityRole="alert" style={copy}>The last change may still go through. Check again or turn off use in replies to block that change and keep the last saved text.</Text>
    <Button label="Turn off use in replies" colors={colors} disabled={busy} onPress={()=>void change('disable')}/>
    {check}
  </>;
  const dirty=text!==saved.text;
  const valid=!!text.trim() && WritingGuidance.safeParse({...saved,text}).success;
  return <>
    <Text style={copy}>Save instructions for this contact on your server. Saving alone won’t turn on use in replies or resume a paused chat.</Text>
    <TextInput accessibilityLabel="Writing guidance" multiline value={text} editable={!busy && !confirmClear}
      onChangeText={value=>{setText(value);setNotice('');}}
      style={{...copy,minHeight:112,textAlignVertical:'top',padding:12,borderWidth:1,borderColor:colors.border,borderRadius:12,backgroundColor:colors.surface}}/>
    <Text style={note}>{[...text].length} / 1,000 characters · {new TextEncoder().encode(text).length} / 2,000 UTF-8 bytes</Text>
    {dirty && !valid && <Text style={{...note,color:colors.danger}}>Enter plain text within both limits. To remove saved text, choose Clear guidance.</Text>}
    <Text style={copy}>Use in replies: {saved.replyEnabled ? 'On' : 'Off'}. When on, your AI provider may receive the saved instructions with each reply request for this contact.</Text>
    {confirmClear ? <>
      <Text style={copy}>Delete the saved guidance and turn off use in replies? This also discards unsaved edits.</Text>
      <Button label="Confirm clear" colors={colors} disabled={busy} onPress={()=>void change('clear')}/>
      <Button label="Cancel" secondary colors={colors} disabled={busy} onPress={()=>setConfirmClear(false)}/>
    </> : <View style={{gap:8}}>
      <Button label="Save guidance" colors={colors} disabled={busy || !dirty || !valid} onPress={()=>void change('save')}/>
      <Button label={saved.replyEnabled ? 'Turn off use in replies' : 'Allow use in replies'} secondary colors={colors}
        disabled={busy || (!saved.replyEnabled && (dirty || !valid))} onPress={()=>void change(saved.replyEnabled ? 'disable' : 'enable')}/>
      {!!saved.text && <Button label="Clear guidance" secondary colors={colors} disabled={busy} onPress={()=>setConfirmClear(true)}/>}
    </View>}
    {!!notice && <Text accessibilityLiveRegion="polite" style={copy}>{notice}</Text>}
  </>;
}
