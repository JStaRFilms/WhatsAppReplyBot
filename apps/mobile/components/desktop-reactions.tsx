import { useState } from 'react';
import { Modal, Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { Plus, Search, X } from 'lucide-react-native';
import { SingleEmoji, type Message } from '@replybot/core/contracts';
import { groupMessageReactions } from '../lib/message-reactions';
import { fonts, type Palette } from '../lib/theme';

export type ReactionAnchor = { x:number; y:number; width:number; height:number };
const quick = ['👍','❤️','😂','😮','😢','🙏'];
const groups = [
  { name:'Smileys', items:[['😀','grin happy'],['😄','laugh smile'],['😁','grin smile'],['😅','sweat laugh'],['😂','tears laugh'],['🤣','rolling laugh'],['🥲','smiling tear'],['😊','blush smile'],['🙂','smile'],['😉','wink'],['😍','heart eyes love'],['🥰','smiling hearts love'],['😘','kiss'],['😎','cool sunglasses'],['🤔','thinking'],['😮','surprised wow'],['😬','grimace awkward'],['🫢','gasp surprised'],['😢','sad cry'],['😭','cry sob'],['🙄','eye roll'],['😴','sleep tired'],['😤','frustrated steam'],['😡','angry'],['🥺','pleading eyes'],['💀','skull dead']] },
  { name:'Gestures', items:[['👍','thumbs up yes like'],['👎','thumbs down no dislike'],['🙏','prayer thanks please'],['👏','clap applause'],['🙌','raised hands celebrate'],['👋','wave hello goodbye'],['🤝','handshake deal'],['👌','okay perfect'],['✌️','peace victory'],['🫶','heart hands love'],['💪','strong muscle'],['🤞','fingers crossed luck'],['🤦','facepalm'],['🤷','shrug'],['🙈','see no evil monkey']] },
  { name:'Symbols', items:[['❤️','red heart love'],['🩷','pink heart love'],['💚','green heart love'],['💙','blue heart love'],['💔','broken heart'],['🔥','fire lit'],['🎉','party celebrate congratulations'],['✨','sparkles'],['✅','check yes done'],['❌','cross no'],['💯','hundred agree'],['👀','eyes look'],['🚀','rocket launch'],['🥳','party birthday'],['🥂','cheers toast'],['🍻','beer cheers'],['☕','coffee'],['🍕','pizza']] },
] as const;

export function DesktopReactions({ anchor, message, palette, disabled, recent, onReact, onClose }: {
  anchor:ReactionAnchor; message:Message; palette:Palette; disabled:boolean; recent:readonly string[];
  onReact:(emoji:string)=>void; onClose:()=>void;
}) {
  const {width,height}=useWindowDimensions();
  const ownEmoji=groupMessageReactions(message).find(group=>group.actors.includes('You'))?.emoji;
  const [more,setMore]=useState(false);
  const [query,setQuery]=useState('');
  const [group,setGroup]=useState<(typeof groups)[number]['name'] | null>(null);
  const q=query.trim().toLowerCase();
  const exact=query.trim();
  const sections=q ? groups.map(({name,items})=>({name,emoji:items.filter(([emoji,words])=>emoji===exact || words.includes(q)).map(([emoji])=>emoji)}))
    : [...(recent.length && !group ? [{name:'Recent',emoji:recent}] : []),...groups.filter(g=>!group || g.name===group).map(({name,items})=>({name,emoji:items.map(([emoji])=>emoji)}))];
  if (q && SingleEmoji.safeParse(exact).success && !sections.some(section=>section.emoji.includes(exact))) sections.unshift({name:'Typed emoji',emoji:[exact]});
  const visibleSections=sections.filter(section=>section.emoji.length);
  const railWidth=240,railHeight=42;
  const centeredLeft=(panelWidth:number)=>Math.max(8,Math.min(width-panelWidth-8,anchor.x+anchor.width/2-panelWidth/2));
  const railLeft=centeredLeft(railWidth);
  const aboveAnchor=anchor.y-6-railHeight;
  const railTop=Math.max(8,Math.min(height-railHeight-8,aboveAnchor>=8 ? aboveAnchor : anchor.y+anchor.height+6));
  const spaceAbove=railTop-12,spaceBelow=height-railTop-railHeight-12;
  const panelAbove=spaceBelow<300 && spaceAbove>spaceBelow;
  const panelHeight=Math.min(300,Math.max(100,panelAbove ? spaceAbove : spaceBelow));
  const panelTop=panelAbove ? railTop-panelHeight-4 : railTop+railHeight+4;
  const panelWidth=Math.min(360,width-16);
  const choose=(emoji:string)=>{if(!disabled)onReact(emoji===ownEmoji ? '' : emoji);};
  const cell=(emoji:string,small=false)=><Pressable key={emoji} accessibilityRole="button" accessibilityLabel={'React '+emoji}
    accessibilityState={{selected:ownEmoji===emoji}} disabled={disabled} onPress={()=>choose(emoji)}
    style={state=>({width:small ? 32 : 38,height:small ? 32 : 38,borderRadius:8,alignItems:'center',justifyContent:'center',
      backgroundColor:ownEmoji===emoji || state.pressed || 'hovered' in state && state.hovered ? palette.accentSoft : 'transparent'})}>
    <Text style={{fontSize:small ? 20 : 23,fontFamily:'"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", emoji, sans-serif',color:palette.text}}>{emoji}</Text>
  </Pressable>;

  return <Modal transparent animationType="none" visible onRequestClose={onClose}>
    <View style={{flex:1}}>
      <Pressable accessibilityRole="button" accessibilityLabel="Close reactions" onPress={onClose} style={{position:'absolute',inset:0}}/>
      <View accessibilityLabel="Message reactions" style={{position:'absolute',inset:0,pointerEvents:'box-none'}}>
        <View testID="quick-reactions" style={{position:'absolute',left:railLeft,top:railTop,width:railWidth,height:railHeight,
          flexDirection:'row',alignItems:'center',paddingHorizontal:7,backgroundColor:palette.surface,borderWidth:1,borderColor:palette.border,borderRadius:24}}>
          {quick.map(emoji=>cell(emoji,true))}
          <Pressable accessibilityRole="button" accessibilityLabel={more ? 'Fewer reactions' : 'More reactions'} accessibilityState={{expanded:more}}
            onPress={()=>setMore(!more)} style={{width:32,height:32,borderRadius:16,backgroundColor:palette.background,alignItems:'center',justifyContent:'center'}}>
            {more ? <X size={16} color={palette.text}/> : <Plus size={17} color={palette.text}/>}
          </Pressable>
        </View>
        {more && <View style={{position:'absolute',top:panelTop,left:centeredLeft(panelWidth),width:panelWidth,height:panelHeight,padding:12,gap:8,
          borderRadius:13,backgroundColor:palette.surface,borderWidth:1,borderColor:palette.border}}>
          <View style={{flexDirection:'row',alignItems:'center',gap:8,paddingHorizontal:11,minHeight:36,borderRadius:18,backgroundColor:palette.background}}>
            <Search size={16} color={palette.muted}/>
            <TextInput autoFocus accessibilityLabel="Search reactions" placeholder="Search or paste an emoji" placeholderTextColor={palette.muted}
              value={query} onChangeText={setQuery} style={{flex:1,color:palette.text,fontFamily:fonts.regular,fontSize:13,paddingVertical:7}}/>
          </View>
          {!q && <View style={{flexDirection:'row',gap:4}}>
            {groups.map(({name})=><Pressable key={name} accessibilityRole="button" accessibilityState={{selected:group===name}}
              onPress={()=>setGroup(group===name ? null : name)} style={{paddingHorizontal:8,paddingVertical:5,borderRadius:6,backgroundColor:group===name ? palette.accentSoft : 'transparent'}}>
              <Text style={{fontFamily:fonts.medium,fontSize:12,color:group===name ? palette.accent : palette.muted}}>{name}</Text>
            </Pressable>)}
          </View>}
          <ScrollView keyboardShouldPersistTaps="handled">
            {visibleSections.map(section=><View key={section.name} style={{gap:4,paddingBottom:8}}>
              <Text style={{fontFamily:fonts.semibold,fontSize:12,color:palette.muted}}>{section.name}</Text>
              <View style={{flexDirection:'row',flexWrap:'wrap'}}>{section.emoji.map(emoji=>cell(emoji))}</View>
            </View>)}
            {!visibleSections.length && <Text style={{color:palette.muted,fontSize:13}}>No matching reactions.</Text>}
          </ScrollView>
          {ownEmoji && <Pressable accessibilityRole="button" accessibilityLabel="Remove my reaction" disabled={disabled} onPress={()=>onReact('')}>
            <Text style={{color:palette.accent,fontFamily:fonts.medium,fontSize:12}}>Remove my reaction</Text>
          </Pressable>}
        </View>}
      </View>
    </View>
  </Modal>;
}
