import { createHash } from 'node:crypto';
import { Draft, AiSpendingError, DomainError, addReplyMemories, aiAccess, CONTEXT_COMPACTION_THRESHOLD, inPermittedHours, requiredContextMessageIds, type AudioTranscript, type Action, type ModelContext, type Workflow } from '@replybot/core';
import { ConversationSummary, type DraftBudget } from '@replybot/core/api';
import { demoReply } from './demo-model.ts';
import type { VisualFrame } from './media.ts';
import { readableAudio, type AudioService, type Transcriber } from './audio.ts';
import { planCompaction, type SummaryInput } from './context-compaction.ts';
export interface RemoteModel { generate:(context:ModelContext,visuals:VisualFrame[],conversationId:string)=>Promise<Action>; summarize?:(input:SummaryInput,conversationId:string)=>Promise<string>; transcribe?:Transcriber['transcribe']; asrProvenance?:Transcriber['asrProvenance'] }
const dayMs = 86_400_000;
type DraftSource = 'owner' | 'background' | 'auto_reply';

export function draftBudget(flow: Workflow, memberIds: string[], at: number, accountBackgroundLimit: number | null): DraftBudget {
  const day = Math.floor(at / dayMs);
  return { ...flow.store.draftUsage(flow.accountId,memberIds,day), automaticLimit:5, totalLimit:10,
    resetsAt:(day+1)*dayMs, accountBackgroundLimit };
}

