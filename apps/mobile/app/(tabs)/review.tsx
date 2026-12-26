import { useState, type ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import type { Conversation, Draft } from '@replybot/core/contracts';
import { Page, EmptyConnection } from '../../components/ui';
import { Avatar } from '../../components/avatar';
import { CatchUp } from '../../components/catch-up';
import { OwnerTasks } from '../../components/owner-tasks';
import { DraftCard } from '../../components/draft-card';
import { useApp } from '../../lib/app-state';
import { useLocalDraftIds } from '../../lib/local-drafts';
import { randomUUID } from '../../lib/uuid';
import { chatFirstDark, fonts } from '../../lib/theme';
import { useWideLayout } from '../../lib/responsive';

function SectionHeader({ title, count, subtitle, action }: {
  title: string; count: number; subtitle: string; action?: ReactNode;
}) {
  const { palette } = useApp();
  return <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, paddingTop: 4 }}>
    <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text accessibilityRole="header" style={{ fontFamily: fonts.semibold, fontSize: 16, color: palette.text }}>{title}</Text>
        <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border }}>
          <Text style={{ fontFamily: fonts.medium, fontSize: 12, color: palette.muted }}>{count}</Text>
        </View>
      </View>
      <Text style={{ fontFamily: fonts.regular, fontSize: 13, color: palette.muted }}>{subtitle}</Text>
    </View>
    {action}
  </View>;
}

export default function Review() {
  const wide = useWideLayout();
  const { palette:theme, dark, snapshot, client, status, refresh, reportError } = useApp();
  const [clearing, setClearing] = useState(false);
  if (!wide) return <MobileReview/>;
  const palette = dark ? chatFirstDark : theme;
  const stale = snapshot?.drafts.filter(d=>d.state==='stale').length ?? 0;
  return <View style={{flex:1,justifyContent:'center',alignItems:'center',padding:24,gap:10,backgroundColor:palette.background}}>
    <Text style={{color:palette.text,fontFamily:fonts.semibold,fontSize:20}}>Review replies</Text>
    <Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:14}}>Choose a chat to check a draft or take over.</Text>
    <CatchUp/>
    <OwnerTasks/>
    {stale>0 && <Pressable accessibilityRole="button" disabled={clearing || status!=='online'} onPress={()=>{
      setClearing(true);
      void client.dismissStaleDrafts(randomUUID()).then(()=>refresh()).catch(error=>{
        reportError(error instanceof Error ? error.message : 'Could not clear outdated drafts.');
      }).finally(()=>setClearing(false));
    }} style={{padding:10,borderWidth:1,borderColor:palette.border,borderRadius:8}}>
      <Text style={{color:palette.muted,fontFamily:fonts.medium,fontSize:13}}>{clearing ? 'Clearing…' : `Clear outdated drafts (${stale})`}</Text>
    </Pressable>}
  </View>;
}

