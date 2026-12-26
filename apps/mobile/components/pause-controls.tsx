import { useEffect, useState } from 'react';
import { Modal, Pressable, Text, View } from 'react-native';
import { MoreHorizontal, Pause, Play } from 'lucide-react-native';
import { Conversation } from '@replybot/core/contracts';
import { useApp } from '../lib/app-state';
import { fonts } from '../lib/theme';
import { Button } from './ui';
export function PauseControls({ conversation:c, onDialogVisibilityChange, menuOnly=false, compact=false }: { conversation:Conversation; onDialogVisibilityChange?:(open:boolean)=>void; menuOnly?:boolean; compact?:boolean }) {
  const { control,palette,status }=useApp();const [menu,setMenu]=useState(false);const [busy,setBusy]=useState(false);
  const changeMenu=(open:boolean)=>{onDialogVisibilityChange?.(open);setMenu(open);};
  useEffect(()=>{setMenu(false);return()=>onDialogVisibilityChange?.(false);},[c.id,onDialogVisibilityChange]);
  const apply=async(action:'resume'|'extend'|'indefinite')=>{
    if(busy)return;setBusy(true);
    try{const result=await control(c.id,action);if(result)changeMenu(false);}
    finally{setBusy(false);}
  };
  if(c.kind!=='direct'||c.excluded||c.mode==='never_reply')return null;
  const Icon=compact ? c.control==='manual' ? Play : Pause : MoreHorizontal;
  return <View style={{flexDirection:'row',alignItems:'center',gap:6,flexShrink:0}}>
    {!menuOnly && c.control==='manual'&&<Pressable accessibilityRole="button" accessibilityLabel="Resume now" accessibilityState={{busy,disabled:busy || status!=='online' || !!c.pause?.composing}} disabled={busy||status!=='online'||c.pause?.composing}
      onPress={()=>{void apply('resume');}} style={{justifyContent:'center',minHeight:34,paddingHorizontal:12,borderRadius:17,backgroundColor:palette.accentSoft,borderWidth:1,borderColor:palette.border,opacity:busy||status!=='online'||c.pause?.composing?0.5:1}}><Text numberOfLines={1} style={{fontFamily:fonts.semibold,fontSize:12,lineHeight:16,color:palette.accent}}>{busy?'Applying…':'Resume now'}</Text></Pressable>}
    <Pressable accessibilityRole="button" accessibilityLabel={compact ? c.control==='manual' ? 'Resume AI options' : 'Pause AI options' : 'Pause options'} onPress={()=>changeMenu(true)} style={{width:36,height:36,borderRadius:18,alignItems:'center',justifyContent:'center'}}><Icon size={20} color={compact && c.control==='manual' ? palette.accent : palette.muted}/></Pressable>
    <Modal visible={menu} transparent animationType={process.env.EXPO_OS==='web'?'none':'fade'} onRequestClose={()=>changeMenu(false)}>
      <View style={{flex:1,justifyContent:process.env.EXPO_OS==='web'?'center':'flex-end',alignItems:process.env.EXPO_OS==='web'?'center':'stretch',paddingHorizontal:process.env.EXPO_OS==='web'?16:0,backgroundColor:'#00000088'}}>
        <Pressable style={{position:'absolute',top:0,right:0,bottom:0,left:0}} onPress={()=>changeMenu(false)}/>
        <View style={{width:'100%',maxWidth:process.env.EXPO_OS==='web'?400:undefined,padding:22,gap:12,backgroundColor:palette.background,borderRadius:process.env.EXPO_OS==='web'?20:0,borderTopLeftRadius:16,borderTopRightRadius:16,borderWidth:process.env.EXPO_OS==='web'?1:0,borderColor:palette.border}}>
          {compact && <Text accessibilityRole="header" style={{color:palette.text,fontFamily:fonts.semibold,fontSize:17}}>
            {c.control==='manual' ? 'AI replies paused' : 'Pause AI replies'}
          </Text>}
          {menuOnly && c.control==='manual' && <Button label="Resume now" disabled={busy || status!=='online' || !!c.pause?.composing} onPress={()=>{void apply('resume');}}/>}
          <Button label={c.control==='manual' ? 'Extend pause · 5 min' : 'Pause for 5 min'} disabled={busy} onPress={()=>{void apply('extend');}}/>
          <Button label="Pause indefinitely" secondary disabled={busy} onPress={()=>{void apply('indefinite');}}/>
          <Button label="Close" secondary disabled={busy} onPress={()=>changeMenu(false)}/>
        </View>
      </View>
    </Modal>
  </View>;
}
