import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Modal, ScrollView, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ClientSnapshot, OwnerTask, TaskGroup, TaskMutation, TaskPage } from '@replybot/core/api';
import { sameScope, UnconfirmedMutationError } from '../lib/api';
import { useApp } from '../lib/app-state';
import { isForeground, useForeground } from '../lib/foreground';
import { useWideLayout } from '../lib/responsive';
import { formatTaskTime } from '../lib/task-time';
import { fonts } from '../lib/theme';
import { randomUUID } from '../lib/uuid';
import { TaskEditor } from './task-editor';
import { Button } from './ui';

const groups = [['due','Overdue'],['upcoming','Upcoming'],['undated','Undated'],['done','Done']] as const;
type Change = Extract<TaskMutation,{action:'complete'|'reopen'|'delete'}>;
type Panel =
  | {kind:'loading'; group:TaskGroup; controller:AbortController; page?:TaskPage}
  | {kind:'list'; group:TaskGroup; page:TaskPage}
  | {kind:'edit'|'delete'; group:TaskGroup; task:OwnerTask}
  | {kind:'saving'; group:TaskGroup}
  | {kind:'uncertain'; group:TaskGroup; input:Change}
  | {kind:'failed'; group:TaskGroup; message:string};

// A new reply or AI permission change alone does not invalidate a manual task.
function taskIdentity(snapshot: ClientSnapshot) {
  return JSON.stringify([
    snapshot.conversations.map(c=>JSON.stringify([c.id,c.accountId,c.contactId,c.kind])).sort(),
    snapshot.historyGroups?.map(g=>JSON.stringify([g.id,g.sourceEpoch,g.memberIds])).sort(),
  ]);
}

function validPage(page: TaskPage, group: TaskGroup, snapshot: ClientSnapshot, previous?: TaskPage) {
  if (page.group!==group || (previous && (page.asOf!==previous.asOf || page.nextCursor===previous.nextCursor))) return false;
  const ids = new Set(previous?.items.map(t=>t.id));
  return page.items.every(task=>{
    const chat = snapshot.conversations.find(c=>c.id===task.conversationId);
    const history = snapshot.historyGroups?.find(g=>g.id===task.conversationId);
    const member = snapshot.conversations.find(c=>c.id===task.memberId);
    if (!chat || chat.kind!=='direct' || chat.accountId!==snapshot.accountId || chat.contactId!==task.contactId
      || !history?.memberIds.includes(chat.id) || !history.memberIds.includes(task.memberId)
      || member?.accountId!==snapshot.accountId || (member.kind!=='direct' && member.kind!=='unknown') || ids.has(task.id)) return false;
    ids.add(task.id);
    const actual = task.completedAt!==null ? 'done' : task.dueAt===null ? 'undated' : task.dueAt<=page.asOf ? 'due' : 'upcoming';
    return actual===group;
  });
}

