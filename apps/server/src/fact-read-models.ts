import {z} from 'zod';
import type {EvidenceStore as Store} from './evidence-store.js';
import {FactStreamReader,type NormalizedFact} from './fact-stream.js';
import {expandDateRange,localDateKey,normalizeTimeZone} from './plugins/insight-dates.js';

export const factReadRangeSchema=z.object({
  after:z.string().datetime({offset:true}),
  before:z.string().datetime({offset:true}),
  timeZone:z.string().max(100).optional(),
  deviceId:z.string().min(1).max(200).optional(),
  appId:z.string().min(1).max(200).optional(),
  limit:z.number().int().min(1).max(2000).default(500),
  topN:z.number().int().min(1).max(50).default(10),
}).strict().refine(range=>Date.parse(range.before)>Date.parse(range.after),{message:'before must be after after'});

export type FactReadRange=z.input<typeof factReadRangeSchema>;
export type FactReadStore=Pick<Store,'db'|'currentEvidenceIds'|'evidence'>;
/** Host-owned scope. `sourceIds` is the live read grant, never a model argument. */
export interface FactReadOptions{
  readonly sourceIds?:readonly string[];
  readonly getExcludedSourceIds?:()=>readonly string[] | Promise<readonly string[]>;
}

interface FactWindow{
  readonly range:z.infer<typeof factReadRangeSchema>;
  readonly timeZone:string;
  readonly facts:readonly NormalizedFact[];
  readonly truncated:boolean;
}

const SESSION_GAP_MS=5*60_000;

/** Every model scans at most `limit` facts (never above 2000) inside the
 * explicit `[after, before)` window; `truncated` reports a full scan. */
async function readWindow(store:FactReadStore,raw:FactReadRange,options:FactReadOptions={}):Promise<FactWindow>{
  const range=factReadRangeSchema.parse(raw);
  const facts=await new FactStreamReader(store,options).query({
    after:range.after,before:range.before,limit:range.limit,
    ...(range.deviceId?{deviceId:range.deviceId}:{}),
    ...(range.appId?{appIds:[range.appId]}:{}),
    ...(options.sourceIds!==undefined?{sourceIds:options.sourceIds}:{}),
  });
  return {range,timeZone:normalizeTimeZone(range.timeZone),facts,truncated:facts.length>=range.limit};
}

function excerpt(text:string,length=200):string{
  return text.replace(/\s+/g,' ').trim().slice(0,length);
}

function normalizeKey(text:string):string{
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,'');
}

export interface SpendingRecord{
  evidenceIds:string[];
  occurredAt:string;
  amount:number;
  currency:string;
  merchant:string;
  itemSummary:string;
  basis:'structured_receipt'|'structured_order'|'text_pattern';
  app:string;
  excerpt:string;
}

export interface ComparisonGroup{
  key:string;
  title:string;
  priceMin:number;
  priceMax:number;
  currency:string;
  apps:string[];
  listings:number;
  inquiryStage:boolean;
  evidenceIds:string[];
}

export interface SpendingAndComparisonReadModel{
  after:string;
  before:string;
  scannedFacts:number;
  truncated:boolean;
  summary:{
    transactionCount:number;
    confirmedAmountByCurrency:Record<string,number>;
    comparisonGroupCount:number;
    comparisonListings:number;
  };
  transactions:SpendingRecord[];
  comparison:ComparisonGroup[];
  evidenceIds:string[];
}

const moneyPattern=/[¥￥]\s*(\d[\d,]*(?:\.\d{1,2})?)/;
const spendingLinePattern=/(?:支付|付款)成功|已支付|实付|支付金额|付款金额/;
const merchantLinePattern=/(?:商户|商家|收款方|付款给|对方)[:：\s]+(.+)/;
const inquiryPattern=/我想要|聊一聊|询价|聊单|拍下/;
const currencyBySymbol:Record<string,string>={'¥':'CNY','￥':'CNY'};

