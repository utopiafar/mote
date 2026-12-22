import type {AppLayoutParseInput,AppLayoutParseResult,RawUiTreeNode,StructuredMobileFact} from '@mote/shared';
import {isCenteredTimestampPill,timestampTextPattern} from './geometry.js';
import {byOwnId,centerX,findLayoutNode,flattenLayoutTree,ocrLayoutLines,resourceId,result,type LayoutText} from './parser-utils.js';
import {larkChatRows} from './lark-chat-rows.js';
import {larkWebView,parseLarkWebCards} from './lark-web.js';

const parserId='lark-layout';
const parserVersion='1.1.0';
const ignored=/^(?:飞书|返回|更多|发送|搜索|输入消息|说点什么|表情|语音|快捷操作|消息|日历|工作台|通讯录|我的)$/;
type ChatFact=Extract<StructuredMobileFact,{kind:'chat_session'}>;
type Message=ChatFact['messages'][number];

function collectContainers(node:RawUiTreeNode|undefined,idPattern:RegExp):RawUiTreeNode[]{
  if(!node)return [];
  if(idPattern.test(resourceId(node)))return [node];
  return (node.children??[]).flatMap(child=>collectContainers(child,idPattern));
}

function messageFromContainer(input:AppLayoutParseInput,node:RawUiTreeNode):Message|undefined{
  const entries=flattenLayoutTree({...input,rawUiTree:node}).filter(entry=>entry.bbox&&entry.bbox.y>=0.1&&entry.bbox.y<0.91&&!ignored.test(entry.text)&&!['new_message_text','group_name','tv_desc'].includes(entry.id)&&!entry.ancestors.includes('time_read_state_container_align_bubble'));
  const timestamp=entries.find(entry=>timestampTextPattern.test(entry.text))?.text;
  const content=entries.filter(entry=>entry.source==='text'&&!timestampTextPattern.test(entry.text)&&entry.id!=='unread_member_count');
  if(!content.length)return undefined;
  const bodyCandidate=content.filter(entry=>entry.text.length>2||entry.bbox!.w>0.12).sort((a,b)=>b.text.length-a.text.length||a.bbox!.y-b.bbox!.y)[0]??content[0]!;
  const sender=content.find(entry=>entry!==bodyCandidate&&/sender|name|title/i.test(entry.id))?.text??content.find(entry=>entry!==bodyCandidate&&centerX(entry)<0.35&&entry.bbox!.y<bodyCandidate.bbox!.y&&entry.text.length<=40&&entry.bbox!.h<bodyCandidate.bbox!.h)?.text;
  const body=content.filter(entry=>entry.text!==sender).sort((a,b)=>a.bbox!.y-b.bbox!.y||a.bbox!.x-b.bbox!.x).map(entry=>entry.text).join('\n').trim();
  if(!body)return undefined;
  const isOwner=centerX(node.bounds?{bbox:{x:node.bounds.x/input.screenWidth,y:0,w:node.bounds.w/input.screenWidth,h:0}}:bodyCandidate)>0.54;
  return {isOwner,text:body,...(sender?{sender}:{}),...(timestamp?{timestamp}:{})};
}

function parseChatTree(input:AppLayoutParseInput,tree:readonly LayoutText[]):ChatFact|undefined{
  const chatTitle=byOwnId(tree,/^(?:group_name|chat_title|title)$/)?.text;
  const containers=collectContainers(input.rawUiTree,/^msg_swipe_view$/);
  const messages=(containers.length?containers:collectContainers(input.rawUiTree,/^chat_msg_group$/)).map(node=>messageFromContainer(input,node)).filter((message):message is Message=>Boolean(message));
  if(!chatTitle||!messages.length)return undefined;
  const isGroup=messages.some(message=>message.sender)||/\(\d+\)$/.test(chatTitle);
  return {kind:'chat_session',app:input.packageName,chatTitle,isGroup,messages};
}

