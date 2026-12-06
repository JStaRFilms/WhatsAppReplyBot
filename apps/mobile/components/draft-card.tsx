import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { Draft, type Action, type Outbox } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { ApiError, DecisionResult } from '../lib/api';
import { chatFirstDark, fonts } from '../lib/theme';
import { Button } from './ui';
import { OutboxStatus } from './outgoing-status';

export const DraftCard = memo(function DraftCard({ draft: provided, onEditorFocus, onEditorBlur, onSent, onResolved, sourceReady=true,
  compact=false, onTakeOver, onEditVisibility, onClose, onLocateSource, refreshDraft, newMessages=false, canDismiss=true }: {
  draft: Draft; sourceReady?:boolean; onEditorFocus?: (target: number | null, closingTarget?: number) => void; onEditorBlur?: (target: number) => void;
  onSent?: () => void; onResolved?: (draftId: string) => void; compact?:boolean; onTakeOver?:()=>void; onEditVisibility?:(editing:boolean)=>void;
  onClose?:()=>void; onLocateSource?:()=>void; refreshDraft?:{run:()=>void;disabled:boolean}; newMessages?:boolean; canDismiss?:boolean;
}) {
  const { palette:theme, dark, mutate, status, client } = useApp();
  const palette = compact && dark ? chatFirstDark : theme;
  const [acknowledged,setAcknowledged]=useState<{client:typeof client;id:string;revision:number;draft?:Draft | null;outbox?:Outbox | null;simulated?:boolean} | null>(null);
  const local=acknowledged?.client===client && acknowledged?.id===provided.id && acknowledged.revision>=provided.revision ? acknowledged : null;
  const draft=local?.draft && (local.draft.revision>provided.revision || provided.state==='pending') ? local.draft : provided;
  const scope=useRef({client,id:provided.id});
  if(scope.current.client!==client || scope.current.id!==provided.id)scope.current={client,id:provided.id};
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;setBusy(false);decisionLock.current=false;setDecisionFeedback(null);setUnconfirmed(false);return()=>{alive.current=false;};},[client,provided.id]);
  const [editing, setEditing] = useState(false);
  const [editingRevision, setEditingRevision] = useState(draft.revision);
  const editableText=draft.action.kind==='text_sequence' ? draft.action.messages.map(message=>message.text).join('\n\n') : 'text' in draft.action ? draft.action.text : '';
  const [text, setText] = useState(editableText);
  const [busy, setBusy] = useState(false);
  const decisionLock=useRef(false);
  const [decisionFeedback,setDecisionFeedback]=useState<string | null>(null);
  const [unconfirmed,setUnconfirmed]=useState(false);
  const blocked=busy || unconfirmed;
  const pending = draft.state === 'pending' && !local?.outbox;
  const stale = draft.state === 'stale' && !local?.outbox;
  const sendableStale = stale && draft.action.kind !== 'silence' && draft.action.kind !== 'handover';
  const outboxTitle=local?.outbox && { accepted:'Approved', unknown:'Send unconfirmed', partial:'Send unconfirmed', failed:'Not sent', cancelled:'Cancelled', queued:'Pending', dispatching:'Pending' }[local.outbox.state];
  const title=outboxTitle || (draft.state === 'needs_owner' ? 'Needs you' : draft.state === 'stale' ? 'Outdated draft' : pending ? 'Suggested reply' : draft.state === 'approved' ? 'Approved' : draft.state==='resolved' ? 'Resolved' : 'Dismissed');
  useEffect(()=>{
    onEditVisibility?.(editing);
    if(editing)return ()=>onEditVisibility?.(false);
  },[editing,onEditVisibility]);
  const editorSession=useMemo<{target:number | null}>(()=>({target:null}),[editing,client,provided.id,onEditorFocus]);
  useEffect(() => { if (editing) return () => {
    if(editorSession.target!==null)onEditorFocus?.(null,editorSession.target);
  }; }, [editing, editorSession, onEditorFocus]);
  const decide = async (operation: 'approve' | 'send_stale' | 'dismiss' | 'edit' | 'needs_owner') => {
    if(decisionLock.current || unconfirmed || status!=='online' || (operation==='dismiss' ? !canDismiss : !sourceReady))return;
    const source=scope.current;
    decisionLock.current=true;setBusy(true);setDecisionFeedback(null);
    const action: Action | undefined = operation === 'edit' ? { kind: 'text', text, reason: 'Owner edited this draft.' } : undefined;
    try {
      const path = '/v1/drafts/'+encodeURIComponent(draft.id)+'/decision';
      let result = await mutate(path, DecisionResult,
        { operation, revision: operation === 'edit' ? editingRevision : draft.revision, ...(action ? { action } : {}) });
      if(!alive.current || scope.current!==source)return;
      setAcknowledged({client,id:provided.id,revision:result.draft?.revision ?? draft.revision,...result});
      setEditing(false);
      if (operation==='edit' && compact && result.draft?.state==='pending') {
        result = await mutate(path,DecisionResult,{operation:'approve',revision:result.draft.revision});
        if(!alive.current || scope.current!==source)return;
        setAcknowledged({client,id:provided.id,revision:result.draft?.revision ?? draft.revision,...result});
      }
      if ((operation === 'approve' || operation === 'send_stale' || operation==='edit' && compact) && result.outbox?.state === 'accepted') {
        onResolved?.(draft.id);
        if (draft.action.kind !== 'reaction') onSent?.();
      } else if (operation === 'dismiss') {
        onResolved?.(draft.id);
      }
    } catch(error) {
      if(!alive.current || scope.current!==source)return;
      const uncertain=!(error instanceof ApiError) || error.code==='service_error';
      setUnconfirmed(uncertain);
      setDecisionFeedback(uncertain?'Decision outcome unconfirmed. Check current status. No decision was retried.':error instanceof Error?error.message:'Decision rejected.');
    } finally {
      if(alive.current && scope.current===source){decisionLock.current=false;setBusy(false);}
    }
  };
  const button = {compact,colors:palette};
  const dismissDisabled = blocked || !canDismiss || status!=='online';
  const disabled = blocked || !sourceReady || status!=='online';
  return <View style={{borderWidth:1,borderColor:pending && !compact ? palette.accent : palette.border,borderStyle:pending && !compact ? 'dashed' : 'solid',borderRadius:12,
    padding:compact ? 11 : 14,gap:compact ? 7 : 10,backgroundColor:pending && !compact ? palette.accentSoft : palette.surface,
    ...(compact && !editing ? {flexDirection:'row' as const,alignItems:'center' as const,flexWrap:'wrap' as const} : {})}}>
    <View style={{gap:5,...(compact && !editing ? {flex:1,minWidth:190} : {})}}>
    <View style={{flexDirection:'row',flexWrap:'wrap',gap:8,justifyContent:compact ? 'flex-start' : 'space-between'}}>
      <Text style={{ fontFamily: fonts.semibold, color: compact ? palette.text : palette.accent, fontSize: compact ? 14 : 12 }}>
        {title}
      </Text>
      {(pending || compact && stale) && <Text style={{fontFamily:fonts.regular,fontSize:compact ? 11 : 12,color:compact ? palette.accent : palette.muted,
        ...(compact ? {backgroundColor:palette.accentSoft,borderRadius:9,paddingHorizontal:7,paddingVertical:2} : {})}}>{unconfirmed ? 'Outcome unconfirmed' : busy ? 'Decision pending' : 'Not sent'}</Text>}
    </View>
    {editing && draft.action.kind==='text_sequence' && <Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:12}}>Saving combines these messages into one text reply. Sequence quotes are removed. Keep it under 4000 characters.</Text>}
    {!local?.outbox && (editing ? <TextInput accessibilityLabel="Edit draft" autoFocus multiline maxLength={4000} value={text} onChangeText={setText}
      onFocus={event => { editorSession.target=event.nativeEvent.target;onEditorFocus?.(editorSession.target); }}
      onBlur={() => { if(editorSession.target!==null)onEditorBlur?.(editorSession.target); }}
      style={{color:palette.text,fontFamily:fonts.regular,fontSize:compact ? 14 : 16,minHeight:50,maxHeight:180,textAlignVertical:'top',
        ...(compact ? {backgroundColor:palette.background,borderRadius:24,borderWidth:1,borderColor:palette.border,paddingHorizontal:16,paddingVertical:12} : {})}}/>
      : draft.action.kind==='text_sequence' ? <View accessibilityLabel="Ordered reply sequence" style={{gap:8}}>
        {draft.action.messages.map((message,index)=><View key={index} style={{padding:10,borderRadius:8,backgroundColor:palette.surface}}>
          <Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:12}}>Message {index+1}{message.quotedMessageId ? ' · quoted reply' : ''}</Text>
          <Text selectable style={{fontFamily:fonts.regular,fontSize:16,lineHeight:23,color:palette.text}}>{message.text}</Text>
        </View>)}
      </View> : <View style={{gap:4}}>
        {draft.action.kind==='reaction_plus_text' && <Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:12}}>{'React '+draft.action.reaction.emoji}</Text>}
        {'quotedMessageId' in draft.action && !!draft.action.quotedMessageId && <Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:12}}>Quoted reply</Text>}
        <Text selectable style={{ fontFamily: fonts.regular, fontSize: compact ? 14 : 16, lineHeight: compact ? 20 : 23, color: palette.text }}>
          {'text' in draft.action ? draft.action.text : 'reaction' in draft.action ? 'React '+draft.action.reaction.emoji : draft.action.reason}
        </Text>
      </View>)}
    {newMessages && stale && <Text style={{color:palette.muted,fontSize:12}}>New messages aren't included in this draft.</Text>}
    {!sourceReady && !compact && <Text style={{color:palette.muted,fontSize:12}}>Can't save or send this draft right now.</Text>}
    {editing && editingRevision!==draft.revision && <Text accessibilityRole="alert" style={{color:palette.danger,fontSize:12}}>This draft changed on another client. Your unsaved text is kept; saving may be rejected.</Text>}
    {decisionFeedback && <Text accessibilityRole="alert" style={{color:palette.danger,fontFamily:fonts.regular,fontSize:13}}>{decisionFeedback}</Text>}
    {local?.outbox && <OutboxStatus outbox={local.outbox} simulated={local.simulated}/>}
    </View>
    {compact && !sourceReady && onLocateSource && status==='online' && !local?.outbox && <Button {...button} label="View source" secondary onPress={onLocateSource}/>}
    {stale && <View style={{flexDirection:'row',flexWrap:'wrap',gap:8}}>
      {refreshDraft && <Button {...button} label="Refresh draft" disabled={blocked || refreshDraft.disabled} onPress={refreshDraft.run}/>}
      {sendableStale && (!compact || sourceReady) && <Button {...button} label="Send anyway" secondary={compact} disabled={disabled} onPress={()=>{void decide('send_stale');}}/>}
      <Button {...button} label="Dismiss" secondary disabled={dismissDisabled} onPress={()=>{void decide('dismiss');}}/>
    </View>}
    {draft.state==='needs_owner' && <View style={{flexDirection:'row',gap:8}}>
      {onTakeOver && <Button {...button} label="Take over" onPress={onTakeOver}/>}
      <Button {...button} label="Handled" secondary disabled={dismissDisabled} onPress={()=>{void decide('dismiss');}}/>
    </View>}
    {pending && <View style={{flexDirection:'row',flexWrap:'wrap',gap:8,justifyContent:editing && compact ? 'flex-end' : 'flex-start'}}>
      <Button {...button} label={editing ? compact ? 'Send edited reply' : 'Save draft' : compact ? 'Send as-is' : 'Send reply'} secondary={compact && !editing}
        disabled={disabled || editing && (!text.trim() || text.trim().length>4000)} onPress={()=>{void decide(editing ? 'edit' : 'approve');}}/>
      {!editing && ('text' in draft.action || draft.action.kind==='text_sequence') && <Button {...button} label={draft.action.kind==='text_sequence' ? 'Edit as one reply' : 'Edit'} secondary disabled={blocked} onPress={()=>{setText(editableText);setEditingRevision(draft.revision);setEditing(true);}}/>}
      {editing && compact ? <Button {...button} label="Cancel edit" secondary disabled={blocked} onPress={()=>setEditing(false)}/>
        : <Button {...button} label="Dismiss" secondary disabled={dismissDisabled} onPress={()=>{void decide('dismiss');}}/>}
    </View>}
    {onClose && !editing && <Button {...button} label="Hide draft" secondary disabled={busy} onPress={onClose}/>}
  </View>;
});
