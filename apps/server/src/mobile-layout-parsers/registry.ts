import type {AppLayoutParseInput,AppLayoutParseResult,CaptureInput,StructuredMobileFact,Transcript} from '@mote/shared';
import {polygonToBBox} from './geometry.js';
import {parseWechatChatOcr} from './wechat-chat-ocr.js';
import {parsePaymentReceiptOcr} from './payment-receipt-ocr.js';
import {parseArticleContent} from './article-content-parser.js';
import {parseXhsLayout} from './xhs-parser.js';
import {parseZhihuLayout} from './zhihu-parser.js';
import {parseBilibiliLayout} from './bilibili-parser.js';
import {parseIdlefishLayout} from './idlefish-parser.js';
import {parseLarkLayout} from './lark-parser.js';

export interface AppLayoutParser {
  readonly id:string;
  readonly version:string;
  parse(input:AppLayoutParseInput):AppLayoutParseResult;
}

function parser(id:string,version:string,parse:(input:AppLayoutParseInput)=>AppLayoutParseResult):AppLayoutParser{
  return {id,version,parse};
}

export const defaultAppLayoutParsers:readonly AppLayoutParser[]=[
  parser('wechat-chat-ocr','1.0.0',parseWechatChatOcr),
  parser('payment-receipt-ocr','1.0.0',parsePaymentReceiptOcr),
  parser('xhs-layout','1.1.0',parseXhsLayout),
  parser('zhihu-layout','1.0.0',parseZhihuLayout),
  parser('bilibili-layout','1.0.0',parseBilibiliLayout),
  parser('idlefish-layout','1.2.0',parseIdlefishLayout),
  parser('lark-layout','1.1.0',parseLarkLayout),
  parser('article-content-parser','1.0.1',parseArticleContent),
];

export class AppLayoutParserRegistry {
  readonly parsers:AppLayoutParser[];
  constructor(parsers:readonly AppLayoutParser[]=defaultAppLayoutParsers){this.parsers=[...parsers];}
  register(parser:AppLayoutParser):this{
    const index=this.parsers.findIndex(existing=>existing.id===parser.id);
    if(index>=0)this.parsers.splice(index,1,parser);else this.parsers.push(parser);
    return this;
  }
  parse(input:AppLayoutParseInput):AppLayoutParseResult{
    const results=this.parsers.map(parser=>parser.parse(input));
    const matched=results.filter(result=>result.matched&&result.fact).sort((a,b)=>b.confidence-a.confidence);
    if(matched.length)return matched[0]!;
    const diagnostics=results.flatMap(result=>result.diagnostics??[]);
    return {matched:false,parserId:'app-layout-registry',parserVersion:'1.0.0',confidence:0,...(diagnostics.length?{diagnostics:[...new Set(diagnostics)]}:{})};
  }
}

export const defaultAppLayoutParserRegistry=new AppLayoutParserRegistry();

export function ocrBoxesFromTranscript(transcript:Transcript):{boxes:NonNullable<AppLayoutParseInput['ocrBoxes']>;screenWidth?:number;screenHeight?:number}{
  const boxes:NonNullable<AppLayoutParseInput['ocrBoxes']>=[];
  let screenWidth:number|undefined,screenHeight:number|undefined;
  for(const segment of transcript.segments){
    const location=segment.imageLocation;
    if(!location?.polygon?.length)continue;
    screenWidth??=location.width;screenHeight??=location.height;
    if(location.width!==screenWidth||location.height!==screenHeight)continue;
    boxes.push({text:segment.text,polygon:location.polygon,bbox:polygonToBBox(location.polygon,location.width,location.height)});
  }
  return {boxes,screenWidth,screenHeight};
}

export function captureLayoutInput(record:Pick<CaptureInput,'appId'|'metadata'|'capturedAt'>,transcript?:Transcript):AppLayoutParseInput|undefined{
  const metadata=record.metadata;
  const fromTranscript=transcript?ocrBoxesFromTranscript(transcript):undefined;
  const screenWidth=metadata?.screenWidth??metadata?.capture?.width??fromTranscript?.screenWidth;
  const screenHeight=metadata?.screenHeight??metadata?.capture?.height??fromTranscript?.screenHeight;
  if(!record.appId||!screenWidth||!screenHeight)return undefined;
  const rawUiTree=metadata?.rawUiTree;
  if(!rawUiTree&&!fromTranscript?.boxes.length)return undefined;
  return {
    packageName:record.appId,screenWidth,screenHeight,
    ...(metadata?.activityName?{activityName:metadata.activityName}:{}),
    ...(metadata?.appVersionName?{appVersionName:metadata.appVersionName}:{}),
    ...(metadata?.appVersionCode!==undefined?{appVersionCode:metadata.appVersionCode}:{}),
    ...(record.capturedAt?{capturedAt:record.capturedAt}:{}),
    ...(rawUiTree?{rawUiTree}:{}),
    ...(fromTranscript?.boxes.length?{ocrBoxes:fromTranscript.boxes}:{}),
  };
}

