import type {AppLayoutParseInput,RawUiTreeNode,StructuredMobileFact} from '@mote/shared';
import {isCenteredTimestampPill} from './geometry.js';
import {centerY,findLayoutNode,flattenLayoutTree,normalizedBounds,ocrLinesInside,resourceId} from './parser-utils.js';

type ChatMessage=Extract<StructuredMobileFact,{kind:'chat_session'}>['messages'][number];

function fromOwner(row:RawUiTreeNode,slot:RawUiTreeNode,screenWidth:number):boolean{
  const box=slot.bounds;
  if(!box)return false;
  if(box.x>=screenWidth/2)return true;
  // In the compact layout both sides start at the same inset. Outgoing
  // bubbles have a small, unlabelled read indicator beside the lower right.
  if(resourceId(slot)!=='bubble_layout_content_slot')return false;
  const right=box.x+box.w,bottom=box.y+box.h;
  return Boolean(row.children?.some(node=>{
    const b=node.bounds;
    return b&&node.className==='android.view.View'&&node.clickable&&!node.viewId&&!node.text&&!node.contentDesc&&!node.children?.length&&
      b.w>0&&b.w===b.h&&b.w<=screenWidth*0.06&&b.x>=right&&b.x-right<b.w&&Math.abs(b.y+b.h-bottom)<=b.h/2;
  }));
}

/** Android may expose the exact bubble and reply geometry even when all
 * message glyphs are drawn on a canvas. Keep OCR inside the body itself. */
export function larkChatRows(input:AppLayoutParseInput){
  const list=findLayoutNode(input.rawUiTree,node=>resourceId(node)==='chat_message_list_view');
  if(!list)return undefined;
  const boundary=(id:string)=>findLayoutNode(input.rawUiTree,node=>resourceId(node)===id)?.bounds;
  const header=boundary('id_tab_recyclerview')??boundary('title_zone');
  const viewport=normalizedBounds(list,input);
  const top=Math.max(viewport?.y??0,header?(header.y+header.h)/input.screenHeight:0.1);
  const bottom=Math.min(viewport?viewport.y+viewport.h:1,(boundary('input_shrink')?.y??input.screenHeight)/input.screenHeight);
  const messages:ChatMessage[]=[];
  const times=input.ocrBoxes?.filter(isCenteredTimestampPill);
  let scoped=false,needsOcr=false,usedOcr=false,previousBottom=top;
  for(const row of list.children??[]){
    const slot=row.children?.find(node=>/^(?:bubble_layout_content_slot|chat_msg_group)$/.test(resourceId(node)));
    if(!slot?.bounds)continue;
    const slotBounds=slot.bounds;
    const rowTop=(row.bounds??slotBounds).y/input.screenHeight;
    const timestamp=times?.find(item=>centerY(item)>=previousBottom&&centerY(item)<rowTop)?.text;
    previousBottom=Math.max(previousBottom,(slotBounds.y+slotBounds.h)/input.screenHeight);
    let body=findLayoutNode(slot,node=>/^(?:message|post_content)$/.test(resourceId(node)));
    if(!body){
      // Only legacy bot cards use the whole content frame. Never read an
      // image, quote or link preview as a standalone chat message.
      if(resourceId(slot)==='bubble_layout_content_slot'||findLayoutNode(slot,node=>/^(?:preview_root_view|round_container)$/.test(resourceId(node)))){
        scoped=true;
        continue;
      }
      body=slot.children?.find(node=>resourceId(node)==='content');
      if(!body)continue;
    }
    scoped=true;
    const box=normalizedBounds(body,input);
    if(!box||box.y>=bottom||box.y+box.h<=top)continue;
    const entries=flattenLayoutTree({...input,rawUiTree:body}).filter(entry=>entry.source==='text'&&
      (!entry.clickable||entry.id==='message')&&!entry.ancestors.includes('preview_root_view'));
    let text=entries.map(entry=>entry.text).join('\n').slice(0,100000);
    if(!text){
      needsOcr=true;
      if(!input.ocrBoxes?.length)continue;
      const y=Math.max(top,box.y),h=Math.min(bottom,box.y+box.h)-y;
      text=ocrLinesInside(input,{...box,y,h}).map(line=>line.text).join('\n').slice(0,100000);
      if(!text)continue;
      usedOcr=true;
    }
    const sender=row.children?.find(node=>node.bounds&&node.text?.trim()&&!node.clickable&&!node.viewId&&
      node.className==='android.widget.TextView'&&node.bounds.x===slotBounds.x&&node.bounds.y<slotBounds.y&&node.text.length<=40)?.text?.trim();
    if(timestamp)usedOcr=true;
    messages.push({text,isOwner:!sender&&fromOwner(row,slot,input.screenWidth),...(sender?{sender}:{}),...(timestamp?{timestamp}:{})});
  }
  return scoped?{messages,needsOcr,usedOcr}:undefined;
}
