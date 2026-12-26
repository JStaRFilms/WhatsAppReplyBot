import { useLayoutEffect, useRef, useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { OwnerTask, type TaskMutation, type TaskSource } from '@replybot/core/api';
import { ApiError } from '../lib/api';
import { useApp } from '../lib/app-state';
import { formatTaskTime, parseTaskTime, taskTimeFields } from '../lib/task-time';
import { fonts } from '../lib/theme';
import { randomUUID } from '../lib/uuid';
import { Button } from './ui';

type Props = {
  target: { source: TaskSource } | { task: OwnerTask };
  canSave?: () => boolean;
  onCancel: () => void;
  onSaved: () => void;
};
type Save = Extract<TaskMutation, { action: 'create' | 'update' }>;

export function TaskEditor({target,canSave,onCancel,onSaved}: Props) {
  const {client,palette} = useApp();
  const task = 'task' in target ? target.task : null;
  const [text,setText] = useState(task?.text ?? '');
  // Keep the original instant, including sub-minute precision, until the owner edits it.
  const [deadline,setDeadline] = useState<number | null | {date:string; time:string}>(task?.dueAt ?? null);
  const [retry,setRetry] = useState<Save | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  // Gate presses synchronously, including a second tap before React commits.
  const allowed = useRef<Save | null | 'saving' | 'closed'>(null);
  useLayoutEffect(()=>{
    allowed.current=null;
    return ()=>{allowed.current='closed';};
  },[]);

  const validText = OwnerTask.shape.text.safeParse(text);
  const fields = deadline !== null && typeof deadline === 'object' ? deadline : null;
  const parsed = fields && parseTaskTime(fields.date,fields.time);
  const dueAt = retry ? retry.dueAt : typeof deadline === 'number' ? deadline : parsed?.kind==='valid' ? parsed.dueAt : null;
  const preview = dueAt === null ? null : formatTaskTime(dueAt);
  const locked = busy || !!retry;
  const validDeadline = deadline===null || dueAt!==null;

  const save = async()=>{
    if(allowed.current!==retry || !validText.success || !validDeadline)return;
    const checked = fields && !retry && parseTaskTime(fields.date,fields.time);
    if((checked && (checked.kind!=='valid' || checked.dueAt!==dueAt)) || (dueAt!==null && formatTaskTime(dueAt)!==preview)){
      setError('Your local time changed. Check the deadline before saving again.');
      return;
    }
    const request: Save = retry ?? ('source' in target
      ? {action:'create',source:{...target.source},requestId:randomUUID(),text:validText.data,dueAt}
      : {action:'update',id:target.task.id,expectedRevision:target.task.revision,requestId:randomUUID(),text:validText.data,dueAt});
    if(canSave && !canSave())return;
    allowed.current='saving';
    setBusy(true);setError('');
    try {
      await client.mutateTask(request);
    } catch(reason) {
      if(allowed.current!=='saving')return;
      if(task && reason instanceof ApiError && reason.code==='task_gone'){
        allowed.current='closed';
        onCancel();
        return;
      }
      setBusy(false);
      if(reason instanceof ApiError && !retry){
        allowed.current=null;
        setError(reason.message);
      } else {
        allowed.current=request;
        setRetry(request);
        setError('Save not confirmed. Retry the same task or check your task list.');
      }
      return;
    }
    if(allowed.current==='saving')onSaved();
  };

  const copy = {fontFamily:fonts.regular,color:palette.text,fontSize:15,lineHeight:21};
  const note = {...copy,color:palette.muted,fontSize:13};
  const input = {...copy,borderWidth:1,borderColor:palette.border,borderRadius:10,padding:10,minHeight:44};
  const row = {flexDirection:'row',flexWrap:'wrap',gap:8} as const;
  return <View style={{gap:10}}>
    <Text accessibilityRole="header" style={{...copy,fontFamily:fonts.semibold,fontSize:18}}>{task?'Edit task':'Add task'}</Text>
    <Text style={note}>Private to you. No messages or alerts.</Text>
    <TextInput accessibilityLabel="Task text" placeholder="What do you need to do?" placeholderTextColor={palette.muted}
      multiline editable={!locked} autoComplete="off" autoCorrect={false} value={retry?.text ?? text}
      onChangeText={value=>{setText(value);setError('');}} style={{...input,minHeight:80,maxHeight:160,textAlignVertical:'top'}}/>
    {!validText.success && <Text style={note}>Enter plain text up to 500 characters and 1,500 bytes.</Text>}
    {fields && !retry && <>
      <Text style={copy}>Local date and time</Text>
      <View style={row}>
        <TextInput accessibilityLabel="Date, YYYY-MM-DD" placeholder="YYYY-MM-DD" placeholderTextColor={palette.muted}
          value={fields.date} editable={!busy} onChangeText={date=>{setDeadline({...fields,date});setError('');}} style={{...input,flexGrow:1,minWidth:132}}/>
        <TextInput accessibilityLabel="Time, HH:MM, 24-hour" placeholder="HH:MM" placeholderTextColor={palette.muted}
          value={fields.time} editable={!busy} onChangeText={time=>{setDeadline({...fields,time});setError('');}} style={{...input,flexGrow:1,minWidth:90}}/>
      </View>
      {parsed?.kind!=='valid' && <Text style={note}>{parsed?.kind==='ambiguous'?'This time occurs twice. Choose another time.':'Enter a valid local date and 24-hour time.'}</Text>}
    </>}
    {preview && <Text accessibilityLiveRegion="polite" style={copy}>Due {preview}</Text>}
    {!retry && <View style={row}>
      {!fields && <Button secondary compact colors={palette} disabled={busy} label={deadline===null?'Add deadline':'Change deadline'}
        onPress={()=>{setDeadline(typeof deadline==='number'?taskTimeFields(deadline):{date:'',time:''});setError('');}}/>}
      {deadline!==null && <Button secondary compact colors={palette} disabled={busy} label="Remove deadline" onPress={()=>{setDeadline(null);setError('');}}/>}
    </View>}
    {!!error && <Text accessibilityRole="alert" style={{...copy,color:palette.danger}}>{error}</Text>}
    <View style={row}>
      <Button colors={palette} label={busy?'Saving…':retry?'Retry save':'Save task'} disabled={busy || !validText.success || !validDeadline} onPress={()=>void save()}/>
      <Button colors={palette} secondary label="Cancel" disabled={busy} onPress={()=>{if(allowed.current===retry){allowed.current='closed';onCancel();}}}/>
    </View>
  </View>;
}