function MobileReview() {
  const { snapshot, palette, history, client, status, refresh, reportError } = useApp();
  const router = useRouter();
  const localDraftIds = useLocalDraftIds();
  const [clearingStale, setClearingStale] = useState(false);

  if (!snapshot) return <Page title="Review"><EmptyConnection/></Page>;

  const resolveConversation = (conversationId: string): Conversation | undefined => {
    const direct = snapshot.conversations.find(c => c.id === conversationId);
    if (direct) return direct;
    const group = snapshot.historyGroups?.find(g => g.id === conversationId || g.memberIds.includes(conversationId));
    if (!group) return undefined;
    return snapshot.conversations.find(c => c.id === group.id || group.memberIds.includes(c.id));
  };

  const seenLocal = new Set<string>();
  const localItems = localDraftIds
    .map(id => resolveConversation(id))
    .filter((c): c is Conversation => {
      if (!c || seenLocal.has(c.id)) return false;
      seenLocal.add(c.id);
      return true;
    });

  const attachConversation = (draft: Draft) => {
    const conversation = resolveConversation(draft.conversationId);
    return conversation ? { draft, conversation } : null;
  };

  const sortNewest = (a: { draft: Draft }, b: { draft: Draft }) => b.draft.createdAt - a.draft.createdAt;
  const needsOwner = snapshot.drafts.filter(d => d.state === 'needs_owner').map(attachConversation).filter((item): item is { draft: Draft; conversation: Conversation } => Boolean(item)).sort(sortNewest);
  const pending = snapshot.drafts.filter(d => d.state === 'pending').map(attachConversation).filter((item): item is { draft: Draft; conversation: Conversation } => Boolean(item)).sort(sortNewest);
  const stale = snapshot.drafts.filter(d => d.state === 'stale').map(attachConversation).filter((item): item is { draft: Draft; conversation: Conversation } => Boolean(item)).sort(sortNewest);

  const hasAny = needsOwner.length > 0 || pending.length > 0 || localItems.length > 0 || stale.length > 0;

  const openChat = (id: string, draftId?: string) => {
    void history.load(id).catch(() => {});
    router.push({ pathname: '/conversation/[id]', params: draftId ? { id, draftId } : { id } });
  };

  const clearAllStale = async () => {
    if (clearingStale || status !== 'online' || !stale.length) return;
    setClearingStale(true);
    try {
      await client.dismissStaleDrafts(randomUUID());
      await refresh();
    } catch (error) {
      reportError(error instanceof Error ? error.message : 'Could not clear outdated drafts.');
    } finally {
      setClearingStale(false);
    }
  };

  const renderDraftRow = ({ draft, conversation }: { draft: Draft; conversation: Conversation }) => (
    <View key={draft.id} style={{ gap: 10, paddingBottom: 16, borderBottomWidth: 1, borderColor: palette.border }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={'Open ' + conversation.name}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48 }}
        onPress={() => openChat(conversation.id, draft.id)}
      >
        <Avatar name={conversation.name} size={38}/>
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.semibold, fontSize: 16, color: palette.text }}>
          {conversation.name}
        </Text>
      </Pressable>
      <DraftCard draft={draft}/>
    </View>
  );

  return <Page title="Review">
    <CatchUp/>
    <OwnerTasks/>
    {!hasAny && <View style={{ paddingVertical: 24, gap: 6 }}>
      <Text style={{ fontFamily: fonts.semibold, fontSize: 16, color: palette.text }}>All caught up</Text>
      <Text style={{ fontFamily: fonts.regular, fontSize: 14, color: palette.muted }}>No drafts need review right now.</Text>
    </View>}

    {needsOwner.length > 0 && <View style={{ gap: 12 }}>
      <SectionHeader
        title="Needs you"
        count={needsOwner.length}
        subtitle="Conversations waiting for your input."
      />
      {needsOwner.map(renderDraftRow)}
    </View>}

    {(pending.length > 0 || localItems.length > 0) && <View style={{ gap: 12 }}>
      <SectionHeader
        title="Ready to send"
        count={pending.length + localItems.length}
        subtitle="AI suggestions and your unsent drafts."
      />
      {localItems.map(c => (
        <Pressable
          key={'local-' + c.id}
          accessibilityRole="button"
          accessibilityLabel={'Open draft for ' + c.name}
          onPress={() => openChat(c.id)}
          style={{ paddingVertical: 12, gap: 12, flexDirection: 'row', alignItems: 'center', minHeight: 68, borderBottomWidth: 1, borderColor: palette.border }}
        >
          <Avatar name={c.name} size={38}/>
          <View style={{ flex: 1, gap: 3 }}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.semibold, color: palette.text, fontSize: 16 }}>{c.name}</Text>
            <Text style={{ fontFamily: fonts.medium, color: palette.accent, fontSize: 13 }}>Your unsent draft</Text>
          </View>
        </Pressable>
      ))}
      {pending.map(renderDraftRow)}
    </View>}

    {stale.length > 0 && <View style={{ gap: 12 }}>
      <SectionHeader
        title="Outdated drafts"
        count={stale.length}
        subtitle="The conversation moved on before these drafts were sent."
        action={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={'Clear all outdated drafts (' + stale.length + ')'}
            disabled={clearingStale || status !== 'online'}
            onPress={() => { void clearAllStale(); }}
            style={state => ({
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: palette.border,
              backgroundColor: 'hovered' in state && Boolean(state.hovered) ? palette.border : palette.surface,
              opacity: clearingStale || status !== 'online' ? 0.5 : 1,
            })}
          >
            <Text style={{ fontFamily: fonts.semibold, fontSize: 13, color: palette.text }}>
              {clearingStale ? 'Clearing…' : `Clear all outdated (${stale.length})`}
            </Text>
          </Pressable>
        }
      />
      {stale.map(renderDraftRow)}
    </View>}
  </Page>;
}
