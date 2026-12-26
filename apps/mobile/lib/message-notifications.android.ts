import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useRouter } from 'expo-router';
import * as Notifications from 'expo-notifications';
import { z } from 'zod';
import { ApiError } from './api';
import { useApp } from './app-state';

const route='/v1/android/notifications';
const target=z.object({conversationId:z.string().min(1)});

Notifications.setNotificationHandler({
  handleNotification:async()=>({
    shouldPlaySound:true,shouldSetBadge:false,shouldShowBanner:true,shouldShowList:true,
  }),
});

export function useMessageNotifications() {
  const {client,publicAccess,status,reportError,refresh}=useApp();
  const router=useRouter();
  const online=status==='online';
  const prompted=useRef(false);
  const lastTap=useRef<string|null>(null);
  useEffect(()=>{
    if (!publicAccess || !online || !client.scope) return;
    let active=true;
    let opening:string | null=null;
    const register=async(prompt:boolean,rotated?:string)=>{
      await Notifications.setNotificationChannelAsync('messages',{
        name:'Messages',importance:Notifications.AndroidImportance.HIGH,sound:'default',
      });
      let permission=await Notifications.getPermissionsAsync();
      if (active && prompt && !prompted.current && !permission.granted && permission.canAskAgain) {
        prompted.current=true;
        permission=await Notifications.requestPermissionsAsync();
      }
      if (!active) return;
      const token=permission.granted ? rotated ?? (await Notifications.getDevicePushTokenAsync()).data : null;
      if (active) await client.request(route,z.object({ok:z.literal(true)}),{token});
    };
    const sync=(prompt:boolean,rotated?:string)=>void register(prompt,rotated).catch(()=>{
      if (active) reportError('Message alerts could not be set up. Reopen Otherme to try again.');
    });
    sync(true);
    const foreground=AppState.addEventListener('change',state=>{if(state==='active') sync(false);});
    const rotation=Notifications.addPushTokenListener(token=>{if(token.type==='android') sync(false,token.data);});
    const received=Notifications.addNotificationReceivedListener(()=>{void refresh();});
    const alertId=(response:Notifications.NotificationResponse)=>{
      const {content,trigger}=response.notification.request;
      return content.data?.alertId ?? (trigger && 'remoteMessage' in trigger ? trigger.remoteMessage?.data.alertId : undefined);
    };
    const handled=(id:string)=>{
      lastTap.current=id;
      const saved=Notifications.getLastNotificationResponse();
      if(saved && alertId(saved)===id)Notifications.clearLastNotificationResponse();
    };
    const open=async(response:Notifications.NotificationResponse)=>{
      const id=alertId(response);
      if (typeof id!=='string' || !z.uuid().safeParse(id).success || id===lastTap.current || id===opening) return;
      opening=id;
      try {
        const {conversationId}=await client.request(route+'/'+id,target);
        if (!active || opening!==id) return;
        router.push({pathname:'/conversation/[id]',params:{id:conversationId}});
        handled(id);
      } catch (error) {
        if (!active || opening!==id) return;
        if (error instanceof ApiError && error.code==='notification_expired') {
          handled(id);
        }
        reportError('Open Chats to find this message.');
      } finally {
        if (opening===id) opening=null;
      }
    };
    const tapped=Notifications.addNotificationResponseReceivedListener(response=>{void open(response);});
    const initial=Notifications.getLastNotificationResponse();
    if (initial) void open(initial);
    return ()=>{active=false;foreground.remove();rotation.remove();received.remove();tapped.remove();};
  },[client,publicAccess,online,router,refresh]);
}