function structuredConfident(fact:NormalizedFact,kind:'payment_receipt'|'order_record'|'product_listing'):boolean{
  if(fact.structuredKind!==kind)return false;
  if(fact.structuredConfidence!==undefined&&fact.structuredConfidence<0.8)return false;
  return fact.structuredFact?.kind===kind;
}

function structuredSpending(fact:NormalizedFact):SpendingRecord|undefined{
  const receipt=structuredConfident(fact,'payment_receipt')?fact.structuredFact:undefined,order=structuredConfident(fact,'order_record')?fact.structuredFact:undefined;
  const structured=receipt?.kind==='payment_receipt'?receipt:order?.kind==='order_record'?order:undefined;
  if(!structured)return undefined;
  const status='status' in structured?structured.status:undefined;
  if(status&&/退款|关闭|失败|取消|refund|closed|failed|cancelled/i.test(status))return undefined;
  if(!(structured.amount&&structured.amount>0))return undefined;
  const occurredAt=structured.occurredAt??fact.occurredAt;
  if(!Number.isFinite(Date.parse(occurredAt)))return undefined;
  return {
    evidenceIds:[fact.id],occurredAt:new Date(occurredAt).toISOString(),amount:structured.amount,currency:(structured.currency??'CNY').toUpperCase(),merchant:structured.merchant,
    itemSummary:structured.kind==='order_record'?structured.items.join('、'):'',basis:structured.kind==='order_record'?'structured_order':'structured_receipt',
    app:fact.appName||fact.appId||fact.source,excerpt:excerpt(fact.text),
  };
}

function textSpending(fact:NormalizedFact):SpendingRecord|undefined{
  const lines=fact.text.split(/\r?\n/).map(line=>line.trim());
  const index=lines.findIndex(line=>spendingLinePattern.test(line));
  if(index<0)return undefined;
  const money=[lines[index]!,lines[index+1]??''].join(' ').match(moneyPattern);
  if(!money)return undefined;
  const amount=Number(money[1]!.replace(/,/g,''));
  if(!(amount>0))return undefined;
  const merchantLine=lines.map(line=>line.match(merchantLinePattern)?.[1]?.trim()).find(Boolean);
  return {
    evidenceIds:[fact.id],occurredAt:fact.occurredAt,amount,currency:currencyBySymbol[money[0]!.trim()[0]!]??'CNY',
    merchant:merchantLine??(fact.appName||fact.appId||fact.source),itemSummary:'',basis:'text_pattern',app:fact.appName||fact.appId||fact.source,
    excerpt:excerpt(lines.slice(Math.max(0,index-2),index+3).join(' ')),
  };
}

function listingOf(fact:NormalizedFact):{title:string;price:number;currency:string}|undefined{
  const structured=structuredConfident(fact,'product_listing')&&fact.structuredFact?.kind==='product_listing'?fact.structuredFact:undefined;
  if(structured)return {title:structured.title,price:structured.price,currency:structured.currency};
  if(fact.pageKind!=='ecommerce_page')return undefined;
  const lines=fact.text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const priceLine=lines.find(line=>moneyPattern.test(line));
  if(!priceLine)return undefined;
  const price=Number(priceLine.match(moneyPattern)![1]!.replace(/,/g,''));
  const title=lines.find(line=>line!==priceLine&&line.length>=4&&line.length<=200&&!moneyPattern.test(line));
  if(!(price>0)||!title)return undefined;
  return {title,price,currency:'CNY'};
}