export function OwnerTasks() {
  const {client,discovery,acceptedScope,sessionKey,snapshot,snapshotFresh,palette} = useApp();
  const wide = useWideLayout(), insets = useSafeAreaInsets();
  const [panel,setPanel] = useState<Panel | null>(null);
  // Invalidate callbacks immediately, including double presses before React commits.
  const current = useRef<Panel | null>(null);
  const show = useCallback((next:Panel | null)=>{
    if (current.current?.kind==='loading') current.current.controller.abort();
    current.current=next;
    setPanel(next);
  },[]);
  const close = useCallback(()=>show(null),[show]);
  const foreground = useForeground(close);
  useFocusEffect(useCallback(()=>close,[close]));
  const supported = discovery?.capabilities?.tasks && acceptedScope && snapshot && snapshot.accountId===acceptedScope.accountId
    && sameScope(acceptedScope,snapshot.profileScope) && sameScope(acceptedScope,discovery.scope);
  const active = !!supported && foreground && snapshotFresh;
  const identity = useMemo(()=>supported ? taskIdentity(snapshot) : null,[supported,snapshot]);
  useLayoutEffect(()=>{
    close();
    return ()=>{
      if (current.current?.kind==='loading') current.current.controller.abort();
      current.current=null;
    };
  },[client,sessionKey,acceptedScope,active,identity,close]);
  // Scope changes close the panel first. An erasure alone restarts the open group without cached rows.
  useLayoutEffect(()=>{
    const open = current.current;
    if (open) void load(open.group,undefined,open);
  },[snapshot?.taskErasureVersion]);
  if (!supported) return null;

  function live(expected:Panel | null) {
    if (current.current!==expected || !active) return false;
    try { client.assertActive(); } catch { close();return false; }
    if (!isForeground()) { close();return false; }
    return true;
  }

  async function load(group:TaskGroup, previous?:TaskPage, expected=panel) {
    if (!live(expected) || !snapshot) return;
    const controller = new AbortController();
    const loading:Panel = {kind:'loading',group,controller,page:previous};
    show(loading);
    try {
      const page = await client.listTasks(previous?.nextCursor ? {group,cursor:previous.nextCursor} : {group},controller.signal);
      if (!live(loading)) return;
      if (validPage(page,group,snapshot,previous)) {
        show({kind:'list',group,page:previous ? {...page,items:[...previous.items,...page.items]} : page});
        return;
      }
    } catch { if (!live(loading)) return; }
    show({kind:'failed',group,message:'Could not load tasks. Refresh to try again.'});
  }

  async function change(input:Change) {
    if (!panel || !live(panel)) return;
    const {group} = panel;
    const saving:Panel = {kind:'saving',group};
    show(saving);
    try {
      await client.mutateTask(input);
    } catch (error) {
      if (!live(saving)) return;
      show(error instanceof UnconfirmedMutationError ? {kind:'uncertain',group,input}
        : {kind:'failed',group,message:'Could not change this task. Refresh to check the list.'});
      return;
    }
    await load(group,undefined,saving);
  }

  function apply(task:OwnerTask,action:Change['action']) {
    void change(Object.freeze({action,id:task.id,expectedRevision:task.revision,requestId:randomUUID()}));
  }

  const body = {color:palette.text,fontFamily:fonts.regular,fontSize:14};
  const muted = {...body,color:palette.muted,fontSize:13};
  const row = {flexDirection:'row',flexWrap:'wrap',gap:8} as const;
  const refresh = ()=>{if (panel) void load(panel.group);};
  const page = panel?.kind==='list' || panel?.kind==='loading' ? panel.page : undefined;
  return <View style={{alignSelf:wide?'center':'flex-start'}}>
    <Button label="Tasks" secondary compact={wide} disabled={!active} onPress={()=>void load('due')}/>
    {panel && active && <Modal visible transparent accessibilityViewIsModal onRequestClose={close} animationType={wide?'none':'slide'}>
      <View style={{flex:1,paddingTop:insets.top,justifyContent:wide?'center':'flex-end',alignItems:'center',backgroundColor:'rgba(0,0,0,0.5)'}}>
        <View style={{width:wide?540:'100%',maxHeight:'94%',padding:16,paddingBottom:16+insets.bottom,gap:12,
          backgroundColor:palette.surface,borderTopLeftRadius:16,borderTopRightRadius:16,borderRadius:wide?16:0}}>
          <View style={{...row,alignItems:'center',justifyContent:'space-between'}}>
            <Text accessibilityRole="header" style={{...body,fontSize:18,fontFamily:fonts.semibold}}>Tasks</Text>
            <Button label="Close" secondary compact={wide} onPress={close}/>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" style={{flexShrink:1}} contentContainerStyle={{gap:12}}>
            <Text style={muted}>Tasks stay in this app. They don't send alerts.</Text>
            {panel.kind==='edit' && <TaskEditor target={{task:panel.task}} canSave={()=>live(panel)} onCancel={refresh} onSaved={refresh}/>}
            {panel.kind==='delete' && <>
                <Text style={body}>Delete this task permanently?</Text>
                <Text style={body}>{panel.task.text}</Text>
                <View style={row}>
                  <Button label="Cancel" secondary compact={wide} onPress={refresh}/>
                  <Button label="Confirm delete" compact={wide} onPress={()=>apply(panel.task,'delete')}/>
                </View>
            </>}
            {panel.kind==='saving' && <Text accessibilityLiveRegion="polite" style={body}>Saving…</Text>}
            {(panel.kind==='loading' || panel.kind==='list' || panel.kind==='failed' || panel.kind==='uncertain') && <>
                <View style={row}>
                  {groups.map(([group,label])=><Button key={group} label={label} compact={wide} selected={panel.group===group}
                    secondary={panel.group!==group} onPress={()=>{if (panel.group!==group) void load(group);}}/>)}
                </View>
                {panel.kind==='loading' ? <Text accessibilityLiveRegion="polite" style={body}>Loading tasks…</Text> :
                  <Button label="Refresh" secondary compact={wide} onPress={refresh}/>}
                {panel.kind==='failed' && <Text accessibilityRole="alert" style={body}>{panel.message}</Text>}
                {panel.kind==='uncertain' && <>
                  <Text accessibilityRole="alert" style={body}>Could not confirm the change. Refresh to check or retry the same request.</Text>
                  <Button label="Retry change" compact={wide} onPress={()=>void change(panel.input)}/>
                </>}
                {page && <>
                  {!page.items.length && <Text style={body}>No tasks here. Choose Add task on a chat message to save one.</Text>}
                  {page.items.map(task=><View key={task.id} style={{borderTopWidth:1,borderColor:palette.border,paddingTop:10,gap:8}}>
                    <Text style={body}>{task.text}</Text>
                    <Text style={muted}>{task.dueAt===null ? 'No deadline' : `Due ${formatTaskTime(task.dueAt)}`}</Text>
                    <View style={row}>
                      <Button label={task.completedAt===null?'Complete':'Reopen'} disabled={panel.kind==='loading'} compact={wide} onPress={()=>apply(task,task.completedAt===null?'complete':'reopen')}/>
                      <Button label="Edit" secondary compact={wide} disabled={panel.kind==='loading'} onPress={()=>{if (live(panel)) show({kind:'edit',group:panel.group,task});}}/>
                      <Button label="Delete" secondary compact={wide} disabled={panel.kind==='loading'} onPress={()=>{if (live(panel)) show({kind:'delete',group:panel.group,task});}}/>
                    </View>
                  </View>)}
                  {page.nextCursor && <Button label={panel.kind==='loading'?'Loading…':'Load more'} secondary compact={wide} disabled={panel.kind==='loading'} onPress={()=>void load(panel.group,page)}/>}
                </>}
              </>}
          </ScrollView>
        </View>
      </View>
    </Modal>}
  </View>;
}
