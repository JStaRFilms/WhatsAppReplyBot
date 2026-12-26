import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Modal, Text, TextInput, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Page, Button, SecondaryHeader } from '../../components/ui';
import { useApp } from '../../lib/app-state';
import { WhatsAppConnection } from '../../components/whatsapp-connection';
import { ProfileControls } from '../../components/profile-controls';
import { AiUsage } from '../../components/ai-usage';
import { ReleaseSettings } from '../../components/release-settings';
import { chatFirstDark, fonts } from '../../lib/theme';
import { useWideLayout } from '../../lib/responsive';
export default function Settings() {
  const { palette:theme, dark, acceptedScope, themeChoice, setTheme, baseUrl, connect, publicAccess, status, pcStatus, profileNotice, hasSavedCredential, snapshot, perform, sessionKey, client } = useApp();
  const {settings}=useLocalSearchParams<{settings?:string}>();
  const desktop = useWideLayout() && !!acceptedScope;
  const ai = desktop && settings==='ai';
  const palette = desktop && dark ? chatFirstDark : theme;
  const [writingProfileOpen, setWritingProfileOpen] = useState(false);
  const closeWritingProfile = () => setWritingProfileOpen(false);
  const [modelBusy, setModelBusy] = useState(false); const modelLock = useRef(false);
  const [consentResult,setConsentResult]=useState<{client:typeof client;consent:boolean} | null>(null);
  const currentClient=useRef(client);currentClient.current=client;
  const modelConsent=consentResult && consentResult.client===client ? consentResult.consent : snapshot?.modelConsent;
  useEffect(()=>{if(consentResult && consentResult.client===client && snapshot?.modelConsent===consentResult.consent)setConsentResult(null);},[snapshot?.modelConsent,client,consentResult]);
  const changeModelConsent = async () => {
    if (modelLock.current || !snapshot) return; modelLock.current = true; setModelBusy(true);
    try {
      const result=await perform('/v1/model-consent', z.object({ consent: z.boolean() }), { consent: !modelConsent });
      if(result && currentClient.current===client)setConsentResult({client,consent:result.consent});
    }
    finally { modelLock.current = false; setModelBusy(false); }
  };
  const [url, setUrl] = useState(baseUrl); const [token, setToken] = useState('');
  useEffect(()=>setUrl(baseUrl),[baseUrl]);
  const sameAddress=url.trim().replace(/\/$/,'')===baseUrl;
  const connected=pcStatus==='authenticated' && sameAddress && !token.trim();
  const input = { color: palette.text, fontFamily: fonts.regular, fontSize: 15, backgroundColor: palette.surface,
    borderWidth: 1, borderColor: palette.border, borderRadius: 12, padding: 14 };
  const section = { gap: 12, paddingBottom: 20, borderBottomWidth: 1, borderColor: palette.border };
  const native=process.env.EXPO_OS!=='web';
  const [privateMode,setPrivateMode]=useState(false);
  useEffect(()=>{
    if(publicAccess && pcStatus==='authenticated')setPrivateMode(false);
  },[publicAccess,pcStatus]);
  const showLogin=!privateMode && (publicAccess || native) && pcStatus!=='authenticated';
  if (!acceptedScope && (showLogin || publicAccess && !privateMode)) return <Page hideServiceStrip>
    {publicAccess && (pcStatus==='authenticated' || (pcStatus==='offline' && !!profileNotice)) && <ProfileControls/>}
    <OwnerAccess/>
    {native && pcStatus!=='authenticated' && <Button secondary label="Advanced: private connection" onPress={()=>setPrivateMode(true)}/>}
  </Page>;
  return <Page title={desktop ? undefined : 'Settings'} colors={palette} hideServiceStrip={desktop && status==='online'}>
    {desktop && <View style={{gap:6,paddingTop:14,paddingBottom:6}}>
      <Text accessibilityRole="header" style={{fontFamily:fonts.bold,fontSize:24,color:palette.text}}>{ai ? 'AI instructions' : 'Account & connection'}</Text>
      <Text style={{fontFamily:fonts.regular,fontSize:14,color:palette.muted}}>{ai ? 'Choose what Otherme knows about you and how it should reply.' : 'Manage your linked WhatsApp account and the service that Otherme uses.'}</Text>
    </View>}
    {!ai && <>
    {desktop && <View style={section}><WhatsAppConnection/></View>}
    {publicAccess && !privateMode ? <OwnerAccess/> : <View style={section}><Text style={{ fontFamily: fonts.semibold, fontSize: 16, color: palette.text }}>Otherme service</Text>
    <TextInput accessibilityLabel="Service address" autoCapitalize="none" autoCorrect={false} value={url} onChangeText={setUrl} style={input}/>
    <TextInput accessibilityLabel="Service token" autoCapitalize="none" autoCorrect={false} secureTextEntry value={token} onChangeText={setToken}
      placeholder={hasSavedCredential && sameAddress?'Saved service token, leave blank to reuse':'Service token'} placeholderTextColor={palette.muted} style={input}/>
    <Button label={pcStatus==='connecting'?'Connecting…':connected?'Connected to Otherme':pcStatus==='auth-required'?'Update service connection':hasSavedCredential && sameAddress?'Reconnect to Otherme':'Connect to Otherme'}
      disabled={pcStatus==='connecting' || connected} onPress={() => { void connect(url, token || undefined).finally(()=>setToken('')); }}/>
    <Text selectable style={{ fontFamily: fonts.regular, fontSize: 13, lineHeight: 20, color: palette.muted }}>{pcStatus==='auth-required'?'The saved service token was not accepted. Check the address and token on the device running Otherme.':hasSavedCredential?'Otherme reuses the saved service token. Linking WhatsApp does not need it again.':'Enter the service address and token. Use trusted Wi-Fi for a local address, or connect to Tailscale for a private HTTPS address.'}</Text>
    </View>}
    {native && !acceptedScope && privateMode && <Button secondary label="Sign in with email" onPress={()=>setPrivateMode(false)}/>}
    {native && !publicAccess && hasSavedCredential && <OwnerAccess/>}
    <View style={section}><ProfileControls/></View>
    {!desktop && <View style={section}><WhatsAppConnection/></View>}
    </>}
    {(!desktop || ai) && <View style={section}><Text style={{ fontFamily: fonts.semibold, fontSize: 16, color: palette.text }}>Assistant and data</Text>
    <Text style={{ fontFamily: fonts.regular, fontSize: 14, lineHeight: 22, color: palette.muted }}>
      {snapshot?.model === 'openai/gpt-6-luna' ? 'GPT-6 Luna' : snapshot?.model === 'local-demo' ? 'Local preview' : 'Assistant status unavailable'}
    </Text>
    {snapshot?.model === 'openai/gpt-6-luna' && <>
      <Text style={{ fontFamily: fonts.regular, color: palette.muted, fontSize: 13, lineHeight: 20 }}>OpenRouter receives selected chat text, supported images and GIF frames, eligible incoming voice notes, your saved reply instructions and the eligible contact’s name. API charges apply.</Text>
      <Button label={modelBusy ? 'Applying…' : modelConsent ? 'Pause AI' : 'Enable AI'} secondary={modelConsent} disabled={modelBusy || status !== 'online'} onPress={() => { void changeModelConsent(); }}/>
    </>}
    </View>}
    {acceptedScope && (!desktop || ai) && <View style={section}><AiUsage key={'usage:'+sessionKey} colors={palette}/></View>}
    {!desktop && <Button label="Writing Profile" secondary onPress={()=>setWritingProfileOpen(true)}/>}
    <ReleaseSettings key={sessionKey} section={ai ? 'instructions' : 'names'} colors={ai ? palette : undefined}/>
    {!desktop && writingProfileOpen && <Modal animationType="slide" onRequestClose={closeWritingProfile}>
      <Page bottomInset hideServiceStrip header={<View style={{paddingHorizontal:16,borderBottomWidth:1,borderColor:palette.border}}>
        <SecondaryHeader title="Writing Profile" colors={palette} onBack={closeWritingProfile}/>
      </View>}>
        <ReleaseSettings key={sessionKey} section="instructions" showTitle={false}/>
      </Page>
    </Modal>}
    {ai && <View style={section}>
      <Text style={{fontFamily:fonts.semibold,fontSize:16,color:palette.text}}>Daily cap across chats</Text>
      <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>If the service has an account cap, automatic drafts stop for the day when it is reached.</Text>
    </View>}
    {!ai && <View style={section}><Text style={{ fontFamily: fonts.semibold, fontSize: 16, color: palette.text }}>Appearance</Text>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{(['system','light','dark'] as const).map(choice =>
      <Button key={choice} label={choice.charAt(0).toUpperCase()+choice.slice(1)} secondary={themeChoice !== choice} onPress={() => setTheme(choice)}/>)}</View></View>}
    {!ai && <View style={{ gap: 6, paddingVertical: 8 }}>
      <Text style={{ color: palette.text, fontFamily: fonts.semibold, fontSize: 16 }}>Otherme</Text>
      <Text style={{ color: palette.muted, fontFamily: fonts.regular, fontSize: 13 }}>By JStar Studios</Text>
      <Text selectable style={{ color: palette.muted, fontFamily: fonts.regular, fontSize: 13 }}>jstarstudios.com</Text>
    </View>}
  </Page>;
}