export async function querySpendingAndComparisonReadModel(store:FactReadStore,raw:FactReadRange,options:FactReadOptions={}):Promise<SpendingAndComparisonReadModel>{
  const window=await readWindow(store,raw,options),{range}=window;
  const transactions:SpendingRecord[]=[];
  const groups=new Map<string,ComparisonGroup&{key:string}>();
  for(const fact of window.facts){
    const transaction=structuredSpending(fact)??textSpending(fact);
    if(transaction){
      const duplicate=transactions.find(prior=>prior.amount===transaction.amount&&prior.merchant===transaction.merchant&&Math.abs(Date.parse(prior.occurredAt)-Date.parse(transaction.occurredAt))<10*60_000);
      if(duplicate)duplicate.evidenceIds.push(fact.id);else transactions.push(transaction);
    }
    const listing=listingOf(fact);
    if(listing){
      const key=normalizeKey(listing.title);
      if(key.length>=4){
        const group=groups.get(key)??{key,title:listing.title,priceMin:listing.price,priceMax:listing.price,currency:listing.currency,apps:[],listings:0,inquiryStage:false,evidenceIds:[]};
        group.priceMin=Math.min(group.priceMin,listing.price);group.priceMax=Math.max(group.priceMax,listing.price);group.listings++;
        const app=fact.appName||fact.appId||fact.source;
        if(!group.apps.includes(app))group.apps.push(app);
        if(inquiryPattern.test(fact.text))group.inquiryStage=true;
        group.evidenceIds.push(fact.id);
        groups.set(key,group);
      }
    }
  }
  transactions.sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt)||a.evidenceIds[0]!.localeCompare(b.evidenceIds[0]!));
  const comparison=[...groups.values()].sort((a,b)=>b.listings-a.listings||b.priceMax-b.priceMin||a.key.localeCompare(b.key)).slice(0,range.topN);
  const confirmedAmountByCurrency:Record<string,number>={};
  for(const transaction of transactions)confirmedAmountByCurrency[transaction.currency]=(confirmedAmountByCurrency[transaction.currency]??0)+Math.round(transaction.amount*100)/100;
  return {
    after:range.after,before:range.before,scannedFacts:window.facts.length,truncated:window.truncated,
    summary:{transactionCount:transactions.length,confirmedAmountByCurrency,comparisonGroupCount:groups.size,comparisonListings:[...groups.values()].reduce((sum,group)=>sum+group.listings,0)},
    transactions:transactions.slice(0,range.limit),comparison,
    evidenceIds:[...new Set([...transactions,...comparison].flatMap(record=>record.evidenceIds))],
  };
}

export interface CommitmentRecord{
  evidenceIds:string[];
  occurredAt:string;
  excerpt:string;
  app:string;
  source:string;
  owner:boolean;
  score:number;
  cues:{time?:string;action?:string;signal?:string};
}

export interface CommitmentReadModel{
  after:string;
  before:string;
  scannedFacts:number;
  truncated:boolean;
  summary:{commitmentCount:number;ownerCommitments:number;byApp:Record<string,number>};
  commitments:CommitmentRecord[];
  evidenceIds:string[];
}

const timeCue=/今天|明天|后天|今晚|明晚|周[一二三四五六日天]|本周|下周|星期[一二三四五六日天]|\d{1,2}[:：]\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\btomorrow\b|\btonight\b|\btoday\b|\b(?:next\s+)?(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\bnext week\b|\bby\s+(?:eod|tonight|tomorrow|\w+day)\b|\b\d{1,2}\s*(?:am|pm)\b/i;
const actionCue=/发给你|发我|发一下|发个|确认|见面|提交|付款|寄出|跟进|回复|打电话|联系|整理好|写完|做完|\bsend\b|\bconfirm\b|\bmeet\b|\bsubmit\b|\bpay\b|\bship\b|\bfollow up\b|\breply\b|\bcall\b|\bfinish\b|\bdeliver\b/i;
const signalCue=/约好|待办|记得|别忘了|不要忘|答应过|答应|截止|\bdeadline\b|\bDDL\b|\bTODO\b|\bpromise\b|\bremind me\b/i;
const NEGATED=/已经|已完成|已提交|已付款|已发|已寄|\balready\b|\bdone\b|\bcompleted\b/i;

/** Context item text may fuse a serialized notification payload; only its
 * human-readable title and text lines are evidence, never the JSON envelope. */
function readableLines(text:string):string[]{
  const lines:string[]=[];
  for(const line of text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)){
    if(!line.startsWith('{')){lines.push(line);continue;}
    try{
      const parsed=JSON.parse(line) as {notification?:{title?:unknown;text?:unknown}}|null;
      if(parsed?.notification&&typeof parsed.notification==='object')for(const value of [parsed.notification.title,parsed.notification.text])if(typeof value==='string'&&value.trim())lines.push(value.trim());
    }catch{/* plain braces text stays evidence */}
  }
  return lines;
}