function parseChatOcr(input:AppLayoutParseInput,tree:readonly LayoutText[]):ChatFact|undefined{
  const lines=ocrLayoutLines(input),treeTitle=byOwnId(tree,/^(?:group_name|chat_title|title)$/)?.text;
  const chatTitle=treeTitle??lines.find(line=>line.bbox.y<0.12&&line.bbox.x<0.5&&line.bbox.x+line.bbox.w>0.35&&!ignored.test(line.text))?.text;
  let pendingTimestamp:string|undefined,current:{isOwner:boolean;parts:string[];sender?:string;timestamp?:string;bottom:number}|undefined;
  const messages:Message[]=[];
  const flush=()=>{if(!current)return;const text=current.parts.join('\n').trim();if(text)messages.push({isOwner:current.isOwner,text,...(current.sender?{sender:current.sender}:{}),...(current.timestamp?{timestamp:current.timestamp}:{})});current=undefined;};
  const content=lines.filter(line=>line.bbox.y>=0.12&&line.bbox.y<0.9&&!ignored.test(line.text));
  for(let index=0;index<content.length;index++){
    const line=content[index]!;
    if(isCenteredTimestampPill(line)){flush();pendingTimestamp=line.text;continue;}
    const next=content[index+1],sender=next&&line.bbox.x<0.3&&centerX(next)<0.5&&line.text.length<=40&&line.bbox.h<=next.bbox.h*0.75&&next.bbox.y>=line.bbox.y&&next.bbox.y-line.bbox.y-line.bbox.h<0.035?line.text:undefined;
    if(sender){flush();current={isOwner:false,parts:[],sender,timestamp:pendingTimestamp,bottom:line.bbox.y+line.bbox.h};pendingTimestamp=undefined;continue;}
    const center=centerX(line);if(Math.abs(center-0.5)<0.035)continue;
    const isOwner=center>0.5;
    if(!current||current.isOwner!==isOwner||line.bbox.y-current.bottom>0.05){flush();current={isOwner,parts:[],timestamp:pendingTimestamp,bottom:line.bbox.y+line.bbox.h};pendingTimestamp=undefined;}
    current.parts.push(line.text);current.bottom=line.bbox.y+line.bbox.h;
  }
  flush();
  if(!chatTitle||!messages.length)return undefined;
  return {kind:'chat_session',app:input.packageName,chatTitle,isGroup:messages.some(message=>message.sender)||/\(\d+\)$/.test(chatTitle),messages};
}

function parseMainTree(input:AppLayoutParseInput,inbox:RawUiTreeNode|undefined):ChatFact|undefined{
  const rows=inbox?.children?.filter(row=>row.bounds&&row.bounds.y<input.screenHeight*0.9)??[];
  const messages:Message[]=[];
  for(const row of rows){
    const entries=flattenLayoutTree({...input,rawUiTree:row}).filter(entry=>entry.source==='text'&&entry.bbox&&entry.text.trim()&&!ignored.test(entry.text));
    const sender=entries.filter(entry=>entry.text.length<=60&&centerX(entry)<0.6&&!/badge|unread/.test(entry.id)).sort((a,b)=>a.bbox!.y-b.bbox!.y||a.bbox!.x-b.bbox!.x)[0];
    if(!sender)continue;
    // A clipped last row may contain only the sender and a date. A short
    // preview still takes precedence over a longer right-aligned date.
    const timestamp=entries.find(entry=>entry.bbox!.x>=0.7&&(timestampTextPattern.test(entry.text)||/^(?:昨天|前天|星期[一二三四五六日天]|\d{1,2}月\d{1,2}日)$/.test(entry.text)))?.text;
    const body=entries.filter(entry=>entry.bbox!.x<0.7&&entry.bbox!.y>=sender.bbox!.y+sender.bbox!.h/2&&!/badge|unread/.test(entry.id))
      .sort((a,b)=>b.text.length-a.text.length||a.bbox!.y-b.bbox!.y)[0]?.text;
    if(body)messages.push({sender:sender.text,isOwner:false,text:body,...(timestamp?{timestamp}:{})});
  }
  return messages.length?{kind:'chat_session',app:input.packageName,chatTitle:'消息列表',messages}:undefined;
}

