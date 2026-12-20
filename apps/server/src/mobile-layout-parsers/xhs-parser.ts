import type {AppLayoutParseInput,AppLayoutParseResult,StructuredMobileFact} from '@mote/shared';
import {byOwnId,centerX,cleanMetric,extractTags,flattenLayoutTree,ocrLayoutLines,result,unique,type LayoutText} from './parser-utils.js';
import {isCenteredTimestampPill} from './geometry.js';

const parserId='xhs-layout';
const parserVersion='1.0.0';
const ignored=/^(?:小红书|返回|分享|更多|关注|搜索|评论|点赞|收藏|说点什么|发送|首页|购物|消息|我)$/;
type ContentFact=Extract<StructuredMobileFact,{kind:'content_view'}>;
type ContentStats=NonNullable<ContentFact['stats']>;

function detailCandidate(input:AppLayoutParseInput,tree:readonly LayoutText[]):boolean{
  return /NoteDetailActivity/i.test(input.activityName??'')||tree.some(entry=>/^(?:nickNameTV|note_title|note_content)$/.test(entry.id));
}

function detailStats(entries:readonly LayoutText[]):ContentStats|undefined{
  const stats:ContentStats={};
  for(const entry of entries){
    for(const [key,pattern] of [['likes',/^(?:点赞|赞)[：:\s]*([\d.,]+[万亿wWkK]?)/],['collects',/^(?:收藏)[：:\s]*([\d.,]+[万亿wWkK]?)/],['comments',/^(?:评论)[：:\s]*([\d.,]+[万亿wWkK]?)/],['shares',/^(?:分享)[：:\s]*([\d.,]+[万亿wWkK]?)/]] as const){
      const value=cleanMetric(entry.text.match(pattern)?.[1]);
      if(value)stats[key]=value;
    }
  }
  return Object.keys(stats).length?stats:undefined;
}

