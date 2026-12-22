import type {AppLayoutParseInput,AppLayoutParseResult,StructuredMobileFact} from '@mote/shared';
import {byOwnId,flattenLayoutTree,ocrLayoutLines,ocrLinesInside,result,textInside,type LayoutText} from './parser-utils.js';
import {idlefishEmptyPriceRegion} from './surfaces.js';

const parserId='idlefish-layout';
const parserVersion='1.2.0';
const ignored=/^(?:闲鱼|返回|分享|更多|关注|搜索|首页|消息|我的|我想要|立即购买|收藏|留言|出价|卖同款)$/;
type ProductFact=Extract<StructuredMobileFact,{kind:'product_listing'}>;

function priceFrom(text:string):number|undefined{
  const match=text.match(/[¥￥]\s*(\d[\d,]*(?:\.\d{1,2})?)/)??text.match(/(?:价格|售价|到手价)\s*[:：]?\s*(?:[¥￥]\s*)?(\d[\d,]*(?:\.\d{1,2})?)/);
  if(!match)return undefined;
  const value=Number(match[1]!.replace(/,/g,''));
  return Number.isFinite(value)&&value>0&&value<=1_000_000_000?value:undefined;
}

function semanticPriceFrom(text:string):number|undefined{
  const direct=priceFrom(text);
  if(direct!==undefined)return direct;
  const match=text.match(/(\d[\d,]*(?:\.\d{1,2})?)\s*元(?:\s|$)/);
  if(!match)return undefined;
  const value=Number(match[1]!.replace(/,/g,''));
  return Number.isFinite(value)&&value>0&&value<=1_000_000_000?value:undefined;
}

function conditionFrom(text:string):string|undefined{
  return text.match(/(?:全新未拆封|全新|几乎全新|轻微使用痕迹|明显使用痕迹|九五新|九成新|九新|八成新|八新)/)?.[0];
}

function aggregateText(entries:readonly LayoutText[]):string{
  return textInside(entries,'desc_root_layout').filter(entry=>entry.source==='text').map(entry=>entry.text).join('\n');
}

function titleFromAggregate(text:string,seller?:string):string|undefined{
  return text.split(/\n+/).map(line=>line.trim()).find(line=>line.length>=4&&line.length<=200&&line!==seller&&!/^(?:价格|售价|到手价|成色|位置|所在地|发货地|卖家|运费|包邮|全新|几乎全新|轻微使用痕迹|明显使用痕迹)/.test(line)&&!priceFrom(line));
}

function parseTree(entries:readonly LayoutText[],regionPrice?:number):ProductFact|undefined{
  const aggregate=aggregateText(entries),seller=byOwnId(entries,/^(?:user_info_nick|seller_name|seller)$/)?.text;
  const explicitTitle=entries.find(entry=>entry.id==='title'&&!entry.ancestors.includes('search_shade')&&!ignored.test(entry.text))?.text;
  const title=titleFromAggregate(aggregate,seller)??explicitTitle;
  const price=priceFrom(aggregate)??priceFrom(textInside(entries,'detail_price_layout').map(entry=>entry.text).join(' '))??regionPrice;
  if(!title||!price)return undefined;
  const location=byOwnId(entries,/^(?:user_info_aoi_info|location|location_text)$/)?.text.replace(/^(?:位置|所在地|发货地)[:：]?\s*/,'');
  const condition=conditionFrom(aggregate);
  return {kind:'product_listing',app:'com.taobao.idlefish',title,price,currency:'CNY',...(seller?{seller}:{}),...(location?{location}:{}),...(condition?{condition}:{}),...(aggregate?{description:aggregate.slice(0,10000)}:{})};
}

/** Flutter and other canvas surfaces expose plain semantic labels without
 * native view ids; detail and inquiry pages still carry commerce markers. */
const detailMarker=/想要|拍下|立即购买|包邮|自提|全新|成色|验货宝|超赞|低价|小刀|秒发|发货|卖家|宝贝|聊一聊|询价|免费送|闲置/;
const detailCta=/我想要|立即购买|拍下|聊一聊|发送|询价/;
const chromeLine=/^(?:首页|推荐|关注|搜索|消息|我的|发布|闲鱼|返回|分享|更多|收藏|留言|出价|卖同款|综合|销量|价格|筛选|最新|人气)(?:\s|$)/;

function semanticLines(entries:readonly LayoutText[]):string[]{
  const seen=new Set<string>();
  return entries.filter(entry=>entry.source!=='ocr').map(entry=>entry.text.trim()).filter(text=>text&&!seen.has(text)&&seen.add(text));
}