export function draftGenerator(flow:Workflow,remote?:RemoteModel,media?:{visuals:(context:ModelContext)=>Promise<VisualFrame[]>},audio?:AudioService,now=Date.now,
  accountBackgroundLimit: number | null = null) {
  const active=new Map<string,{hash:string;result:Promise<Draft>}>();
  const generations=new Map<string,{autoReply:boolean;result:Promise<Draft>}>();
  return async(conversationId:string,requestId:string,source:DraftSource='owner'):Promise<Draft>=>{
    const payloadHash=createHash('sha256').update(JSON.stringify({operation:'model-draft',conversationId,...(source==='owner'?{}:{source})})).digest('hex');
    const store=flow.store, accountId=flow.accountId;
    const currentDraft=(draft:Draft)=>{
      if ((draft.guidanceGeneration ?? 0)!==store.guidance.generation(accountId,conversationId)) throw new DomainError('stale_workflow');
      return draft;
    };
    const saved=flow.store.request(flow.accountId,requestId);
    if(saved){if(saved.hash!==payloadHash)throw new DomainError('request_id_conflict');return currentDraft(Draft.parse(saved.result));}
    const running=active.get(requestId);
    if(running){if(running.hash!==payloadHash)throw new DomainError('request_id_conflict');return currentDraft(await running.result);}
    const result=(async()=>{
      flow.assertFreshAction(conversationId);
      const c=flow.effectiveConversation(conversationId);
      const guidanceGeneration=store.guidance.generation(accountId,conversationId);
      const sourceEpoch=store.contextSourceEpoch(accountId,conversationId,now());
      const {id:groupId,revision:historyRevision,memberIds}=store.historyGroup(accountId,conversationId);
      if(c.control==='manual' || !aiAccess(c,flow.accountId) || !inPermittedHours(c,now()))throw new DomainError('ai_access_denied',403);
      if(flow.groupUnknown(conversationId))throw new DomainError('delivery_unknown');
      if(remote && !flow.store.modelConsent(flow.accountId))throw new DomainError('model_consent_required',403);
      const ownerInstructions=flow.store.ownerInstructions(flow.accountId);
      const nameRevision=c.nameRevision ?? 0;
      const review=flow.store.reviewDrafts(flow.accountId,memberIds);
      const existing=review.findLast(d=>d.conversationId===conversationId && d.state==='pending' && d.workflowVersion===c.workflowVersion
        && (d.guidanceGeneration ?? 0)===guidanceGeneration && d.policyVersion===c.policyVersion && (d.sourceEpoch===undefined || d.sourceEpoch===sourceEpoch));
      if (source==='owner' && existing) { flow.store.saveRequest(flow.accountId,requestId,payloadHash,existing); return existing; }
      if ((source==='background' && review.length) || (source==='auto_reply' && review.some(d=>d.state==='pending')))
        throw new DomainError('draft_awaiting_review');
      // Only the canonical conversation can generate. Share the reply and any compaction for this revision.
      const key=JSON.stringify([accountId,groupId,historyRevision,c.workflowVersion,c.policyVersion,sourceEpoch,ownerInstructions.revision,nameRevision,guidanceGeneration]);
      const runningTurn=generations.get(key);
      const autoReply=source==='auto_reply';
      if (runningTurn && runningTurn.autoReply!==autoReply) throw new DomainError('draft_generation_in_progress');
      let job=runningTurn?.result;
      if(!job){
        let inputs=store.contextMessages(accountId,groupId,now());
        const replyContext=(transcripts:ReadonlyMap<string,AudioTranscript>,measureOnly=false,candidate=inputs)=>
          flow.context(conversationId,transcripts,{inputs:candidate,measureOnly,reply:!!remote});
        const context=replyContext(new Map(),!!remote?.summarize);
        const trigger=context.messages.findLast(m=>m.direction==='inbound');
        if (!trigger) throw new DomainError('no_inbound_message',422);
        const draftOptions={replaceReview:true,triggerMessageId:trigger.id,guidanceGeneration} as const;
        job=(async()=>{
          const guard=()=>{
            const current=flow.effectiveConversation(conversationId);
            if(flow.groupUnknown(conversationId))throw new DomainError('delivery_unknown');
            if(!aiAccess(current,flow.accountId) || current.control==='manual' || !inPermittedHours(current,now()))throw new DomainError('ai_access_denied',403);
            if(remote && !flow.store.modelConsent(flow.accountId))throw new DomainError('model_consent_revoked',403);
            if(now()>=inputs.validUntil || store.contextSourceEpoch(accountId,conversationId,now())!==sourceEpoch
              || store.historyGroup(accountId,conversationId).revision!==historyRevision
              || store.guidance.generation(accountId,groupId)!==guidanceGeneration
              || current.workflowVersion!==c.workflowVersion || current.policyVersion!==c.policyVersion
              || store.ownerInstructions(accountId).revision!==ownerInstructions.revision || (current.nameRevision ?? 0)!==nameRevision)throw new DomainError('stale_workflow');
          };
          guard();
          // Avoid charging a draft attempt for an already blocked account. Dispatch checks again.
          if(remote)store.assertAiSpending(accountId,now());
          if (!autoReply) flow.store.transaction(()=>{
            const at=now();
            const budget=draftBudget(flow,memberIds,at,accountBackgroundLimit);
            const background=source==='background';
            if (budget.attempts >= (background ? budget.automaticLimit : budget.totalLimit))
              throw new DomainError('contact_draft_limit',429);
            if (background && accountBackgroundLimit!==null && budget.accountBackgroundAttempts>=accountBackgroundLimit)
              throw new DomainError('account_draft_limit',429);
            // Charge before transcription or generation. Provider failures can still cost money.
            flow.store.recordDraftAttempt(flow.accountId,conversationId,Math.floor(at/dayMs),background);
          });
          const transcripts=new Map<string,AudioTranscript>();
          const audioFailures=new Map<string,string>();
          const initialRequired=requiredContextMessageIds(context.messages);
          const readableAudios=context.messages.filter(m=>readableAudio(m,now()));
          const selectedAudioIds=new Set<string>();
          for(const message of readableAudios)if(initialRequired.has(message.id))selectedAudioIds.add(message.id);
          for(const message of [...readableAudios].reverse())if(selectedAudioIds.size<4)selectedAudioIds.add(message.id);
          const audioTargets=readableAudios.filter(m=>selectedAudioIds.has(m.id));
          if(remote?.transcribe && audio)for(const message of audioTargets) {
            guard();
            try{transcripts.set(message.id,await audio.transcript(message,{transcribe:remote.transcribe,...(remote.asrProvenance ? {asrProvenance:remote.asrProvenance} : {})},guard));}
            catch(error){guard();if(error instanceof AiSpendingError)throw error;audioFailures.set(message.id,error instanceof DomainError ? error.code : 'transcription_unknown');}
          }
          guard();
          for(const message of context.messages)if(transcripts.has(message.id)){
            try{audio?.check(message);}catch{transcripts.delete(message.id);}
          }
          const measured=remote?.summarize ? replyContext(transcripts,true) : undefined;
          if (remote?.summarize && measured && measured.worstCaseTextTokens >= CONTEXT_COMPACTION_THRESHOLD) {
            const batch=planCompaction(inputs,measured,candidate=>replyContext(transcripts,true,candidate).worstCaseTextTokens);
            if (batch) {
              guard();
              let text:string|undefined;
              try { text=ConversationSummary.shape.text.parse(await remote.summarize(batch,conversationId)); }
              catch(error) { if(error instanceof AiSpendingError)throw error; /* Otherwise try the full context. */ }
              guard();
              if (text !== undefined) {
                store.saveContextSummary(accountId,groupId,now(),inputs.summary?.revision ?? null,text,batch.messages.map(m=>m.id));
                inputs=store.contextMessages(accountId,groupId,now(),false);
              }
            }
          }
          const prepared=replyContext(transcripts);
          const required=requiredContextMessageIds(prepared.messages);
          const missingAudio=prepared.messages.find(m=>required.has(m.id) && m.media?.kind==='audio' && !m.audioTranscript);
          if(remote && missingAudio){
            const failure=audioFailures.get(missingAudio.id);
            const reason=failure==='transcription_unknown'
              ? 'The voice note transcription is unconfirmed. It will not be requested again automatically. Review the note before replying.'
              : failure==='invalid_transcript_response'
              ? 'The transcription service returned an unreadable result. It will not be requested again automatically. Review the voice note before replying.'
              : failure==='model_request_failed' || failure==='audio_attempt_unavailable'
              ? 'The voice note transcript is unavailable. The previous transcription attempt will not be repeated automatically. Review the note before replying.'
              : 'The voice note transcript is unavailable. Review the note before replying.';
            guard();
            return flow.createDraft(conversationId,{kind:'handover',reason},c.workflowVersion,requestId+'-result',[],draftOptions);
          }
          guard();
          const {contactPreferences:_,...visualContext}=prepared;
          const visuals=remote && media ? await media.visuals(visualContext) : [];
          guard();
          for(const message of prepared.messages)if(message.audioTranscript)audio?.check(message);
          const background=remote && store.memory.forReply(accountId,groupId,now());
          if (background) addReplyMemories(prepared,background.memories);
          guard();
          const action=remote ? await remote.generate(prepared,visuals,conversationId) : demoReply(prepared);
          guard();
          return flow.createDraft(conversationId,action,c.workflowVersion,requestId+'-result',
            prepared.messages.filter(m=>m.audioTranscript).map(m=>m.id),background && prepared.memories.length ? {...draftOptions,memoryRevision:background.revision} : draftOptions);
        })().finally(()=>generations.delete(key));
        generations.set(key,{autoReply,result:job});
      }
      const draft=currentDraft(await job);flow.store.saveRequest(flow.accountId,requestId,payloadHash,draft);return draft;
    })();
    active.set(requestId,{hash:payloadHash,result});
    try{return currentDraft(await result);}finally{active.delete(requestId);}
  };
}