function commitmentLines(fact:NormalizedFact):{text:string;owner:boolean}[]{
  const lines=readableLines(fact.text).map(text=>({text,owner:false}));
  const notification=fact.notification?[fact.notification.title,fact.notification.text,fact.notification.bigText,...(fact.notification.textLines??[])].filter((text):text is string=>typeof text==='string'&&text.trim().length>0).map(text=>({text,owner:false})):[];
  const messages=fact.structuredFact?.kind==='chat_session'?fact.structuredFact.messages.map(message=>({text:message.text,owner:message.isOwner})):[];
  return [...lines,...notification,...messages];
}

export async function queryCommitmentReadModel(store:FactReadStore,raw:FactReadRange,options:FactReadOptions={}):Promise<CommitmentReadModel>{
  const window=await readWindow(store,raw,options),{range}=window;
  const commitments:CommitmentRecord[]=[],seen=new Set<string>();
  for(const fact of window.facts){
    for(const line of commitmentLines(fact)){
      const text=excerpt(line.text,240);
      if(text.length<4||seen.has(normalizeKey(text)))continue;
      const time=text.match(timeCue)?.[0],action=text.match(actionCue)?.[0],signal=text.match(signalCue)?.[0];
      if(!action||!(time||signal)||NEGATED.test(text))continue;
      const score=(action?2:0)+(time?2:0)+(signal?2:0)+(fact.source==='note'?1:0)+(fact.source==='notification'?1:0)+(line.owner?1:0)-( /[?？]\s*$/.test(text)?2:0);
      if(score<4)continue;
      seen.add(normalizeKey(text));
      commitments.push({evidenceIds:[fact.id],occurredAt:fact.occurredAt,excerpt:text,app:fact.appName||fact.appId||fact.source,source:fact.source,owner:line.owner,score,cues:{...(time?{time}:{}),...(action?{action}:{}),...(signal?{signal}:{})}});
    }
  }
  commitments.sort((a,b)=>b.score-a.score||a.occurredAt.localeCompare(b.occurredAt)||a.excerpt.localeCompare(b.excerpt));
  const selected=commitments.slice(0,range.topN);
  const byApp:Record<string,number>={};
  for(const commitment of selected)byApp[commitment.app]=(byApp[commitment.app]??0)+1;
  return {
    after:range.after,before:range.before,scannedFacts:window.facts.length,truncated:window.truncated,
    summary:{commitmentCount:commitments.length,ownerCommitments:commitments.filter(commitment=>commitment.owner).length,byApp},
    commitments:selected,evidenceIds:[...new Set(selected.flatMap(commitment=>commitment.evidenceIds))],
  };
}

export interface ActivityAppSummary{
  appId:string;
  appName:string;
  durationMs:number;
  share:number;
  samples:number;
  sessionSegments:number;
}

export interface ActivityDaySummary{
  date:string;
  activeDurationMs:number;
  mediaPlaybackMs:number;
  topApps:{appId:string;appName:string;durationMs:number}[];
  captures:number;
}

export interface ActivitySummaryReadModel{
  after:string;
  before:string;
  timeZone:string;
  days:string[];
  truncated:boolean;
  scannedFacts:number;
  totalActiveDurationMs:number;
  totalMediaPlaybackMs:number;
  totalCaptures:number;
  capturesBySource:Record<string,number>;
  apps:ActivityAppSummary[];
  daily:ActivityDaySummary[];
  evidenceIds:string[];
}

