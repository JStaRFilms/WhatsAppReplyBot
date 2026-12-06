import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useGlobalSearchParams, usePathname, useRouter } from 'expo-router';
import { Bot, MessageCircle, Settings, Sparkles } from 'lucide-react-native';
import Svg, { Rect } from 'react-native-svg';
import { useApp } from '../lib/app-state';
import { useWideLayout } from '../lib/responsive';
import { chatFirstDark, fonts } from '../lib/theme';
import { Avatar } from './avatar';
import { ChatList } from './chat-list';

const destinations = [
  { label: 'Chats', href: '/(tabs)' as const, path: '/', Icon: MessageCircle },
  { label: 'Review', href: '/(tabs)/review' as const, path: '/review', Icon: Sparkles },
  { label: 'Assistant', href: '/(tabs)/assistant' as const, path: '/assistant', Icon: Bot },
  { label: 'Settings', href: '/(tabs)/settings' as const, path: '/settings', Icon: Settings },
];

export function DesktopShell({ children }: { children: ReactNode }) {
  const wide = useWideLayout();
  const pathname = usePathname();
  const { from, settings } = useGlobalSearchParams<{from?:string;settings?:string}>();
  const router = useRouter();
  const { palette: theme, dark, snapshot, discovery } = useApp();
  const palette = wide && dark ? chatFirstDark : theme;
  const selectedId = pathname.startsWith('/conversation/') ? decodeURIComponent(pathname.slice('/conversation/'.length)) : undefined;
  const section = pathname === '/review' || selectedId && from === 'review' ? '/review' : selectedId ? '/' : pathname;
  const reviewCount = new Set(snapshot?.drafts.filter(d=>d.state==='pending' || d.state==='needs_owner' || d.state==='stale' && d.reviewHold).map(d=>
    snapshot.historyGroups?.find(group=>group.memberIds.includes(d.conversationId))?.id ?? d.conversationId)).size;
  const renderDestination = ({ label, href, path, Icon }: (typeof destinations)[number]) => {
    const selected = section === path;
    return <Pressable key={label} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }}
      onPress={() => router.navigate(href)} style={{ width:40, height:40, alignItems:'center', justifyContent:'center', borderRadius:8,
        backgroundColor:selected ? palette.accentSoft : 'transparent' }}>
      <Icon size={19} color={selected ? palette.accent : palette.muted} strokeWidth={1.8}/>
      {path==='/review' && reviewCount>0 && <View style={{position:'absolute',top:-2,right:-3,minWidth:16,height:16,borderRadius:8,
        backgroundColor:palette.accent,alignItems:'center',justifyContent:'center',paddingHorizontal:3}}>
        <Text style={{color:palette.accentText,fontFamily:fonts.bold,fontSize:10}}>{reviewCount}</Text>
      </View>}
    </Pressable>;
  };
  return <View testID={wide ? 'desktop-shell' : undefined} style={{ flex:1, flexDirection:'row', backgroundColor:palette.background }}>
    {wide && <View accessibilityLabel="Main navigation" style={{ width:62, paddingVertical:12, gap:12, alignItems:'center',
      borderRightWidth:1, borderColor:palette.border, backgroundColor:palette.surface }}>
      <View accessibilityLabel="Otherme" style={{width:40,height:45,alignItems:'center',justifyContent:'center'}}>
        <Svg width={26} height={26} viewBox="0 0 26 26" fill="none" stroke={palette.accent} strokeWidth={1.7}>
          <Rect x={3.5} y={6.5} width={13} height={14} rx={4} transform="rotate(-8 10 13.5)"/>
          <Rect x={10} y={4.5} width={13} height={14} rx={4} transform="rotate(8 16.5 11.5)"/>
        </Svg>
      </View>
      {destinations.slice(0,3).map(renderDestination)}
      <View style={{flex:1}}/>
      {destinations.slice(3).map(renderDestination)}
      {discovery?.label && <Avatar name={discovery.label} size={36}/>}
    </View>}
    {wide && (section==='/' || section==='/review') && <View testID="desktop-inbox" style={{ width:350, borderRightWidth:1, borderColor:palette.border }}>
      <ChatList key={section} active wide selectedId={selectedId} review={section==='/review'}/>
    </View>}
    {wide && section==='/settings' && <View style={{width:350,borderRightWidth:1,borderColor:palette.border,backgroundColor:palette.surface,padding:14,gap:8}}>
      <Text accessibilityRole="header" style={{color:palette.text,fontFamily:fonts.bold,fontSize:22,marginVertical:6}}>Settings</Text>
      {([{id:'account',label:'Account & connection'},{id:'ai',label:'AI instructions'}] as const).map(({id,label})=>{
        const selected = (settings ?? 'account')===id;
        return <Pressable key={id} accessibilityRole="button" accessibilityState={{selected}} onPress={()=>router.setParams({settings:id})}
          style={{padding:13,borderRadius:8,backgroundColor:selected ? palette.accentSoft : 'transparent'}}>
          <Text style={{color:selected ? palette.accent : palette.text,fontFamily:fonts.semibold,fontSize:14}}>{label}</Text>
        </Pressable>;
      })}
    </View>}
    <View key="detail" testID="desktop-detail" style={{ flex:1, minWidth:0 }}>{children}</View>
  </View>;
}
