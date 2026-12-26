import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

export function isForeground() {
  return AppState.currentState === 'active' || AppState.currentState === null;
}
export function subscribeForegroundRecovery(_refresh: () => void): () => void {
  return () => {};
}

export function useForeground(onBackground?:()=>void) {
  const [visible,setVisible]=useState(isForeground);
  useEffect(()=>{
    const update=()=>{
      const active=isForeground();
      if(!active)onBackground?.();
      setVisible(active);
    };
    const subscription=AppState.addEventListener('change',update);
    update();return()=>subscription.remove();
  },[onBackground]);
  return visible;
}