function parseMainOcr(input:AppLayoutParseInput):ChatFact|undefined{
  const lines=ocrLayoutLines(input).filter(line=>line.bbox.y>=0.15&&line.bbox.y<0.9&&!ignored.test(line.text));
  const messages:Message[]=[];
  for(const [index,line] of lines.entries()){
    if(line.bbox.x>0.6||line.text.length>60||timestampTextPattern.test(line.text))continue;
    const next=lines.slice(index+1).find(other=>other.bbox.y>line.bbox.y&&other.bbox.y-line.bbox.y<0.08&&other.bbox.x<0.8);
    if(!next||next.text===line.text)continue;
    const timestamp=lines.find(other=>Math.abs(other.bbox.y-line.bbox.y)<0.025&&other.bbox.x>0.7&&timestampTextPattern.test(other.text))?.text;
    messages.push({sender:line.text,isOwner:false,text:next.text,...(timestamp?{timestamp}:{})});
    if(messages.length>=50)break;
  }
  return messages.length?{kind:'chat_session',app:input.packageName,chatTitle:'消息列表',messages}:undefined;
}

export function parseLarkLayout(input:AppLayoutParseInput):AppLayoutParseResult{
  if(input.packageName!=='com.ss.android.lark')return result(parserId,parserVersion,false,0);
  const web=larkWebView(input);
  if(web){
    const fact=parseLarkWebCards(input,web);
    return fact?result(parserId,parserVersion,true,0.9,'ui_tree',fact):result(parserId,parserVersion,false,0.2,'ui_tree',undefined,['web_cards_missing']);
  }
  const tree=flattenLayoutTree(input),inbox=findLayoutNode(input.rawUiTree,node=>resourceId(node)==='rv_inbox');
  if(inbox||/main\.app\.MainActivity/i.test(input.activityName??'')){
    const fact=parseMainTree(input,inbox);
    if(fact)return result(parserId,parserVersion,true,0.94,'ui_tree',fact);
    const ocr=!tree.some(entry=>entry.ancestors.includes('rv_inbox'))&&parseMainOcr(input);
    if(ocr)return result(parserId,parserVersion,true,0.84,'ocr',ocr);
    return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['conversation_rows_missing']);
  }
  if(!/(?:ChatWindowActivity|NexusBotActivity)/i.test(input.activityName??'')&&!tree.some(entry=>entry.id==='group_name'))return result(parserId,parserVersion,false,0);
  const rows=larkChatRows(input);
  if(rows){
    const chatTitle=byOwnId(tree,/^(?:group_name|chat_title)$/)?.text??byOwnId(tree,'title')?.text;
    if(!chatTitle)return result(parserId,parserVersion,false,0.2,'ui_tree',undefined,['chat_title_missing']);
    if(!rows.messages.length)return result(parserId,parserVersion,false,0.2,'ui_tree',undefined,['chat_bodies_missing']);
    const isGroup=Boolean(byOwnId(tree,'group_num'))||rows.messages.some(message=>message.sender)||/\(\d+\)$/.test(chatTitle);
    return result(parserId,parserVersion,true,rows.usedOcr?0.9:0.96,rows.usedOcr?'hybrid':'ui_tree',
      {kind:'chat_session',app:input.packageName,chatTitle,isGroup,messages:rows.messages});
  }
  const fact=parseChatTree(input,tree);
  if(fact)return result(parserId,parserVersion,true,0.96,'ui_tree',fact);
  const ocr=parseChatOcr(input,tree);
  if(ocr)return result(parserId,parserVersion,true,tree.length?0.88:0.85,tree.length?'hybrid':'ocr',ocr);
  return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['chat_title_or_messages_missing']);
}
