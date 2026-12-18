import type {AppLayoutParseInput,AppLayoutParseResult} from '@mote/shared';
import {extractKeyValueRows,groupOcrLines} from './geometry.js';

const parserId='payment-receipt-ocr';
const parserVersion='1.0.0';
const supportedApps=new Set(['com.tencent.mm','com.eg.android.AlipayGphone']);
const merchantLabels=['商户全称',String.fromCodePoint(21830,25143,21517,31216),'收款商户','收款方','商户','商家'];
const timeLabels=['交易时间','支付时间','付款时间','成交时间',String.fromCodePoint(21019,24314,26102,38388)];

function valueFor(rows:ReturnType<typeof extractKeyValueRows>,labels:readonly string[]):string|undefined{
  for(const label of labels){
    const row=rows.find(candidate=>candidate.key.replace(/\s/g,'')===label);
    if(row?.value.trim())return row.value.trim();
  }
  return undefined;
}

function parseOccurredAt(raw:string|undefined,capturedAt:string|undefined):string|undefined{
  if(!raw)return undefined;
  const match=raw.match(/(20\d{2})[年/-](\d{1,2})[月/-](\d{1,2})日?\s*(\d{1,2})[:：](\d{2})(?::(\d{2}))?/);
  if(!match)return undefined;
  const [,year,month,day,hour,minute,second='00']=match;
  const offset=capturedAt?.match(/(?:Z|[+-]\d{2}:?\d{2})$/)?.[0]??'+08:00';
  const normalizedOffset=offset==='Z'?'Z':offset.includes(':')?offset:`${offset.slice(0,3)}:${offset.slice(3)}`;
  const iso=`${year}-${month.padStart(2,'0')}-${day.padStart(2,'0')}T${hour.padStart(2,'0')}:${minute}:${second}${normalizedOffset}`;
  const parsed=new Date(iso);
  return Number.isFinite(parsed.getTime())?parsed.toISOString():undefined;
}

function fallbackMerchant(lines:ReturnType<typeof groupOcrLines>,amountText:string):string|undefined{
  const paidTo=lines.map(line=>line.text.match(/^(?:付款给|支付给|收款方)[:：]?\s*(.+)$/)?.[1]).find(Boolean);
  if(paidTo)return paidTo.trim();
  const amountIndex=lines.findIndex(line=>line.text===amountText||line.text.includes(amountText));
  const candidates=lines.filter((line,index)=>Math.abs(index-amountIndex)<=2&&!/[¥￥]|支付成功|付款成功|交易成功|支付完成|账单详情|付款方式|交易时间|交易单号|商户单号/.test(line.text));
  return candidates.sort((a,b)=>Math.abs(a.bbox.y-(lines[amountIndex]?.bbox.y??0))-Math.abs(b.bbox.y-(lines[amountIndex]?.bbox.y??0)))[0]?.text.trim()||undefined;
}

export function parsePaymentReceiptOcr(input:AppLayoutParseInput):AppLayoutParseResult{
  if(!supportedApps.has(input.packageName))return {matched:false,parserId,parserVersion,confidence:0};
  const boxes=input.ocrBoxes??[];
  if(!boxes.length)return {matched:false,parserId,parserVersion,confidence:0,diagnostics:['ocr_boxes_missing']};
  const lines=groupOcrLines(boxes),rows=extractKeyValueRows(boxes);
  const amountLine=lines.find(line=>/(?:¥|￥)\s*\d[\d,]*(?:\.\d{1,2})?/.test(line.text));
  const amountMatch=amountLine?.text.match(/(?:¥|￥)\s*(\d[\d,]*(?:\.\d{1,2})?)/);
  const amount=amountMatch?Number(amountMatch[1]!.replace(/,/g,'')):NaN;
  const merchant=valueFor(rows,merchantLabels)??fallbackMerchant(lines,amountLine?.text??'');
  const diagnostics:string[]=[];
  if(!Number.isFinite(amount)||amount<=0)diagnostics.push('amount_missing');
  if(!merchant)diagnostics.push('merchant_missing');
  if(diagnostics.length)return {matched:false,parserId,parserVersion,confidence:0.25,diagnostics};
  const paymentMethod=valueFor(rows,['付款方式','支付方式','扣款方式']);
  const orderId=valueFor(rows,['交易单号','支付宝交易号','商户单号','订单号']);
  const occurredAt=parseOccurredAt(valueFor(rows,timeLabels),input.capturedAt);
  const status=lines.map(line=>line.text).find(text=>/支付成功|付款成功|交易成功|支付完成|已完成|交易关闭|已退款|支付失败/.test(text));
  return {
    matched:true,parserId,parserVersion,confidence:occurredAt&&orderId?0.98:occurredAt?0.94:0.86,
    ...(!occurredAt?{diagnostics:['occurred_at_unresolved']}:{}) ,
    fact:{kind:'payment_receipt',app:input.packageName,amount:amount!,currency:'CNY',merchant:merchant!,
      ...(paymentMethod?{paymentMethod}:{}),...(orderId?{orderId}:{}),...(status?{status}:{}),...(occurredAt?{occurredAt}:{})},
  };
}
