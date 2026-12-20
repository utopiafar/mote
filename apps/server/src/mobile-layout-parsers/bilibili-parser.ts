import type {AppLayoutParseInput,AppLayoutParseResult,StructuredMobileFact} from '@mote/shared';
import {byOwnId,cleanMetric,extractTags,flattenLayoutTree,ocrLayoutLines,result,textInside,type LayoutText} from './parser-utils.js';

const parserId='bilibili-layout';
const parserVersion='1.0.0';
const ignored=/^(?:哔哩哔哩|返回|分享|更多|关注|搜索|评论|点赞|投币|收藏|弹幕|简介|首页|动态|会员购|我的)$/;
type MediaFact=Extract<StructuredMobileFact,{kind:'media_view'}>;
type MediaStats=NonNullable<MediaFact['stats']>;

function firstMetric(entries:readonly LayoutText[],ids:readonly string[]):string|undefined{
  for(const id of ids){
    const own=byOwnId(entries,id)?.text;
    const descendants=textInside(entries,id).map(entry=>entry.text);
    for(const value of [own,...descendants]){const metric=cleanMetric(value);if(metric)return metric;}
  }
  return undefined;
}

function statsFromTree(entries:readonly LayoutText[]):MediaStats|undefined{
  const stats:MediaStats={
    views:firstMetric(entries,['views','info_views']),danmaku:firstMetric(entries,['danmakus','info_danmakus']),
    likes:firstMetric(entries,['like_num','frame_like']),coins:firstMetric(entries,['coin_num','frame_coin']),
    favorites:firstMetric(entries,['fav_num','frame_fav']),shares:firstMetric(entries,['share_num','frame_share']),comments:firstMetric(entries,['comment_num']),
  };
  for(const key of Object.keys(stats) as Array<keyof MediaStats>)if(!stats[key])delete stats[key];
  return Object.keys(stats).length?stats:undefined;
}

function parseTree(entries:readonly LayoutText[]):MediaFact|undefined{
  const views=byOwnId(entries,'views')??byOwnId(entries,'info_views');
  const titles=entries.filter(entry=>entry.id==='title'&&entry.text.length>=4&&!ignored.test(entry.text));
  const title=titles.sort((a,b)=>{
    if(views?.bbox&&a.bbox&&b.bbox)return Math.abs(a.bbox.y-views.bbox.y)-Math.abs(b.bbox.y-views.bbox.y);
    return (a.bbox?.y??0)-(b.bbox?.y??0);
  })[0];
  if(!title)return undefined;
  const author=textInside(entries,'author_layout').find(entry=>entry.source==='text'&&entry.text.length<=100&&!/^(?:关注|私信)$/.test(entry.text))?.text??byOwnId(entries,/^(?:up_name|author_name|author)$/)?.text;
  const description=byOwnId(entries,/^(?:desc|description|intro)$/)?.text;
  const stats=statsFromTree(entries),tags=extractTags(description);
  return {kind:'media_view',app:'tv.danmaku.bili',title:title.text,...(author?{author}:{}),...(description?{bodyPreview:description.slice(0,10000)}:{}),...(stats?{stats}:{}),...(tags.length?{tags}:{}),pageKind:'video'};
}

function labeledMetric(entries:readonly LayoutText[],label:RegExp):string|undefined{
  for(const entry of entries){
    const match=entry.text.match(label);
    if(match)return cleanMetric(match[1]);
  }
  return undefined;
}

function parseOcr(input:AppLayoutParseInput):MediaFact|undefined{
  const entries=ocrLayoutLines(input).map(line=>({text:line.text,bbox:line.bbox,id:'',ancestors:[],className:'',clickable:false,source:'ocr' as const}));
  const content=entries.filter(entry=>entry.bbox.y>=0.3&&entry.bbox.y<0.88&&!ignored.test(entry.text));
  const title=content.find(entry=>entry.bbox.x<0.12&&entry.bbox.w>=0.35&&entry.text.length>=4&&!/评论|回复/.test(entry.text)&&!/^(?:\d|播放|点赞|投币|收藏|分享|弹幕)/.test(entry.text));
  if(!title)return undefined;
  const author=entries.map(entry=>entry.text.match(/^(?:UP主|up主|作者)[:：]?\s*(\S+)/)?.[1]).find(Boolean);
  const stats:MediaStats={views:labeledMetric(entries,/播放[:：\s]*([\d.,]+[万亿wWkK]?)/),likes:labeledMetric(entries,/点赞[:：\s]*([\d.,]+[万亿wWkK]?)/),coins:labeledMetric(entries,/投币[:：\s]*([\d.,]+[万亿wWkK]?)/),favorites:labeledMetric(entries,/收藏[:：\s]*([\d.,]+[万亿wWkK]?)/),shares:labeledMetric(entries,/分享[:：\s]*([\d.,]+[万亿wWkK]?)/),comments:labeledMetric(entries,/评论[:：\s]*([\d.,]+[万亿wWkK]?)/),danmaku:labeledMetric(entries,/弹幕[:：\s]*([\d.,]+[万亿wWkK]?)/)};
  for(const key of Object.keys(stats) as Array<keyof MediaStats>)if(!stats[key])delete stats[key];
  if(!author&&!stats.views&&!stats.likes&&!stats.coins)return undefined;
  const body=content.filter(entry=>entry.bbox.y>title.bbox.y&&entry.bbox.x<0.12&&entry.text.length>=12).map(entry=>entry.text).join('\n').slice(0,10000);
  const tags=extractTags(body);
  return {kind:'media_view',app:input.packageName,title:title.text,...(author?{author}:{}),...(body?{bodyPreview:body}:{}),...(Object.keys(stats).length?{stats}:{}),...(tags.length?{tags}:{}),pageKind:'video'};
}

export function parseBilibiliLayout(input:AppLayoutParseInput):AppLayoutParseResult{
  if(input.packageName!=='tv.danmaku.bili')return result(parserId,parserVersion,false,0);
  const tree=flattenLayoutTree(input),supported=/UnitedBizDetailsActivity/i.test(input.activityName??'')||tree.some(entry=>['views','danmakus','author_layout','desc'].includes(entry.id));
  if(!supported)return result(parserId,parserVersion,false,0);
  const fact=parseTree(tree);
  if(fact)return result(parserId,parserVersion,true,fact.author&&fact.stats?0.98:0.93,'ui_tree',fact);
  const ocr=parseOcr(input);
  if(ocr)return result(parserId,parserVersion,true,0.85,'ocr',ocr);
  return result(parserId,parserVersion,false,0.2,tree.length?'ui_tree':undefined,undefined,['video_title_missing']);
}