function OwnerAccess() {
  const {palette,publicAccess,pcStatus,signIn,signOut,clearError}=useApp();
  const [email,setEmail]=useState('');
  const [password,setPassword]=useState('');
  const [busy,setBusy]=useState(false);
  const [feedback,setFeedback]=useState('');
  const signedIn=publicAccess && pcStatus==='authenticated';
  const pending=busy || pcStatus==='connecting';
  const run=async(action:'login'|'logout'|'others')=>{
    if (pending) return;
    setBusy(true);setFeedback('');clearError();
    try {
      if (action==='login') await signIn(email,password);
      else {
        await signOut(action==='others');
        if (action==='others') setFeedback('Other public sessions have been signed out.');
      }
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : 'Could not reach Otherme. Try again.');
    } finally {setPassword('');setBusy(false);}
  };
  const input={color:palette.text,backgroundColor:palette.surface,borderColor:palette.border,borderWidth:1,
    fontSize:16,fontFamily:fonts.regular,padding:14,borderRadius:12};
  return <View style={{width:'100%',maxWidth:420,alignSelf:'center',gap:12,paddingVertical:signedIn?8:32}}>
    <Text accessibilityRole="header" style={{color:palette.text,fontFamily:fonts.semibold,fontSize:signedIn?16:24}}>
      {signedIn?'Otherme account':'Sign in to Otherme'}
    </Text>
    {signedIn ? <>
      <Button secondary label="Sign out" disabled={pending} onPress={()=>void run('logout')}/>
      <Button secondary label="Sign out other devices" disabled={pending} onPress={()=>void run('others')}/>
    </> : <>
      <Text style={{fontFamily:fonts.medium,color:palette.text}}>Email</Text>
      <TextInput accessibilityLabel="Email" value={email} onChangeText={setEmail} keyboardType="email-address"
        autoComplete="email" autoCorrect={false} autoCapitalize="none" style={input}/>
      <Text style={{fontFamily:fonts.medium,color:palette.text}}>Password</Text>
      <TextInput accessibilityLabel="Password" value={password} onChangeText={setPassword} secureTextEntry
        autoComplete="current-password" autoCapitalize="none" autoCorrect={false} style={input}
        onSubmitEditing={()=>{if(email.trim() && password)void run('login');}}/>
      <Button label={pending?'Signing in…':'Sign in'} disabled={pending || !email.trim() || !password} onPress={()=>void run('login')}/>
    </>}
    {!!feedback && <Text accessibilityLiveRegion="polite" style={{fontFamily:fonts.regular,color:palette.text}}>{feedback}</Text>}
  </View>;
}
