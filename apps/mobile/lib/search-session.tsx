import { createContext, use, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, type View } from 'react-native';
import { useGlobalSearchParams, useNavigationContainerRef, usePathname, useRouter } from 'expo-router';
import type { HistoryPage, MessageSearchSource } from '@replybot/core/api';
import { MessageSearch } from '../components/message-search';
import { useApp } from './app-state';
import { randomUUID } from './uuid';
import { isForeground } from './foreground';
import type { HistoryCache } from './history-cache';

type Target = { source:MessageSearchSource; window:ReturnType<HistoryCache['searchWindow']> };
type Dialog = {
  origin:string; conversationId?:string | undefined; opener:View | null;
  target?:Target; failed?:boolean; destination?:string; nav?:string | undefined;
};
type Session = {
  enabled:boolean; covered:boolean; nav:string | string[] | undefined; selected:string | string[] | undefined; target:Target | undefined;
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
  const navigation=useNavigationContainerRef();
  const route=JSON.stringify([path,params]);
  const activeRoute=useRef(route);
  useLayoutEffect(()=>{activeRoute.current=route;},[route]);
  const selected=path.startsWith('/conversation/') ? params.id : undefined;
  const [dialog,setDialog]=useState<Dialog | null>(null);
  // A cancelled push may arrive after unrelated routes or another search. Keep only
  // its opaque identity for this account session, including browser forward visits.
  const cancelled=useRef(new Set<string>());
  const nav=params.nav;
  const returning=typeof nav==='string' && cancelled.current.has(nav);
  const abandon=(old:Dialog)=>{if(old.nav)cancelled.current.add(old.nav);};
  const live=useRef<Dialog | null>(null),revision=useRef(0);
  const generation=revision.current;
  // Invalidate timers and native measurement callbacks before React commits.
  const change=(next:Dialog | null)=>{revision.current++;live.current=next;setDialog(next);};
  const close=(restore:boolean)=>{
    const old=live.current;if(!old)return;
    change(null);
    abandon(old);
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
  const staged=dialog?.target;
  const target=staged && selected===staged.source.conversationId &&
    (dialog.nav ? nav===dialog.nav : route===dialog.origin) ? staged : undefined;
  useLayoutEffect(()=>{
    if(!returning)return;
    // An ordinary push or replace can run first. Never pop whichever chat is now on top.
    const root=navigation.getRootState();
    const stack=root.routes.find(r=>r.name==='__root')?.state ?? root;
    const cancelledRoute=stack.routes.find(r=>r.params && 'nav' in r.params && r.params.nav===nav);
    if(cancelledRoute)navigation.dispatch({type:'POP',source:cancelledRoute.key,target:stack.key,payload:{count:1}});
  },[returning,nav,navigation]);
  useLayoutEffect(()=>{
    if(!dialog || dialog!==live.current)return;
    if(!enabled || !isForeground()){close(false);return;}
    if(returning)return;
    if(target && !dialog.destination)dialog.destination=route;
    if((dialog.destination ?? dialog.origin)!==route)close(false);
  },[enabled,route,dialog,returning]);
  const fail=()=>{
    if(!dialog || live.current!==dialog)return;
    abandon(dialog);
    change({origin:dialog.origin,conversationId:dialog.conversationId,opener:dialog.opener,failed:true});
  };
  const failRef=useRef(fail);failRef.current=fail;
  useLayoutEffect(()=>{
    if(!staged)return;
    const timer=setTimeout(()=>{if(live.current===dialog)failRef.current();},5000);
    return()=>clearTimeout(timer);
  },[staged]);
  const open=(source:MessageSearchSource,page:HistoryPage)=>{
    if(!dialog || live.current!==dialog || staged || !enabled || !isForeground())return;
    if(route!==dialog.origin){fail();return;}
    const id=source.conversationId;
    if(dialog.conversationId && dialog.conversationId!==id || !snapshot?.conversations.some(c=>c.id===id)){fail();return;}
    try {
      const window=history.searchWindow(source,page);
      history.cancelPageReads(id);
      const nav=selected!==id ? randomUUID() : undefined;
      change({...dialog,target:{source,window},failed:false,nav});
      if(nav)router.push({pathname:'/conversation/[id]',params:{id,nav}});
    } catch {change({...dialog,failed:true});}
  };
  const confirm=(candidate:Target)=>{
    if(!enabled || !dialog || live.current!==dialog || !target || candidate!==target || activeRoute.current!==route || !isForeground())return false;
    try {history.commitSearch(candidate.source,candidate.window);}catch{fail();return false;}
    change(null);
    if(dialog.nav)router.setParams({nav:undefined});
    return true;
  };
  return <Context value={{enabled,selected,nav,covered:!!dialog || returning,target,current:()=>revision.current===generation && live.current===dialog,
    show:(opener,conversationId)=>{if(enabled && !live.current && isForeground())change({origin:route,opener,conversationId});},confirm}}>
    {children}
    {dialog && <MessageSearch conversationId={dialog.conversationId} onClose={()=>{if(live.current===dialog)close(true);}}
      onOpen={open} positioning={!!staged} openError={!!dialog.failed}/>}
  </Context>;
}