export async function queryActivitySummaryReadModel(store:FactReadStore,raw:FactReadRange,options:FactReadOptions={}):Promise<ActivitySummaryReadModel>{
  const window=await readWindow(store,raw,options),{range,timeZone,facts}=window,reader=new FactStreamReader(store,options);
  const from=localDateKey(range.after,timeZone),to=localDateKey(new Date(Date.parse(range.before)-1).toISOString(),timeZone);
  const days=expandDateRange(from,to,366);
  const appMap=new Map<string,{appId:string;appName:string;durationMs:number;samples:number;starts:{start:number;end:number}[]}>();
  const dailyMap=new Map<string,{activeDurationMs:number;mediaPlaybackMs:number;captures:number;apps:Map<string,{appId:string;appName:string;durationMs:number}>}>();
  for(const date of days)dailyMap.set(date,{activeDurationMs:0,mediaPlaybackMs:0,captures:0,apps:new Map()});
  let totalMediaPlaybackMs=0;
  for await(const fact of reader.durationFactsByDay({from,to,timeZone,...(options.sourceIds!==undefined?{sourceIds:options.sourceIds}:{})})){
    if(fact.durationMs<=0)continue;
    if(range.deviceId&&fact.deviceId!==range.deviceId)continue;
    if(range.appId&&fact.appId!==range.appId)continue;
    const day=dailyMap.get(fact.date);
    if(fact.source==='media'){totalMediaPlaybackMs+=fact.durationMs;if(day)day.mediaPlaybackMs+=fact.durationMs;continue;}
    const key=fact.appId||fact.appName||'unknown';
    const app=appMap.get(key)??{appId:fact.appId,appName:fact.appName||fact.appId||'unknown',durationMs:0,samples:0,starts:[]};
    app.durationMs+=fact.durationMs;app.samples++;
    app.starts.push({start:Date.parse(fact.startAt),end:Date.parse(fact.startAt)+fact.durationMs});
    appMap.set(key,app);
    if(day){day.activeDurationMs+=fact.durationMs;const dayApp=day.apps.get(key)??{appId:fact.appId,appName:app.appName,durationMs:0};dayApp.durationMs+=fact.durationMs;day.apps.set(key,dayApp);}
  }
  const totalActiveDurationMs=[...appMap.values()].reduce((sum,app)=>sum+app.durationMs,0);
  const apps:ActivityAppSummary[]=[...appMap.values()].map(app=>{
    const sorted=[...app.starts].sort((a,b)=>a.start-b.start);
    let sessionSegments=0,previousEnd=-Infinity;
    for(const interval of sorted){if(interval.start-previousEnd>SESSION_GAP_MS)sessionSegments++;previousEnd=Math.max(previousEnd,interval.end);}
    return {appId:app.appId,appName:app.appName,durationMs:app.durationMs,share:totalActiveDurationMs>0?Math.round(app.durationMs/totalActiveDurationMs*1000)/1000:0,samples:app.samples,sessionSegments};
  }).sort((a,b)=>b.durationMs-a.durationMs||a.appId.localeCompare(b.appId)).slice(0,range.topN);
  const capturesBySource:Record<string,number>={};
  for(const fact of facts){
    capturesBySource[fact.source]=(capturesBySource[fact.source]??0)+1;
    const day=dailyMap.get(localDateKey(fact.occurredAt,timeZone));
    if(day)day.captures++;
  }
  return {
    after:range.after,before:range.before,timeZone,days,truncated:window.truncated,scannedFacts:facts.length,totalActiveDurationMs,totalMediaPlaybackMs,totalCaptures:facts.length,capturesBySource,apps,
    daily:days.map(date=>{const day=dailyMap.get(date)!;return {date,activeDurationMs:day.activeDurationMs,mediaPlaybackMs:day.mediaPlaybackMs,captures:day.captures,topApps:[...day.apps.values()].sort((a,b)=>b.durationMs-a.durationMs||a.appId.localeCompare(b.appId)).slice(0,5)};}),
    evidenceIds:[...new Set(facts.map(fact=>fact.id))].slice(0,range.limit),
  };
}
