import type {AppLayoutParseInput,AppLayoutParseResult} from '@mote/shared';
import {bubbleSide,groupOcrLines,isCenteredTimestampPill,type TextLine} from './geometry.js';

const parserId='wechat-chat-ocr';
const parserVersion='1.0.0';
const ignored=/^(?:微信|返回|更多|发送|按住说话|语音|表情|输入消息|说点什么|搜索)$/;

function titleFrom(lines:readonly TextLine[]):string|undefined{
  const candidates=lines.filter(line=>line.bbox.y<0.14&&!isCenteredTimestampPill(line)&&!ignored.test(line.text)&&line.bbox.x<0.45&&line.bbox.x+line.bbox.w>0.35);
  return candidates[0]?.text.replace(/\s+/g,' ').trim()||undefined;
}

function senderCandidate(line:TextLine,next:TextLine|undefined):boolean{
  return Boolean(next&&line.bbox.x<0.3&&bubbleSide(next.bbox)==='left'&&line.text.length<=40&&line.bbox.h<=next.bbox.h*0.7&&
    !/[。！？!?：:]/.test(line.text)&&next.bbox.y-line.bbox.y-line.bbox.h<0.035&&next.bbox.y>=line.bbox.y);
}

export function parseWechatChatOcr(input:AppLayoutParseInput):AppLayoutParseResult{
  if(input.packageName!=='com.tencent.mm')return {matched:false,parserId,parserVersion,confidence:0};
  const boxes=input.ocrBoxes??[];
  if(!boxes.length)return {matched:false,parserId,parserVersion,confidence:0,diagnostics:['ocr_boxes_missing']};
  const lines=groupOcrLines(boxes);
  const chatTitle=titleFrom(lines);
  let pendingTimestamp:string|undefined;
  const messages:Array<{sender?:string;isOwner:boolean;text:string;timestamp?:string}>=[];
  let current:{isOwner:boolean;parts:string[];sender?:string;timestamp?:string;bottom:number}|undefined;
  const flush=()=>{
    if(!current)return;
    const text=current.parts.join('\n').trim();
    if(text)messages.push({isOwner:current.isOwner,text,...(current.sender?{sender:current.sender}:{}),...(current.timestamp?{timestamp:current.timestamp}:{})});
    current=undefined;
  };

  const content=lines.filter(line=>line.bbox.y>=0.12&&line.bbox.y<0.9);
  for(let index=0;index<content.length;index++){
    const line=content[index]!;
    if(isCenteredTimestampPill(line)){flush();pendingTimestamp=line.text;continue;}
    if(ignored.test(line.text)||line.bbox.y>0.82&&/输入|发送|按住说话|说点什么/.test(line.text))continue;
    const next=content[index+1];
    if(senderCandidate(line,next)){
      flush();
      current={isOwner:false,parts:[],sender:line.text,timestamp:pendingTimestamp,bottom:line.bbox.y+line.bbox.h};
      pendingTimestamp=undefined;
      continue;
    }
    const side=bubbleSide(line.bbox);
    if(side==='center')continue;
    const isOwner=side==='right';
    if(!current||current.isOwner!==isOwner||line.bbox.y-current.bottom>0.045){
      flush();
      current={isOwner,parts:[],timestamp:pendingTimestamp,bottom:line.bbox.y+line.bbox.h};
      pendingTimestamp=undefined;
    }
    current.parts.push(line.text);
    current.bottom=line.bbox.y+line.bbox.h;
  }
  flush();
  if(!chatTitle||!messages.length)return {matched:false,parserId,parserVersion,confidence:0.2,diagnostics:[...(!chatTitle?['chat_title_missing']:[]),...(!messages.length?['chat_messages_missing']:[])]};
  const isGroup=messages.some(message=>message.sender)||/\(\d+\)$/.test(chatTitle);
  return {matched:true,parserId,parserVersion,confidence:messages.some(message=>message.sender)?0.94:0.9,fact:{kind:'chat_session',app:input.packageName,chatTitle,isGroup,messages}};
}
