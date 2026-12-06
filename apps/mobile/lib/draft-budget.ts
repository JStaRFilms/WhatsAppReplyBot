import { useEffect, useState } from 'react';
import type { Conversation } from '@replybot/core/contracts';
import { DraftBudget } from '@replybot/core/api';
import { useApp } from './app-state';
import { useClientNow } from './client-clock';

export function useDraftBudget(conversation: Conversation | undefined, enabled: boolean, drafting: boolean) {
  const {client,status,clock,snapshot}=useApp();
  const [read,setRead] = useState<{client:typeof client;id:string;budget:DraftBudget} | null>(null);
  const now = useClientNow(clock,enabled && read!==null);
  const id = conversation?.id;
  const budgetTick = Math.floor((snapshot?.serverTime ?? 0)/15_000);
  useEffect(()=>{
    if (!id || !enabled || status!=='online' || drafting) return;
    const abort = new AbortController();
    void client.request('/v1/conversations/'+encodeURIComponent(id)+'/draft-budget',DraftBudget,undefined,abort.signal)
      .then(result=>{if(!abort.signal.aborted)setRead({client,id,budget:result});}).catch(()=>{});
    return ()=>abort.abort();
  },[client,id,conversation?.workflowVersion,enabled,status,budgetTick,drafting]);
  return read && read.client===client && read.id===id && read.budget.resetsAt>now ? read.budget : null;
}
