import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MessageSearchInput, type HistoryPage, type MessageSearchHit, type MessageSearchPage, type MessageSearchSource } from '@replybot/core/api';
import { useApp } from '../lib/app-state';
import { isForeground, useForeground } from '../lib/foreground';
import { useWideLayout } from '../lib/responsive';
import { fonts } from '../lib/theme';
import { Button } from './ui';

const authors = {contact_written:'Contact',owner_written:'You',assistant_written:'AI',owner_edited_assistant:'AI draft you edited',unknown:'Unknown author'};
type Props = {
  conversationId?: string | undefined;
  onClose: () => void;
  onOpen: (source: MessageSearchSource, page: HistoryPage) => void;
  positioning: boolean;
  openError: boolean;
};
type State = 'idle' | 'searching' | 'opening' | 'invalid' | 'failed' | 'unavailable';

export function MessageSearch({conversationId,onClose,onOpen,positioning,openError}: Props) {
  const {client,snapshot,acceptedScope,sessionKey,palette} = useApp();
  const desktop = useWideLayout(), insets = useSafeAreaInsets();
  const field = useRef<TextInput>(null);
  const [query,setQuery] = useState('');
  const [page,setPage] = useState<MessageSearchPage>();
  const [state,setState] = useState<State>('idle');
  const request = useRef<AbortController | null>(null);
  const clearPrivateState=useCallback(()=>reset(''),[]);
  const foreground=useForeground(clearPrivateState);
  const groups = useMemo(()=>new Map(snapshot?.historyGroups?.map(group=>[group.id,group])),[snapshot?.historyGroups]);
  const names = useMemo(()=>new Map(snapshot?.conversations.map(chat=>[chat.id,chat.name])),[snapshot?.conversations]);
  const active = foreground && !!acceptedScope && acceptedScope.accountId===snapshot?.accountId;
  const scope = useMemo(()=>({client,sessionKey,conversationId,active}),[client,sessionKey,conversationId,active]);
  const [displayScope,setDisplayScope] = useState(scope);
  const committedGroups = useRef(groups);
  const busy = positioning || state==='opening' || state==='searching';

  function cancel() {
    request.current?.abort();
    request.current = null;
  }
  function reset(value: string) {
    cancel();setQuery(value);setPage(undefined);setState('idle');
  }
  function close() {
    reset('');onClose();
  }
  function unavailable() {
    cancel();setPage(undefined);setState('unavailable');
  }
  useLayoutEffect(()=>{
    setDisplayScope(scope);
    reset('');
    return cancel;
  },[scope]);
  useLayoutEffect(()=>{
    // Revisions also advance on ordinary arrivals. Only source changes invalidate existing evidence.
    const old = committedGroups.current;
    committedGroups.current=groups;
    if (!request.current && !page) return;
    for (const [id,group] of old) {
      if (conversationId!==undefined && id!==conversationId) continue;
      const next=groups.get(id);
      if (!next || next.sourceEpoch!==group.sourceEpoch || JSON.stringify(next.memberIds)!==JSON.stringify(group.memberIds)) {
        unavailable();break;
      }
    }
  },[groups,conversationId,page]);
  useLayoutEffect(()=>{if(openError && !positioning) unavailable();},[openError,positioning]);

  function begin() {
    if (!active || displayScope!==scope || request.current || positioning || !isForeground()) return;
    return request.current=new AbortController();
  }
  function finish(run: AbortController) {
    if (request.current!==run) return false;
    request.current=null;
    try { client.assertActive(); }
    catch { clearPrivateState();return false; }
    return !run.signal.aborted && isForeground();
  }
  async function search(cursor?: string) {
    const run=begin();if(!run)return;
    const input=MessageSearchInput.safeParse({query,...(conversationId!==undefined ? {conversationId} : {}),...(cursor ? {cursor} : {})});
    if(!input.success){cancel();setState('invalid');return;}
    setState('searching');
    if(!cursor)setPage(undefined);
    try {
      const result=await client.searchMessages(input.data,run.signal);
      if(!finish(run))return;
      if(result.hits.some(hit=>{
        const group=committedGroups.current.get(hit.conversationId);
        return conversationId && hit.conversationId!==conversationId || group?.sourceEpoch!==hit.sourceEpoch || !group.memberIds.includes(hit.memberId);
      })){unavailable();return;}
      // Keep just one bounded page, even when a scan returns only a continuation.
      setPage({...result,partial:result.partial || !!(cursor && page?.partial)});
      setState('idle');
    } catch (error) {
      if(!finish(run))return;
      if(error instanceof Error && 'code' in error && (error.code==='invalid_search_cursor' || error.code==='search_source_changed')) {
        setPage(undefined);
      }
      setState('failed');
    }
  }
  async function open(hit: MessageSearchHit) {
    const run=begin();if(!run)return;
    setState('opening');
    const {conversationId,memberId,messageId,sourceEpoch,sourceVersion}=hit;
    const source={conversationId,memberId,messageId,sourceEpoch,sourceVersion};
    let fresh: HistoryPage;
    try {
      fresh=await client.openSearchSource(source,run.signal);
    } catch {
      if(finish(run))unavailable();
      return;
    }
    if(!finish(run))return;
    const message=fresh.messages.find(item=>item.id===messageId);
    if(fresh.conversationId!==conversationId || fresh.sourceEpoch!==sourceEpoch || fresh.unavailableSourceIds.includes(messageId)
      || !message || message.accountId!==acceptedScope?.accountId || message.conversationId!==memberId || message.deleted
      || message.direction!==hit.direction || message.authorship!==hit.authorship || message.occurredAt!==hit.occurredAt
      || message.contentState==='partial' || message.media || message.statusReply || !message.text.trim()) {
      unavailable();return;
    }
    setState('idle');onOpen(source,fresh);
  }

  const title=conversationId ? names.get(conversationId) ?? 'this chat' : 'all chats';
  const body={fontFamily:fonts.regular,fontSize:14,color:palette.text};
  const muted={...body,color:palette.muted,fontSize:13};
  const notice=positioning || state==='opening' ? 'Opening message…' : state==='searching' ? 'Searching…'
    : state==='failed' ? 'Search failed. Try again.' : state==='invalid' ? 'Enter 1 to 128 characters.'
    : state==='unavailable' ? 'This message is unavailable. Search again.'
    : !page ? 'Search stored messages. History may be incomplete.'
    : !page.hits.length ? page.nextCursor ? 'No matches in this batch.' : 'No matches in the remaining history.' : '';
  return <Modal visible transparent accessibilityViewIsModal animationType={desktop?'none':'slide'} onRequestClose={close} onShow={()=>field.current?.focus()}>
    <KeyboardAvoidingView enabled={process.env.EXPO_OS!=='web'} behavior="height"
      style={{flex:1,paddingTop:insets.top,justifyContent:desktop?'center':'flex-end',alignItems:'center',backgroundColor:'rgba(0,0,0,0.5)'}}>
      {active && displayScope===scope && <View style={{width:desktop?540:'100%',maxHeight:desktop?'90%':'94%',height:desktop?560:490,
        padding:16,paddingBottom:16+insets.bottom,gap:10,backgroundColor:palette.surface,borderTopLeftRadius:16,borderTopRightRadius:16,borderRadius:desktop?16:0}}>
        <View style={{flexDirection:'row',alignItems:'center',gap:8}}>
          <Text accessibilityRole="header" numberOfLines={1} style={{...body,fontFamily:fonts.semibold,fontSize:18,flex:1}}>Search {title}</Text>
          <Button compact={desktop} secondary label="Close" onPress={close}/>
        </View>
        <View style={{flexDirection:'row',gap:8}}>
          <TextInput ref={field} autoFocus accessibilityLabel="Search messages" placeholder="Message text" placeholderTextColor={palette.muted}
            autoCorrect={false} autoComplete="off" autoCapitalize="none" spellCheck={false} editable={!positioning} returnKeyType="search"
            value={query} onChangeText={reset} onSubmitEditing={()=>void search()}
            style={{...body,flex:1,minWidth:0,paddingHorizontal:12,borderRadius:10,borderWidth:1,borderColor:palette.border}}/>
          <Button label="Search" compact={desktop} disabled={busy || !query.trim()} onPress={()=>void search()}/>
        </View>
        {!!notice && <Text accessibilityLiveRegion="polite" style={muted}>{notice}</Text>}
        {page?.partial && <Text style={muted}>Some stored history could not be searched.</Text>}
        <ScrollView key={page?.nextCursor ?? 'end'} keyboardShouldPersistTaps="handled" style={{flex:1,minHeight:0}}>
          {page?.hits.map(hit=>{
            const name=names.get(hit.conversationId) ?? 'Chat';
            const date=new Date(hit.occurredAt).toLocaleString();
            return <View key={hit.messageId} style={{borderTopWidth:1,borderColor:palette.border,paddingVertical:10,gap:4}}>
              <View style={{flexDirection:'row',gap:8,alignItems:'center'}}>
                <View style={{flex:1,gap:3}}>
                  <Text style={{...body,fontFamily:fonts.semibold}}>{name}</Text>
                  <Text style={muted}>{hit.direction==='inbound'?'Incoming':'Outgoing'} · {authors[hit.authorship]} · {date}</Text>
                </View>
                <Pressable accessibilityRole="button" accessibilityLabel={`Open message in ${name}, ${authors[hit.authorship]}, ${date}`} disabled={busy} onPress={()=>void open(hit)}
                  style={{minHeight:desktop?34:48,minWidth:48,justifyContent:'center',alignItems:'center',opacity:busy?0.5:1}}>
                  <Text style={{...body,color:palette.accent,fontFamily:fonts.semibold}}>Open</Text>
                </Pressable>
              </View>
              <Text style={body}>{hit.snippet}</Text>
            </View>;
          })}
          {(state==='failed' || !!page?.nextCursor) && <Button secondary compact={desktop} label={state==='failed'?'Retry':'Search older messages'}
            disabled={busy} onPress={()=>void search(page?.nextCursor ?? undefined)}/>}
        </ScrollView>
      </View>}
    </KeyboardAvoidingView>
  </Modal>;
}
