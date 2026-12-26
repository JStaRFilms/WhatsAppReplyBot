import { useEffect, useState } from 'react';

export function isForeground() {
  return typeof document==='undefined' || document.visibilityState==='visible' && document.hasFocus();
}
export function subscribeForegroundRecovery(refresh: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const online = () => { if (document.visibilityState === 'visible') refresh(); };
  const restored = (event: PageTransitionEvent) => { if (event.persisted) online(); };
  window.addEventListener('online', online);
  window.addEventListener('pageshow', restored);
  return () => {
    window.removeEventListener('online', online);
    window.removeEventListener('pageshow', restored);
  };
}

export function useForeground(onBackground?:()=>void) {
  const [visible,setVisible]=useState(isForeground);
  useEffect(()=>{
    const update=()=>{
      const active=isForeground();
      if(!active)onBackground?.();
      setVisible(active);
    };
    document.addEventListener('visibilitychange',update);
    window.addEventListener('focus',update);window.addEventListener('blur',update);
    update();
    return()=>{
      document.removeEventListener('visibilitychange',update);
      window.removeEventListener('focus',update);window.removeEventListener('blur',update);
    };
  },[onBackground]);
  return visible;
}
