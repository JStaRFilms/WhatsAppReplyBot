import { createContext, use, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, type View } from 'react-native';
import { useGlobalSearchParams, usePathname, useRouter } from 'expo-router';
import type { HistoryPage, MessageSearchSource } from '@replybot/core/api';
import { MessageSearch } from '../components/message-search';
import { useApp } from './app-state';
import { isForeground } from './foreground';
import type { HistoryCache } from './history-cache';

type Target = { source:MessageSearchSource; window:ReturnType<HistoryCache['searchWindow']> };
type Dialog = {
  origin:string; conversationId?:string | undefined; opener:View | null;
  target?:Target; failed?:boolean; destination?:string; returningFrom?:string;
};
type Session = {
  enabled:boolean; covered:boolean; target:Target | undefined;
  current:()=>boolean;
  show:(opener:View | null,conversationId?:string)=>void;
  confirm:(target:Target)=>boolean;
};
const Context=createContext<Session | null>(null);
export function useSearchSession() { return use(Context); }

// Mounted inside the account-keyed navigation tree, above both desktop panes.
export function SearchSession({children}:{children:ReactNode}) {
  const {history,discovery,snapshot}=useApp();
  const enabled=!!(snapshot && discovery?.capabilities?.historyPaging && discovery.capabilities.messageSearch);
  const router=useRouter(),path=usePathname(),params=useGlobalSearchParams();
  const route=JSON.stringify([path,params]);
  const selected=path.startsWith('/conversation/') ? params.id : undefined;
  const [dialog,setDialog]=useState<Dialog | null>(null);
  const [leaving,setLeaving]=useState<string | null>(null);
  useLayoutEffect(()=>{if(leaving && route!==leaving)setLeaving(null);},[route,leaving]);
  const live=useRef<Dialog | null>(null),revision=useRef(0);
  const generation=revision.current;
  // Invalidate timers and native measurement callbacks before React commits.
  const change=(next:Dialog | null)=>{revision.current++;live.current=next;setDialog(next);};
  const close=(restore:boolean)=>{
    const old=live.current;if(!old)return;
    change(null);
    if(old.target && old.origin!==route && selected===old.target.source.conversationId){
      // A pop can be asynchronous. Never let the abandoned destination fetch its tail.
      setLeaving(route);router.back();
    }
    if(restore){
      const closed=revision.current;
      requestAnimationFrame(()=>{if(revision.current===closed && isForeground())old.opener?.focus();});
    }
  };
  const closeRef=useRef(close);closeRef.current=close;
  useLayoutEffect(()=>{
    const dismiss=()=>closeRef.current(false);
    const listener=AppState.addEventListener('change',state=>{if(state!=='active')dismiss();});
    const escape=(event:KeyboardEvent)=>{
      if(event.key==='Escape' && live.current){event.preventDefault();closeRef.current(true);}
    };
    if(process.env.EXPO_OS==='web' && typeof window!=='undefined'){
      window.addEventListener('blur',dismiss);
      window.addEventListener('keydown',escape);
    }
    return()=>{
      listener.remove();
      if(process.env.EXPO_OS==='web' && typeof window!=='undefined'){
        window.removeEventListener('blur',dismiss);
        window.removeEventListener('keydown',escape);
      }
      live.current=null;
    };
  },[]);
  const target=dialog?.target;
  useLayoutEffect(()=>{
    if(!dialog || dialog!==live.current)return;
    if(!enabled || !isForeground()){close(false);return;}
    if(dialog.origin===route)delete dialog.returningFrom;
    if(dialog.returningFrom===route)return;
    if(target && selected===target.source.conversationId && !dialog.destination)dialog.destination=route;
    if((dialog.destination ?? dialog.origin)!==route)change(null);
  },[enabled,route,dialog]);
  const fail=()=>{
    if(!dialog || live.current!==dialog)return;
    if(target && dialog.origin!==route && selected===target.source.conversationId)router.back();
    change({origin:dialog.origin,conversationId:dialog.conversationId,opener:dialog.opener,failed:true,returningFrom:route});
  };
  const failRef=useRef(fail);failRef.current=fail;
  useLayoutEffect(()=>{
    if(!target)return;
    const timer=setTimeout(()=>{if(live.current===dialog)failRef.current();},5000);
    return()=>clearTimeout(timer);
  },[target]);
  const open=(source:MessageSearchSource,page:HistoryPage)=>{
    if(!dialog || live.current!==dialog || target || !isForeground())return;
    const id=source.conversationId;
    if(dialog.conversationId && dialog.conversationId!==id || !snapshot?.conversations.some(c=>c.id===id)){fail();return;}
    try {
      const window=history.searchWindow(source,page);
      history.cancelPageReads(id);
      change({...dialog,target:{source,window},failed:false});
      if(selected!==id)router.push({pathname:'/conversation/[id]',params:{id}});
    } catch {change({...dialog,failed:true});}
  };
  const confirm=(candidate:Target)=>{
    if(!enabled || !dialog || live.current!==dialog || candidate!==target || selected!==candidate.source.conversationId || !isForeground())return false;
    try {history.commitSearch(candidate.source,candidate.window);}catch{fail();return false;}
    change(null);return true;
  };
  return <Context value={{enabled,covered:!!dialog || leaving===route,target,current:()=>revision.current===generation && live.current===dialog,
    show:(opener,conversationId)=>{if(enabled && !live.current && isForeground())change({origin:route,opener,conversationId});},confirm}}>
    {children}
    {dialog && <MessageSearch conversationId={dialog.conversationId} onClose={()=>{if(live.current===dialog)close(true);}}
      onOpen={open} positioning={!!target} openError={!!dialog.failed}/>}
  </Context>;
}
