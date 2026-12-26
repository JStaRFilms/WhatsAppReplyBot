import { View, useWindowDimensions } from 'react-native';
import { Stack } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import Settings from './(tabs)/settings';
import { StatusBar } from 'expo-status-bar';
import { FontDisplay, useFonts } from 'expo-font';
import { Inter_400Regular } from '@expo-google-fonts/inter/400Regular';
import { Inter_500Medium } from '@expo-google-fonts/inter/500Medium';
import { Inter_600SemiBold } from '@expo-google-fonts/inter/600SemiBold';
import { Inter_700Bold } from '@expo-google-fonts/inter/700Bold';
import { AppProvider, useApp } from '../lib/app-state';
import { LocalDraftProvider } from '../lib/local-drafts';
import { useMessageNotifications } from '../lib/message-notifications';
import { SearchSession } from '../lib/search-session';
import { DesktopShell } from '../components/desktop-shell';
export const unstable_settings = { initialRouteName: '(tabs)' };
const web = process.env.EXPO_OS === 'web';
const inter = { Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold };
const fontSources = web ? Object.fromEntries(Object.entries(inter).map(([name, asset]) =>
  [name, { uri: asset, display: FontDisplay.SWAP }])) : inter;

function Navigation() {
  useMessageNotifications();
  const { palette, dark } = useApp();
  return <SafeAreaView edges={['top','left','right']} style={{ flex: 1, backgroundColor: palette.background }}>
    <StatusBar style={dark ? 'light' : 'dark'}/>
    <SearchSession><DesktopShell><Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: palette.background } }}>
      <Stack.Screen name="(tabs)"/><Stack.Screen name="conversation/[id]"/>
    </Stack></DesktopShell></SearchSession>
  </SafeAreaView>;
}
function SessionNavigation() {
  const { acceptedScope, sessionKey, dark, palette } = useApp();
  if (!acceptedScope) return <SafeAreaView key={sessionKey} style={{ flex: 1, backgroundColor: palette.background }}><StatusBar style={dark ? 'light' : 'dark'}/><Settings/></SafeAreaView>;
  return <LocalDraftProvider key={sessionKey}><Navigation key={sessionKey}/></LocalDraftProvider>;
}
export default function Root() {
  const { height } = useWindowDimensions();
  const [loaded, error] = useFonts(fontSources);
  if (!web && !loaded && !error) return null;
  return <AppProvider><View style={{ flex: 1, minHeight: 0, maxHeight: web ? height : undefined }}><SessionNavigation/></View></AppProvider>;
}
