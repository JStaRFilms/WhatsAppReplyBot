import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, ScrollView, Text, TextInput, View, type ListRenderItem } from 'react-native';
import { Search } from 'lucide-react-native';
import { useRouter } from 'expo-router';
import type { Conversation, Draft } from '@replybot/core/contracts';
import { Page, EmptyConnection, ServiceStrip } from './ui';
import { ChatRow } from './chat-row';
import { useSearchSession } from '../lib/search-session';
import { useApp } from '../lib/app-state';
import { useLocalDraftIds } from '../lib/local-drafts';
import { chatFirstDark, fonts } from '../lib/theme';
type Filter = 'all' | 'drafts' | 'needs' | 'unread' | 'groups';
const keyExtractor = (c: Conversation) => c.id;
const seenFilters = () => ({ all: new Set<string>(), drafts: new Set<string>(), needs: new Set<string>(), unread: new Set<string>(), groups: new Set<string>() });

export function ChatList({ active, wide = false, selectedId, review = false }: { active: boolean; wide?: boolean; selectedId?: string; review?: boolean }) {
  const { snapshot, palette:theme, dark, history } = useApp(); const router = useRouter();
  const palette = wide && dark ? chatFirstDark : theme;
  const searchSession=useSearchSession(),searchButton=useRef<View>(null);
  const localDraftIds=useLocalDraftIds();
  const localIds=useMemo(()=>new Set(localDraftIds),[localDraftIds]);
  const [search, setSearch] = useState(''); const query = useDeferredValue(search.trim().toLowerCase());
  const [actionsId,setActionsId]=useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  useEffect(()=>{setActionsId(null);},[active,query,filter,snapshot?.accountId]);
  const seen = useRef(seenFilters());
  const focused = useRef(false);
  const account = useRef<string | undefined>(undefined);
  const data = useMemo(() => {
    const last = new Map(snapshot?.lastMessages.map(m => [m.conversationId,m]));
    const byId = new Map(snapshot?.lastMessages.map(m=>[m.id,m]));
    const pending = new Set(snapshot?.drafts.filter(d => d.state === 'pending').map(d => d.conversationId));
    const needs = new Set(snapshot?.drafts.filter(d => d.state === 'needs_owner').map(d => d.conversationId));
    const activity: Record<Filter,string[]> = {
      all: snapshot?.lastMessages.filter(m => m.direction === 'inbound' && m.source === 'live').map(m => m.id) ?? [],
      drafts: snapshot?.drafts.filter(d => d.state === 'pending').map(d => d.id+':'+d.revision) ?? [],
      needs: snapshot?.drafts.filter(d => d.state === 'needs_owner').map(d => d.id) ?? [], unread: [], groups: [],
    };
    const local=new Set(localIds),originalLocal=new Set<string>(),canonical=new Map<string,string>();
    for(const group of snapshot?.historyGroups ?? []){
      for (const id of group.memberIds) canonical.set(id,group.id);
      const message=group.lastMessageId ? byId.get(group.lastMessageId) : undefined;
      if(message)last.set(group.id,message);
      if(group.memberIds.some(id=>localIds.has(id))){local.add(group.id);if(!localIds.has(group.id))originalLocal.add(group.id);}
      if(group.memberIds.some(id=>pending.has(id)))pending.add(group.id);
      if(group.memberIds.some(id=>needs.has(id)))needs.add(group.id);
    }
    const reviewDrafts = new Map<string,Draft>();
    if (wide) for (const draft of snapshot?.drafts ?? []) {
      if (!['pending','needs_owner','stale'].includes(draft.state)) continue;
      const id = canonical.get(draft.conversationId) ?? draft.conversationId;
      const previous = reviewDrafts.get(id);
      if (!previous || (draft.state==='needs_owner' && previous.state!=='needs_owner')
        || (draft.state==='needs_owner')===(previous.state==='needs_owner') && draft.createdAt>=previous.createdAt) reviewDrafts.set(id,draft);
    }
    const sorted = [...(snapshot?.conversations ?? [])].filter(c=>!canonical.has(c.id) || canonical.get(c.id)===c.id).sort((a,b)=>b.lastHumanActivityAt-a.lastHumanActivityAt);
    const reviewRows = sorted.filter(c=>reviewDrafts.has(c.id) || local.has(c.id));
    const needsCount = reviewRows.filter(c=>reviewDrafts.get(c.id)?.state==='needs_owner').length;
    return { last, pending, needs, activity, sorted, local, originalLocal, pendingCount:activity.drafts.length, reviewDrafts, reviewRows, needsCount };
  },[snapshot,localIds,wide]);
  useEffect(() => {
    if (account.current !== snapshot?.accountId) {
      account.current = snapshot?.accountId;
      seen.current = seenFilters();
    }
    if (focused.current) for (const key of data.activity[filter]) seen.current[filter].add(key);
  },[data,filter,snapshot?.accountId]);
  useEffect(() => {
    focused.current = active;
    if (active) for (const key of data.activity[filter]) seen.current[filter].add(key);
    return () => { focused.current = false; };
  },[active,data,filter]);
  const chats = useMemo(() => (review ? data.reviewRows : data.sorted).filter(c => c.name.toLowerCase().includes(query)).filter(c => {
    if (filter==='unread') return (snapshot?.unreadCounts[c.id] ?? 0)>0;
    if (filter==='groups') return c.kind==='group';
    if (review) return filter==='all' || (data.reviewDrafts.get(c.id)?.state==='needs_owner')===(filter==='needs');
    if (filter==='needs') return data.needs.has(c.id);
    if (filter==='drafts') return data.pending.has(c.id)||data.local.has(c.id);
    return query.length>0 || data.last.has(c.id) || data.local.has(c.id);
  }),[data,query,filter,review,snapshot?.unreadCounts]);
  const open = useCallback((id: string) => {
    setActionsId(null);
    void history.load(id).catch(() => {});
    const draftId = review ? data.reviewDrafts.get(id)?.id : undefined;
    const route = {pathname:'/conversation/[id]' as const,params:{id,...(review ? {from:'review',...(draftId ? {draftId} : {})} : {})}};
    if (wide) router.replace(route); else router.push(route);
  },[router,history,wide,review,data.reviewDrafts]);
  const renderItem = useCallback<ListRenderItem<Conversation>>(({ item }) => <ChatRow conversation={item} last={data.last.get(item.id)}
    actionsOpen={actionsId===item.id} onActions={active && !wide && !review && process.env.EXPO_OS==='android' ? setActionsId : undefined}
    pending={data.pending.has(item.id)} localDraft={data.local.has(item.id)} originalLocalDraft={data.originalLocal.has(item.id)} unread={snapshot?.unreadCounts[item.id] ?? 0}
    palette={palette} onOpen={open} selected={selectedId===item.id} wide={wide} reviewDraft={review ? data.reviewDrafts.get(item.id) : undefined}/>,[data,palette,open,wide,review,snapshot?.unreadCounts,selectedId,active,actionsId]);
  const title = review ? 'Review' : 'Otherme';
  if (!snapshot) return <Page title={title}><EmptyConnection/></Page>;
  const filters: Filter[] = wide && !review ? ['all','unread','groups'] : ['all','drafts','needs'];
  const searchLabel = review ? 'Search review' : wide ? 'Search chats' : 'Search conversations';
  return <Page title={title} scroll={false} hideServiceStrip={wide} header={wide ? <View style={{backgroundColor:palette.surface,paddingHorizontal:14,paddingTop:15,paddingBottom:6}}>
    <Text accessibilityRole="header" style={{fontFamily:fonts.bold,fontSize:22,letterSpacing:-0.8,color:palette.text}}>{title}</Text>
  </View> : undefined}>
    <View style={{flex:1,minHeight:0,backgroundColor:wide ? palette.surface : palette.background}}>
      <View style={{paddingHorizontal:wide ? 14 : 12,paddingTop:8,paddingBottom:8,gap:8}}>
        <View style={{flexDirection:'row',alignItems:'center',gap:10,backgroundColor:wide ? palette.background : palette.surface,
          borderColor:palette.border,borderWidth:wide ? 1 : 0,borderRadius:wide ? 10 : 24,paddingHorizontal:wide ? 12 : 16,minHeight:wide ? 39 : 48,paddingVertical:8}}>
          <Search size={wide ? 15 : 20} color={palette.muted}/><TextInput accessibilityLabel={searchLabel} placeholder={searchLabel} placeholderTextColor={palette.muted} value={search} onChangeText={setSearch}
            style={{flex:1,minWidth:0,fontFamily:fonts.regular,fontSize:wide ? 14 : 16,color:palette.text,padding:0}}/>
        </View>
        {!review && searchSession?.enabled && <Pressable ref={searchButton} accessibilityRole="button" accessibilityLabel="Search messages"
          onPress={()=>searchSession.show(searchButton.current)} style={{alignSelf:'flex-start',justifyContent:'center',minHeight:wide ? 32 : 44,paddingHorizontal:8}}>
          <Text style={{fontFamily:fonts.medium,fontSize:14,color:palette.accent}}>Search messages</Text>
        </Pressable>}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{gap:6}}>
          {filters.map(value => {
            const fresh = !wide && value!==filter && data.activity[value].some(key=>!seen.current[value].has(key));
            const label = value==='all' ? review ? 'All '+data.reviewRows.length : 'All' : value==='unread' ? 'Unread' : value==='groups' ? 'Groups'
              : value==='drafts' ? 'Drafts '+(review ? data.reviewRows.length-data.needsCount : data.pendingCount+localDraftIds.length) : review ? 'Needs you '+data.needsCount : 'Needs me';
            return <Pressable key={value} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{selected:filter===value}} onPress={()=>setFilter(value)}
              style={{flexDirection:'row',alignItems:'center',gap:6,paddingHorizontal:13,paddingVertical:wide ? 5 : 10,minHeight:wide ? 32 : 48,
                borderRadius:24,backgroundColor:filter===value ? palette.outgoing : 'transparent',borderWidth:wide ? 0 : 1,borderColor:filter===value ? palette.outgoing : palette.border}}>
              <Text style={{fontFamily:fonts.medium,fontSize:13,color:filter===value ? palette.accent : wide ? palette.text : palette.muted}}>{label}</Text>
              {fresh && <View accessibilityLabel={'New activity in '+label} style={{width:7,height:7,borderRadius:4,backgroundColor:palette.auto}}/>}
            </Pressable>;
          })}
        </ScrollView>
      </View>
      <FlatList onScrollBeginDrag={()=>setActionsId(null)} data={chats} renderItem={renderItem} keyExtractor={keyExtractor} contentInsetAdjustmentBehavior="automatic"
        style={{flex:1}} keyboardShouldPersistTaps="handled" contentContainerStyle={{paddingBottom:12,paddingHorizontal:wide ? 8 : 0}}
        ListEmptyComponent={<Text style={{color:palette.muted,fontFamily:fonts.regular,padding:12}}>{review && !query ? 'No conversations to review here.' : 'No matching conversations.'}</Text>}/>
      {wide && <View style={{borderTopWidth:1,borderColor:palette.border,paddingTop:10,paddingBottom:4}}><ServiceStrip/></View>}
    </View>
  </Page>;
}
