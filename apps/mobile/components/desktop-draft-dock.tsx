import { Text, View } from 'react-native';
import type { Conversation, Draft, Message } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { useDraftBudget } from '../lib/draft-budget';
import { chatFirstDark, fonts } from '../lib/theme';
import { Button } from './ui';
import { DraftCard } from './draft-card';

export function DesktopDraftDock({ conversation, draft, latest, open, onOpen, onClose, sourceReady, canDraft, drafting, draftDisabled,
  notice, unconfirmed, onRefresh, onDraft, onLocate, onTakeOver, onResolved, onSent, onEditVisibility, canDismiss, newMessages }: {
  conversation:Conversation; draft?:Draft; latest?:Message; open:boolean; onOpen:()=>void; onClose:()=>void; sourceReady:boolean; canDraft:boolean; canDismiss:boolean; newMessages:boolean;
  drafting:boolean; draftDisabled:boolean; notice?:string; unconfirmed:boolean; onRefresh:()=>void; onDraft:()=>void; onLocate:()=>void;
  onTakeOver:()=>void; onResolved:(id:string)=>void; onSent:()=>void; onEditVisibility:(editing:boolean)=>void;
}) {
  const {dark,palette:theme}=useApp();
  const palette = dark ? chatFirstDark : theme;
  const budget = useDraftBudget(conversation,canDraft,drafting);

  const allUsed = !!budget && budget.attempts>=budget.totalLimit;
  const automaticUsed = !!budget && budget.attempts>=budget.automaticLimit;
  const accountUsed = !!budget && budget.accountBackgroundLimit!==null && budget.accountBackgroundAttempts>=budget.accountBackgroundLimit;
  const showDraftAction = canDraft && !draft && latest?.direction==='inbound';
  if (!draft && !notice && !showDraftAction) return null;
  const button = {compact:true,colors:palette};
  const banner = (title:string,detail:string,action?:{label:string;run:()=>void;disabled?:boolean})=>
    <View style={{flexDirection:'row',flexWrap:'wrap',alignItems:'center',gap:10,paddingHorizontal:12,paddingVertical:8,borderRadius:8,
      borderWidth:1,borderColor:palette.border,backgroundColor:palette.surface}}>
      <View style={{flex:1,minWidth:190,gap:3}}><Text style={{fontFamily:fonts.semibold,fontSize:14,color:palette.text}}>{title}</Text>
        <Text style={{fontFamily:fonts.regular,fontSize:13,color:palette.muted}}>{detail}</Text></View>
      {action && <Button {...button} label={action.label} disabled={action.disabled} onPress={action.run}/>}
    </View>;

  return <View style={{paddingHorizontal:16,paddingTop:6,gap:8,backgroundColor:palette.background}}>
    {!!notice && <View accessibilityLiveRegion="polite">{banner(drafting ? 'Drafting…' : 'Draft status',notice,unconfirmed ? {label:'Refresh status',run:onRefresh} : undefined)}</View>}
    {open && draft && <DraftCard key={draft.id} draft={draft} compact sourceReady={sourceReady} canDismiss={canDismiss} onResolved={onResolved} onSent={onSent}
      onEditVisibility={onEditVisibility} onTakeOver={onTakeOver} onClose={onClose} onLocateSource={onLocate} newMessages={newMessages}
      refreshDraft={draft.state==='stale' && draft.conversationId===conversation.id && !allUsed && canDraft ? {run:onDraft,disabled:draftDisabled} : undefined}/>}
    {!open && draft && <View style={{alignSelf:'flex-end'}}><Button {...button} secondary label={draft.state==='needs_owner' ? 'Needs you' : 'View draft'} onPress={onOpen}/></View>}
    {showDraftAction && (allUsed ? banner('All drafts used today','You can still reply yourself.')
      : automaticUsed || accountUsed ? banner(automaticUsed ? 'Automatic draft limit reached' : 'Daily cap across chats reached',
        'Draft once requests one suggestion without resuming automatic drafts.',{label:'Draft once',run:onDraft,disabled:draftDisabled})
      : <View style={{alignSelf:'flex-end'}}><Button {...button} label="Draft reply" secondary disabled={draftDisabled} onPress={onDraft}/></View>)}
  </View>;
}