function parseDetailTree(tree:readonly LayoutText[]):ContentFact|undefined{
  const author=byOwnId(tree,'nickNameTV')?.text??byOwnId(tree,/^(?:author|author_name|nickname)$/)?.text;
  const explicitTitle=byOwnId(tree,/^(?:note_title|title|headline)$/);
  const explicitBody=byOwnId(tree,/^(?:note_content|content|body|description)$/);
  const candidates=tree.filter(entry=>entry.source==='text'&&entry.bbox&&entry.bbox.x<=0.12&&entry.bbox.y>=0.22&&entry.bbox.y<0.92&&entry.bbox.w>=0.5&&!entry.clickable&&!ignored.test(entry.text));
  const body=explicitBody??candidates.filter(entry=>entry.text.length>=12&&entry.bbox!.h>=0.025).sort((a,b)=>b.text.length-a.text.length||a.bbox!.y-b.bbox!.y)[0];
  const title=explicitTitle??candidates.filter(entry=>entry!==body&&entry.text.length>=2&&entry.text.length<=180&&entry.bbox!.h<0.075&&(!body||entry.bbox!.y<body.bbox!.y)).sort((a,b)=>(body?b.bbox!.y-a.bbox!.y:a.bbox!.y-b.bbox!.y))[0];
  if(!title)return undefined;
  const bodyPreview=body&&body!==title?body.text:undefined;
  const url=tree.map(entry=>entry.text.match(/https?:\/\/[^\s<>"']+/i)?.[0]).find(Boolean)?.replace(/[，。！？；、)\]}]+$/g,'');
  const tags=extractTags(bodyPreview);
  const stats=detailStats(tree);
  return {kind:'content_view',app:'com.xingin.xhs',title:title.text,...(author?{author}:{}),...(url?{url}:{}),...(bodyPreview?{bodyPreview}:{}),pageKind:'note',...(tags.length?{tags}:{}),...(stats?{stats}:{})};
}

function parseDetailOcr(input:AppLayoutParseInput):ContentFact|undefined{
  const lines=ocrLayoutLines(input).filter(line=>line.bbox.y>=0.08&&line.bbox.y<0.91&&!ignored.test(line.text)&&!isCenteredTimestampPill(line));
  const title=lines.find(line=>line.bbox.x<0.14&&line.bbox.w>0.35&&line.bbox.h>=0.016&&line.text.length>=2&&line.text.length<=180&&lines.some(other=>other.bbox.y>line.bbox.y&&other.text.length>=12));
  if(!title)return undefined;
  const author=lines.find(line=>line.bbox.y<title.bbox.y&&line.bbox.y<0.24&&line.bbox.x>0.12&&line.bbox.x<0.5&&line.text.length<=40&&!/关注/.test(line.text))?.text;
  const body=lines.filter(line=>line.bbox.y>title.bbox.y&&line.bbox.x<0.16&&line.text.length>=4).map(line=>line.text).join('\n').slice(0,10000);
  const tags=extractTags(body);
  return {kind:'content_view',app:'com.xingin.xhs',title:title.text,...(author?{author}:{}),...(body?{bodyPreview:body}:{}),pageKind:'note',...(tags.length?{tags}:{})};
}

function feedItems(entries:readonly LayoutText[]):Extract<StructuredMobileFact,{kind:'content_feed'}>['items']{
  const sorted=entries.filter(entry=>entry.bbox&&entry.bbox.y>=0.16&&entry.bbox.y<0.91&&entry.bbox.w>=0.12&&entry.text.length>=4&&!ignored.test(entry.text)&&!/^(?:\d+(?:\.\d+)?[万亿wWkK]?|关注)$/.test(entry.text)).sort((a,b)=>a.bbox!.y-b.bbox!.y||a.bbox!.x-b.bbox!.x);
  const items:Extract<StructuredMobileFact,{kind:'content_feed'}>['items']=[],claimed=new Set<LayoutText>();
  for(const title of sorted){
    if(claimed.has(title)||items.some(item=>item.title===title.text))continue;
    const sameColumn=entries.filter(entry=>entry!==title&&entry.bbox&&Math.abs(centerX(entry)-centerX(title))<0.3&&entry.bbox.y>=title.bbox!.y&&entry.bbox.y-title.bbox!.y<0.13);
    const authorEntry=sameColumn.filter(entry=>entry.text.length<=40&&!/^\d/.test(entry.text)&&entry.bbox!.y>title.bbox!.y).sort((a,b)=>a.bbox!.y-b.bbox!.y)[0];
    if(authorEntry)claimed.add(authorEntry);
    const author=authorEntry?.text,interaction=sameColumn.map(entry=>cleanMetric(entry.text)).find(Boolean);
    items.push({title:title.text,...(author&&author!==title.text?{author}:{}),...(interaction?{interaction}:{})});
    if(items.length>=40)break;
  }
  return items;
}

export function parseXhsLayout(input:AppLayoutParseInput):AppLayoutParseResult{
  if(input.packageName!=='com.xingin.xhs')return result(parserId,parserVersion,false,0);
  const tree=flattenLayoutTree(input);
  if(detailCandidate(input,tree)){
    const treeFact=parseDetailTree(tree),fact=treeFact??parseDetailOcr(input);
    return fact?result(parserId,parserVersion,true,treeFact?0.97:0.86,treeFact?'ui_tree':'ocr',fact):result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['note_title_missing']);
  }
  if(/IndexActivityV2/i.test(input.activityName??'')||tree.length||input.ocrBoxes?.length){
    let items=feedItems(tree),channel:'ui_tree'|'ocr'='ui_tree';
    if(!items.length){items=feedItems((input.ocrBoxes??[]).map(box=>({text:box.text,bbox:box.bbox,id:'',ancestors:[],className:'',clickable:false,source:'ocr' as const})));channel='ocr';}
    const uniqueItems=unique(items.map(item=>item.title));
    items=items.filter((item,index)=>uniqueItems.indexOf(item.title)===index);
    if(items.length)return result(parserId,parserVersion,true,channel==='ui_tree'?0.91:0.84,channel,{kind:'content_feed',app:input.packageName,title:'小红书推荐流',pageKind:'recommendations',items});
    return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['feed_cards_missing']);
  }
  return result(parserId,parserVersion,false,0);
}