export function structuredMobileFactFields(fact:StructuredMobileFact):Record<string,string[]>{
  const fields:Record<string,string[]>={kind:[fact.kind],app:[fact.app]};
  const add=(name:string,value:unknown)=>{
    if(value===undefined||value===null)return;
    const values=Array.isArray(value)?value:[value];
    const strings=values.filter(item=>['string','number','boolean'].includes(typeof item)).map(String).filter(Boolean);
    if(strings.length)fields[name]=strings;
  };
  const addStats=(stats:Record<string,string|undefined>|undefined)=>{for(const [key,value] of Object.entries(stats??{}))add(key,value);};
  switch(fact.kind){
    case 'chat_session':
      add('chatTitle',fact.chatTitle);add('isGroup',fact.isGroup);add('message',fact.messages.map(message=>message.text));add('sender',fact.messages.map(message=>message.sender).filter(Boolean));break;
    case 'payment_receipt':
      add('amount',fact.amount);add('currency',fact.currency);add('merchant',fact.merchant);add('paymentMethod',fact.paymentMethod);add('orderId',fact.orderId);add('status',fact.status);add('occurredAt',fact.occurredAt);break;
    case 'order_record':
      add('merchant',fact.merchant);add('item',fact.items);add('amount',fact.amount);add('currency',fact.currency);add('status',fact.status);add('orderId',fact.orderId);add('occurredAt',fact.occurredAt);break;
    case 'content_view':
      add('title',fact.title);add('author',fact.author);add('url',fact.url);add('bodyPreview',fact.bodyPreview);add('pageKind',fact.pageKind);add('tag',fact.tags);addStats(fact.stats);break;
    case 'content_feed':
      add('title',fact.title);add('pageKind',fact.pageKind);add('itemTitle',fact.items.map(item=>item.title));add('author',fact.items.map(item=>item.author));add('summary',fact.items.map(item=>item.summary));add('interaction',fact.items.map(item=>item.interaction));break;
    case 'media_view':
      add('title',fact.title);add('author',fact.author);add('bodyPreview',fact.bodyPreview);add('pageKind',fact.pageKind);add('tag',fact.tags);addStats(fact.stats);break;
    case 'product_listing':
      add('title',fact.title);add('price',fact.price);add('currency',fact.currency);add('seller',fact.seller);add('location',fact.location);add('condition',fact.condition);add('description',fact.description);break;
    case 'notification_event':
      add('title',fact.title);add('body',fact.body);add('sender',fact.sender);add('occurredAt',fact.occurredAt);break;
  }
  return fields;
}

export function structuredMobileFactText(fact:StructuredMobileFact):string{
  const stats=(values:Record<string,string|undefined>|undefined)=>Object.entries(values??{}).map(([key,value])=>`${key}: ${value}`).join('\n');
  switch(fact.kind){
    case 'chat_session':return [fact.chatTitle,...fact.messages.map(message=>[message.timestamp,message.sender??(message.isOwner?'我':undefined),message.text].filter(Boolean).join(': '))].join('\n');
    case 'payment_receipt':return [`${fact.merchant} ${fact.currency} ${fact.amount}`,fact.status,fact.paymentMethod,fact.occurredAt,fact.orderId].filter(Boolean).join('\n');
    case 'order_record':return [fact.merchant,...fact.items,[fact.currency,fact.amount].filter(Boolean).join(' '),fact.status,fact.occurredAt,fact.orderId].filter(Boolean).join('\n');
    case 'content_view':return [fact.title,fact.author,fact.url,fact.bodyPreview,fact.tags?.join(' '),stats(fact.stats)].filter(Boolean).join('\n');
    case 'content_feed':return [fact.title,...fact.items.map(item=>[item.title,item.author,item.summary,item.interaction].filter(Boolean).join(' '))].join('\n');
    case 'media_view':return [fact.title,fact.author,fact.bodyPreview,fact.tags?.join(' '),stats(fact.stats)].filter(Boolean).join('\n');
    case 'product_listing':return [fact.title,`${fact.currency} ${fact.price}`,fact.seller,fact.location,fact.condition,fact.description].filter(Boolean).join('\n');
    case 'notification_event':return [fact.title,fact.sender,fact.body,fact.occurredAt].filter(Boolean).join('\n');
  }
}
