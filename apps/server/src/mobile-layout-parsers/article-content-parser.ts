import type {AppLayoutParseInput,AppLayoutParseResult,RawUiTreeNode} from '@mote/shared';
import {groupOcrLines} from './geometry.js';
import {isXhsFeedShell,xhsCommentCount} from './surfaces.js';

const parserId='article-content-parser';
const parserVersion='1.0.1';
const browserApps=new Set(['com.android.chrome','com.google.Chrome','com.microsoft.emmx','org.mozilla.firefox','com.huawei.browser','com.sec.android.app.sbrowser']);
const supportedApps=new Set(['com.zhihu.android','com.xingin.xhs',...browserApps]);
const urlPattern=/https?:\/\/[^\s<>"']+/i;

interface TreeText {text:string;node:RawUiTreeNode}
function flattenTree(node:RawUiTreeNode|undefined):TreeText[]{
  if(!node)return [];
  const own=[node.text,node.contentDesc].filter((value):value is string=>Boolean(value?.trim())).map(text=>({text:text.trim(),node}));
  return [...own,...(node.children??[]).flatMap(child=>flattenTree(child))];
}

function cleanUrl(text:string|undefined):string|undefined{
  const value=text?.match(urlPattern)?.[0];
  return value?.replace(/[，。！？；、)\]}]+$/g,'');
}

export function parseArticleContent(input:AppLayoutParseInput):AppLayoutParseResult{
  const wechatArticle=input.packageName==='com.tencent.mm'&&(/article|reader|webview|official/i.test(input.activityName??'')||Boolean(input.rawUiTree)||(input.ocrBoxes??[]).some(box=>/公众号|阅读原文/.test(box.text)));
  if(!supportedApps.has(input.packageName)&&!wechatArticle)return {matched:false,parserId,parserVersion,confidence:0};
  const tree=flattenTree(input.rawUiTree),ocrLines=groupOcrLines(input.ocrBoxes??[]).filter(line=>line.bbox.y<0.94);
  // Tab labels or a comment thread can resemble a title and body once OCR
  // joins their columns. Let the app parser handle those layouts.
  if(input.packageName==='com.xingin.xhs'&&(/IndexActivityV2$/.test(input.activityName??'')||isXhsFeedShell(input)||tree.some(entry=>xhsCommentCount.test(entry.text))))
    return {matched:false,parserId,parserVersion,confidence:0};
  if(!tree.length&&!ocrLines.length)return {matched:false,parserId,parserVersion,confidence:0,diagnostics:['content_missing']};
  const titleNode=tree.find(entry=>/title|headline/i.test(entry.node.viewId??'')&&entry.text.length>=4);
  const title=(titleNode?.text??ocrLines.find(line=>line.bbox.y<0.36&&line.text.trim().length>=4&&!/^(?:微信|知乎|小红书|Chrome|浏览器|搜索|返回|分享|更多)$/.test(line.text))?.text)?.trim();
  const authorNode=tree.find(entry=>/author|account|nickname/i.test(entry.node.viewId??'')&&entry.text.trim());
  const authorText=authorNode?.text??[...tree.map(entry=>entry.text),...ocrLines.map(line=>line.text)].find(text=>/^(?:作者|公众号|知乎用户)[:：]?\s*\S+/.test(text));
  const author=authorText?.replace(/^(?:作者|公众号|知乎用户)[:：]?\s*/,'').trim()||undefined;
  const url=cleanUrl([...tree.map(entry=>entry.text),...ocrLines.map(line=>line.text),input.rawUiTree?.contentDesc].find(text=>text&&urlPattern.test(text)));
  const bodyNode=tree.find(entry=>/content|body|article|detail|description/i.test(entry.node.viewId??'')&&entry.text.length>=20&&entry.text!==title);
  const bodyPreview=(bodyNode?.text??ocrLines.map(line=>line.text).filter(text=>text!==title&&text!==authorText&&!urlPattern.test(text)&&!/^(?:返回|分享|更多|收藏|评论|点赞|关注|阅读原文)$/.test(text)).join('\n').trim()).slice(0,10000)||undefined;
  if(!title||!bodyPreview)return {matched:false,parserId,parserVersion,confidence:0.25,diagnostics:[...(!title?['title_missing']:[]),...(!bodyPreview?['body_missing']:[])]};
  const pageKind=input.packageName==='com.zhihu.android'?'qa':input.packageName==='com.xingin.xhs'?'social_post':'article';
  return {matched:true,parserId,parserVersion,confidence:tree.length?0.9:0.82,fact:{kind:'content_view',app:input.packageName,title,...(author?{author}:{}),...(url?{url}:{}),bodyPreview,pageKind}};
}