function parseSemantic(lines:string[],packageName:string):ProductFact|undefined{
  const visible=lines.filter(line=>!chromeLine.test(line)),body=visible.filter(line=>!ignored.test(line));
  const priceLines=body.filter(line=>semanticPriceFrom(line)!==undefined&&!/搜索/.test(line));
  // A feed lists several listings; a detail or inquiry page shows one with its call to action.
  if(!priceLines.length||priceLines.length>2||!detailCta.test(lines.join('\n')))return undefined;
  const markers=new Set(body.flatMap(line=>line.match(new RegExp(detailMarker.source,'g'))??[]));
  if(markers.size<2)return undefined;
  const priceLine=priceLines[0]!,price=semanticPriceFrom(priceLine)!;
  const labeled=(label:RegExp)=>body.map(line=>line.match(label)?.[1]?.trim()).find(Boolean);
  const seller=labeled(/^(?:卖家|卖家昵称)[:：\s]+(\S+)/),location=labeled(/^(?:位置|所在地|发货地)[:：\s]+(.+)$/);
  const candidates=body.filter(line=>line!==priceLine&&line.length>=4&&line.length<=200&&line!==seller&&!semanticPriceFrom(line)&&!/^(?:价格|售价|到手价|成色|位置|所在地|发货地|卖家)/.test(line)&&!/^(?:我想要|立即购买|包邮|自提|全新|成色|验货宝)$/.test(line));
  const priceIndex=body.indexOf(priceLine);
  const title=candidates.find(line=>body.indexOf(line)<priceIndex)??candidates.find(line=>body.indexOf(line)>priceIndex);
  if(!title)return undefined;
  const description=visible.join('\n').slice(0,10000),condition=conditionFrom(description);
  return {kind:'product_listing',app:packageName,title,price,currency:'CNY',...(seller?{seller}:{}),...(location?{location}:{}),...(condition?{condition}:{}),...(description?{description}:{})};
}

function parseOcr(input:AppLayoutParseInput):ProductFact|undefined{
  const lines=ocrLayoutLines(input).filter(line=>line.bbox.y>=0.06&&line.bbox.y<0.93&&!ignored.test(line.text));
  const priceLine=lines.find(line=>priceFrom(line.text)!==undefined&&!/搜索/.test(line.text));
  const price=priceLine?priceFrom(priceLine.text):undefined;
  if(!priceLine||!price)return undefined;
  const titleLines=lines.filter(line=>line!==priceLine&&line.text.length>=4&&line.text.length<=200&&Math.abs(line.bbox.y-priceLine.bbox.y)<0.32&&!/^(?:价格|售价|到手价|成色|位置|所在地|发货地|卖家)/.test(line.text)&&!/搜索|我想要|立即购买/.test(line.text));
  const title=(titleLines.filter(line=>line.bbox.y>priceLine.bbox.y&&line.bbox.y-priceLine.bbox.y<0.14).sort((a,b)=>a.bbox.y-b.bbox.y)[0]??titleLines.filter(line=>line.bbox.y<priceLine.bbox.y).sort((a,b)=>b.bbox.y-a.bbox.y)[0])?.text;
  if(!title)return undefined;
  const labeled=(label:RegExp)=>lines.map(line=>line.text.match(label)?.[1]?.trim()).find(Boolean);
  const seller=labeled(/^(?:卖家|卖家昵称)[:：]?\s*(\S+)/),location=labeled(/^(?:位置|所在地|发货地)[:：]?\s*(.+)$/);
  const description=lines.filter(line=>Math.abs(line.bbox.y-priceLine.bbox.y)<0.35).map(line=>line.text).join('\n').slice(0,10000);
  const condition=conditionFrom(description);
  return {kind:'product_listing',app:input.packageName,title,price,currency:'CNY',...(seller?{seller}:{}),...(location?{location}:{}),...(condition?{condition}:{}),...(description?{description}:{})};
}

export function parseIdlefishLayout(input:AppLayoutParseInput):AppLayoutParseResult{
  if(input.packageName!=='com.taobao.idlefish')return result(parserId,parserVersion,false,0);
  const tree=flattenLayoutTree(input),activity=input.activityName??'',detailActivity=/(?:DetailActivity|FishFlutterBoostActivity)/i.test(activity),detailTree=tree.some(entry=>['desc_root_layout','detail_price_layout','user_info_nick'].includes(entry.id));
  if(/(?:maincontainer\.activity\.MainActivity|home\.activity\.InitActivity)/i.test(activity)||!detailActivity&&!detailTree&&!input.ocrBoxes?.length&&!tree.length)return result(parserId,parserVersion,false,0);
  const fact=parseTree(tree);
  if(fact)return result(parserId,parserVersion,true,fact.seller?0.97:0.92,'ui_tree',fact);
  const region=idlefishEmptyPriceRegion(input);
  if(region){
    const price=ocrLinesInside(input,region).map(line=>priceFrom(line.text)).find(Boolean);
    const hybrid=price&&parseTree(tree,price);
    return hybrid?result(parserId,parserVersion,true,0.9,'hybrid',hybrid):result(parserId,parserVersion,false,0.2,'ui_tree',undefined,['product_title_or_price_missing']);
  }
  const semantic=parseSemantic(semanticLines(tree),input.packageName);
  if(semantic)return result(parserId,parserVersion,true,semantic.seller?0.88:0.84,'ui_tree',semantic);
  // A pinned Flutter inquiry header can expose just a price, freight and
  // purchase button. The adjacent OCR lines are shipping terms or chat.
  const header=tree.filter(entry=>entry.source==='contentDesc'&&entry.bbox&&entry.bbox.y<0.2).map(entry=>entry.text.replace(/\u200b/g,''));
  if(header.some(line=>priceFrom(line))&&header.some(line=>line.includes('运费'))&&header.some(line=>detailCta.test(line)))
    return result(parserId,parserVersion,false,0.2,'ui_tree',undefined,['inquiry_title_missing']);
  const ocr=parseOcr(input);
  if(ocr)return result(parserId,parserVersion,true,0.87,'ocr',ocr);
  return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,[...(!detailActivity&&!detailTree?['detail_page_unconfirmed']:[]),'product_title_or_price_missing']);
}
