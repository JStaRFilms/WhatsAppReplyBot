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
  target?:Target; failed?:boolean; destination?:string; pushed?:boolean;
};
type Session = {
  enabled:boolean; covered:boolean; selected:string | string[] | undefined; target:Target | undefined;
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
  // A push or pop may still be queued after the modal and its private state are gone.
  const [leaving,setLeaving]=useState<{origin:string;id:string;destination?:string} | null>(null);
  const arriving=(id:string)=>selected===id && Object.keys(params).length===1;
  const abandon=(old:Dialog)=>{
    if(!old.pushed || !old.target)return;
    const id=old.target.source.conversationId;
    if(route===old.origin && !old.destination)setLeaving({origin:old.origin,id});
    else if(arriving(id) && route!==old.origin){
      setLeaving({origin:old.origin,id,destination:route});
      router.back();
    }
  };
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
  const target=dialog?.target;
  useLayoutEffect(()=>{
    if(leaving?.destination){
      if(route===leaving.origin)setLeaving(null);
    }else if(leaving && route!==leaving.origin){
      if(arriving(leaving.id)){
        setLeaving({...leaving,destination:route});
        router.back();
      }else setLeaving(null); // Another navigation superseded the queued push.
    }
    if(!dialog || dialog!==live.current)return;
    if(!enabled || !isForeground()){close(false);return;}
    if(leaving && arriving(leaving.id))return;
    if(target && arriving(target.source.conversationId) && !dialog.destination)dialog.destination=route;
    if((dialog.destination ?? dialog.origin)!==route)change(null);
  },[enabled,route,dialog,leaving]);
  const fail=()=>{
    if(!dialog || live.current!==dialog)return;
    abandon(dialog);
    change({origin:dialog.origin,conversationId:dialog.conversationId,opener:dialog.opener,failed:true});
  };
  const failRef=useRef(fail);failRef.current=fail;
  useLayoutEffect(()=>{
    if(!target)return;
    const timer=setTimeout(()=>{if(live.current===dialog)failRef.current();},5000);
    return()=>clearTimeout(timer);
  },[target]);
  const open=(source:MessageSearchSource,page:HistoryPage)=>{
    if(!dialog || live.current!==dialog || target || !enabled || !isForeground())return;
    if(route!==dialog.origin){fail();return;}
    const id=source.conversationId;
    if(dialog.conversationId && dialog.conversationId!==id || !snapshot?.conversations.some(c=>c.id===id)){fail();return;}
    try {
      const window=history.searchWindow(source,page);
      history.cancelPageReads(id);
      setLeaving(null);
      change({...dialog,target:{source,window},failed:false,pushed:selected!==id});
      if(selected!==id)router.push({pathname:'/conversation/[id]',params:{id}});
    } catch {change({...dialog,failed:true});}
  };
  const confirm=(candidate:Target)=>{
    if(!enabled || !dialog || live.current!==dialog || candidate!==target || selected!==candidate.source.conversationId || !isForeground())return false;
    try {history.commitSearch(candidate.source,candidate.window);}catch{fail();return false;}
    change(null);return true;
  };
  return <Context value={{enabled,selected,covered:!!dialog || !!leaving && arriving(leaving.id),target,current:()=>revision.current===generation && live.current===dialog,
    show:(opener,conversationId)=>{if(enabled && !live.current && isForeground())change({origin:route,opener,conversationId});},confirm}}>
    {children}
    {dialog && <MessageSearch conversationId={dialog.conversationId} onClose={()=>{if(live.current===dialog)close(true);}}
      onOpen={open} positioning={!!target} openError={!!dialog.failed}/>}
  </Context>;
}
