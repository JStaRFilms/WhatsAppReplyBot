import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Image } from 'expo-image';
import type { Message } from '@replybot/core/contracts';
import type { MediaHandle } from '../lib/media-cache';
import { useApp } from '../lib/app-state';
import { fonts } from '../lib/theme';
import image from '../assets/demo-image.png';
import sticker from '../assets/demo-sticker.webp';
import gif from '../assets/demo-clock.gif';

const fixtures={image,sticker,gif};
const idle=()=>()=>{};
const invalid=()=>false;
export function MediaAttachment({message,visible=false,retainPreview=false,onOpen}:{message:Message;visible?:boolean;retainPreview?:boolean;onOpen?:(message:Message)=>void}) {
  const {client,palette,clock,mediaCache,discovery}=useApp();
  const media=message.media,identity=JSON.stringify([message.conversationId,message.id,message.transportId]);
  const [lease,setLease]=useState<{client:typeof client;identity:string;handle:MediaHandle} | null>(null);
  const handle=lease?.client===client && lease.identity===identity?lease.handle:undefined;
  const valid=useSyncExternalStore(handle?.subscribe ?? idle,handle?.getSnapshot ?? invalid,invalid);
  const [legacy,setLegacy]=useState<{client:typeof client;identity:string;uri:string} | null>(null);
  // A pending layout can keep an existing preview, never start a new one.
  const showPreview=visible || retainPreview && (valid || legacy?.client===client && legacy?.identity===identity);
  const [failed,setFailed]=useState(false),[attempt,setAttempt]=useState(0),[expired,setExpired]=useState(false);
  const supported=!!media && ['image','sticker','animated_sticker','gif','video'].includes(media.kind);
  const allowed=supported && !media?.viewOnce && media?.access!=='expired' && !expired
    && (media?.expiresAt===null || (media?.expiresAt ?? 0)>clock.now());
  const privateCache=discovery?.capabilities?.privateMediaCache===true;
  const committed=useRef<MediaHandle | undefined>(undefined);
  useLayoutEffect(()=>{committed.current=handle;return()=>{committed.current=undefined;handle?.release();};},[handle]);
  useLayoutEffect(()=>{if(handle && !valid)handle.release();},[handle,valid]);
  useEffect(()=>{
    setLease(null);setLegacy(null);setFailed(false);
    if(!allowed){if(media && privateCache && (media.viewOnce || media.access==='expired' || expired || media.expiresAt!==null && media.expiresAt<=clock.now()))mediaCache.invalidate(message);return;}
    if(!showPreview || media?.fixture || media?.kind==='video')return;
    const controller=new AbortController();let active=true,acquired:MediaHandle | undefined;
    if(privateCache){
      void mediaCache.acquire(message,'preview','thumbnail',controller.signal).then(handle=>{
        if(active && !controller.signal.aborted){acquired=handle;setLease({client,identity,handle});}else handle.release();
      }).catch(()=>{if(active)setFailed(true);});
    }else void client.media(message.conversationId,message.id,controller.signal).then(uri=>{if(active)setLegacy({client,identity,uri});}).catch(()=>{if(active)setFailed(true);});
    return()=>{active=false;controller.abort();
      // Layout cleanup owns committed leases. A discarded state update never
      // reaches that cleanup, so the acquiring effect still owns its handle.
      if(acquired && acquired!==committed.current)acquired.release();
    };
  },[client,mediaCache,identity,media?.kind,media?.viewOnce,media?.access,media?.fixture,media?.expiresAt,attempt,showPreview,privateCache,allowed]);
  useEffect(()=>{
    setExpired(false);if(media?.expiresAt===null || media?.expiresAt===undefined)return;
    const expiresAt=media.expiresAt;let timer:ReturnType<typeof setTimeout> | undefined;
    const expire=()=>{const remaining=expiresAt-clock.now();if(remaining<=0){setExpired(true);setLegacy(null);if(privateCache)mediaCache.invalidate(message);}
      else timer=setTimeout(expire,Math.min(remaining,2147483647));};
    expire();return()=>clearTimeout(timer);
  },[clock,mediaCache,media?.expiresAt,message.id,privateCache]);
  if(!media)return null;
  if(!allowed)return <Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:13,marginBottom:6}}>{media.viewOnce ? 'View-once media is not retained' : !supported ? media.kind+' attachment. Viewing unavailable.' : 'Media unavailable'}</Text>;
  if(media.kind==='video')return privateCache ? <Pressable accessibilityRole="button" accessibilityLabel="Open video" onPress={()=>onOpen?.(message)}
    style={{minHeight:48,paddingVertical:10,paddingHorizontal:12,marginBottom:6}}><Text style={{color:palette.accent,fontFamily:fonts.semibold}}>Open video</Text></Pressable>
    : <Text style={{color:palette.muted}}>Video viewing unavailable.</Text>;
  const fixture=media.fixture ? fixtures[media.fixture] : undefined;
  const uri=showPreview && valid ? handle?.uri : showPreview && legacy?.client===client && legacy.identity===identity ? legacy.uri : undefined;
  const isSticker=media.kind==='sticker' || media.kind==='animated_sticker';
  const photo=media.kind==='image';
  const ratio=media.width && media.height ? media.width/media.height : 0.85;
  const size={width:isSticker ? 144 : photo ? 270 : 220,maxWidth:'100%' as const,
    aspectRatio:isSticker ? 1 : photo ? Math.max(0.75,Math.min(1.9,ratio)) : 220/160};
  return <View style={{...size,justifyContent:'center',alignItems:'center'}}>
    {uri || fixture ? <Pressable accessibilityRole="button" accessibilityLabel={privateCache && !fixture?'Open '+media.kind:'Photo preview only'}
      style={{width:'100%',height:'100%'}} disabled={!privateCache || !!fixture} onPress={()=>onOpen?.(message)}>
      <Image accessibilityLabel={media.kind+' attachment'} source={fixture ?? {uri:uri ?? ''}} contentFit={photo && privateCache && !fixture ? 'cover' : 'contain'} autoplay cachePolicy="none"
        style={{width:'100%',height:'100%',borderRadius:isSticker ? 0 : 12}}/>
    </Pressable> : failed || handle && !valid ? <Pressable accessibilityRole="button" accessibilityLabel="Retry attachment" onPress={()=>setAttempt(n=>n+1)} style={{minHeight:48,padding:18}}><Text style={{color:palette.muted,fontFamily:fonts.regular,fontSize:13}}>Media unavailable. Tap to retry.</Text></Pressable>
      : visible ? <ActivityIndicator accessibilityLabel="Loading attachment" color={palette.accent}/> : <Text style={{color:palette.muted,fontSize:12}}>{isSticker ? 'Sticker' : 'Photo preview'}</Text>}
  </View>;
}
