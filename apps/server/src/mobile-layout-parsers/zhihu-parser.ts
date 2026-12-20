import type {AppLayoutParseInput,AppLayoutParseResult,StructuredMobileFact} from '@mote/shared';
import {byOwnId,flattenLayoutTree,ocrLayoutLines,result,type LayoutText} from './parser-utils.js';

const parserId='zhihu-layout';
const parserVersion='1.0.0';
const ignored=/^(?:知乎|返回|分享|更多|关注|搜索|评论|点赞|收藏|赞同|喜欢|写回答|邀请回答|首页|会员|消息|我的|发布)$/;
const urlPattern=/https?:\/\/[^\s<>"']+/i;
type ContentFact=Extract<StructuredMobileFact,{kind:'content_view'}>;
type FeedFact=Extract<StructuredMobileFact,{kind:'content_feed'}>;

function authorFrom(entries:readonly LayoutText[]):string|undefined{
  const explicit=byOwnId(entries,/^(?:author|author_name|nickname|name)$/)?.text;
  const labeled=entries.map(entry=>entry.text.match(/^(?:作者|答主|知乎用户)[:：]?\s*(\S+)/)?.[1]).find(Boolean);
  return explicit??labeled;
}

function parseDetail(entries:readonly LayoutText[],channel:'ui_tree'|'ocr'):ContentFact|undefined{
  const explicitTitle=byOwnId(entries,/^(?:question_title|title|headline|info_title)$/);
  const title=entries.filter(entry=>entry.bbox&&entry.bbox.x<=0.1&&entry.bbox.y>=0.05&&entry.bbox.y<0.36&&entry.bbox.w>=0.55&&entry.text.length>=4&&!entry.clickable&&!ignored.test(entry.text)).sort((a,b)=>a.bbox!.y-b.bbox!.y)[0]??explicitTitle;
  if(!title)return undefined;
  const explicitBody=byOwnId(entries,/^(?:content|body|article|answer_content|description)$/);
  const bodyParts=explicitBody?[explicitBody.text]:entries.filter(entry=>entry!==title&&entry.bbox&&entry.bbox.x<=0.1&&entry.bbox.y>=title.bbox!.y+title.bbox!.h&&entry.bbox.y<0.86&&entry.bbox.w>=0.55&&entry.text.length>=12&&!entry.clickable&&!ignored.test(entry.text)).sort((a,b)=>a.bbox!.y-b.bbox!.y).map(entry=>entry.text);
  const bodyPreview=bodyParts.join('\n').trim().slice(0,10000);
  const url=entries.map(entry=>entry.text.match(urlPattern)?.[0]).find(Boolean)?.replace(/[，。！？；、)\]}]+$/g,'');
  const author=authorFrom(entries);
  if(channel==='ui_tree'&&!bodyPreview&&title.text.length<4)return undefined;
  return {kind:'content_view',app:'com.zhihu.android',title:title.text,...(author?{author}:{}),...(url?{url}:{}),...(bodyPreview?{bodyPreview}:{}),pageKind:'qa'};
}

function feedItems(entries:readonly LayoutText[]):FeedFact['items']{
  const candidates=entries.filter(entry=>entry.bbox&&entry.bbox.x<=0.16&&entry.bbox.y>=0.18&&entry.bbox.y<0.9&&entry.bbox.w>=0.3&&entry.text.length>=8&&!ignored.test(entry.text)).sort((a,b)=>a.bbox!.y-b.bbox!.y);
  const items:FeedFact['items']=[];
  for(const entry of candidates){
    if(items.some(item=>item.title===entry.text))continue;
    const nearby=entries.filter(other=>other!==entry&&other.bbox&&Math.abs(other.bbox.x-entry.bbox!.x)<0.08&&other.bbox.y>=entry.bbox!.y&&other.bbox.y-entry.bbox!.y<0.1);
    const summary=nearby.filter(other=>other.text.length>=8).sort((a,b)=>a.bbox!.y-b.bbox!.y)[0]?.text;
    items.push({title:entry.text,...(summary&&summary!==entry.text?{summary}:{} )});
    if(items.length>=40)break;
  }
  return items;
}

export function parseZhihuLayout(input:AppLayoutParseInput):AppLayoutParseResult{
  if(input.packageName!=='com.zhihu.android')return result(parserId,parserVersion,false,0);
  const tree=flattenLayoutTree(input),isMain=/MainActivity/i.test(input.activityName??'');
  if(isMain){
    let items=feedItems(tree),channel:'ui_tree'|'ocr'='ui_tree';
    if(!items.length){items=feedItems(ocrLayoutLines(input).map(line=>({text:line.text,bbox:line.bbox,id:'',ancestors:[],className:'',clickable:false,source:'ocr' as const})));channel='ocr';}
    if(items.length)return result(parserId,parserVersion,true,channel==='ui_tree'?0.9:0.83,channel,{kind:'content_feed',app:input.packageName,title:'知乎信息流',pageKind:'recommendations',items});
    return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['feed_cards_missing']);
  }
  let fact=parseDetail(tree,'ui_tree'),channel:'ui_tree'|'ocr'='ui_tree';
  if(!fact){const ocr=ocrLayoutLines(input).map(line=>({text:line.text,bbox:line.bbox,id:'',ancestors:[],className:'',clickable:false,source:'ocr' as const}));fact=parseDetail(ocr,'ocr');channel='ocr';}
  if(fact)return result(parserId,parserVersion,true,channel==='ui_tree'?0.96:0.86,channel,fact);
  return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['question_title_missing']);
}
