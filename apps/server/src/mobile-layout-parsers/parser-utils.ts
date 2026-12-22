import type {AppLayoutParseInput,AppLayoutParseResult,OcrBox,RawUiTreeNode} from '@mote/shared';
import {groupOcrLines,type Bbox,type TextLine} from './geometry.js';

export interface LayoutText {
  text:string;
  bbox?:Bbox;
  id:string;
  ancestors:string[];
  className:string;
  clickable:boolean;
  source:'text'|'contentDesc'|'ocr';
}

export function resourceId(node:RawUiTreeNode):string{
  return node.viewId?.match(/:id\/([^/]+)$/)?.[1]??node.viewId??'';
}

export function findLayoutNode(node:RawUiTreeNode|undefined,matches:(node:RawUiTreeNode)=>boolean):RawUiTreeNode|undefined{
  if(!node||matches(node))return node;
  for(const child of node.children??[]){
    const found=findLayoutNode(child,matches);
    if(found)return found;
  }
  return undefined;
}

export function normalizedBounds(node:RawUiTreeNode,input:AppLayoutParseInput):Bbox|undefined{
  const bounds=node.bounds;
  if(!bounds||bounds.w<=0||bounds.h<=0)return undefined;
  const x=Math.max(0,bounds.x/input.screenWidth),y=Math.max(0,bounds.y/input.screenHeight);
  const right=Math.min(1,(bounds.x+bounds.w)/input.screenWidth),bottom=Math.min(1,(bounds.y+bounds.h)/input.screenHeight);
  if(right<=x||bottom<=y)return undefined;
  return {x,y,w:right-x,h:bottom-y};
}

export function flattenLayoutTree(input:AppLayoutParseInput):LayoutText[]{
  const entries:LayoutText[]=[];
  const visit=(node:RawUiTreeNode,ancestors:string[])=>{
    const id=resourceId(node),nextAncestors=id?[...ancestors,id]:ancestors;
    const bbox=normalizedBounds(node,input);
    const seen=new Set<string>();
    for(const source of ['text','contentDesc'] as const){
      const text=node[source]?.trim();
      if(!text||seen.has(text))continue;
      seen.add(text);
      entries.push({text,bbox,id,ancestors,className:node.className??'',clickable:Boolean(node.clickable),source});
    }
    for(const child of node.children??[])visit(child,nextAncestors);
  };
  if(input.rawUiTree)visit(input.rawUiTree,[]);
  return entries;
}

export function ocrLayoutLines(input:AppLayoutParseInput):TextLine[]{
  return groupOcrLines(input.ocrBoxes??[]);
}

/** Filter before line grouping so nearby controls cannot join a body line. */
export function ocrLinesInside(input:AppLayoutParseInput,region:Bbox):TextLine[]{
  return groupOcrLines((input.ocrBoxes??[]).filter(box=>{
    const x=centerX(box),y=centerY(box);
    return x>=region.x&&x<region.x+region.w&&y>=region.y&&y<region.y+region.h;
  }));
}

export function ocrAsLayoutText(lines:readonly TextLine[]):LayoutText[]{
  return lines.map(line=>({text:line.text,bbox:line.bbox,id:'',ancestors:[],className:'',clickable:false,source:'ocr' as const}));
}

export function hasId(entry:LayoutText,id:RegExp|string):boolean{
  return typeof id==='string'?entry.id===id||entry.ancestors.includes(id):id.test(entry.id)||entry.ancestors.some(ancestor=>id.test(ancestor));
}

export function ownId(entry:LayoutText,id:RegExp|string):boolean{
  return typeof id==='string'?entry.id===id:id.test(entry.id);
}

export function byOwnId(entries:readonly LayoutText[],id:RegExp|string):LayoutText|undefined{
  return entries.find(entry=>ownId(entry,id)&&entry.text.trim());
}

export function textInside(entries:readonly LayoutText[],ancestor:string):LayoutText[]{
  return entries.filter(entry=>entry.ancestors.includes(ancestor));
}

export function centerX(entry:Pick<LayoutText,'bbox'>):number{
  return entry.bbox?entry.bbox.x+entry.bbox.w/2:0;
}

export function centerY(entry:Pick<LayoutText,'bbox'>):number{
  return entry.bbox?entry.bbox.y+entry.bbox.h/2:0;
}

export function result(parserId:string,parserVersion:string,matched:boolean,confidence:number,channel?:AppLayoutParseResult['channel'],fact?:AppLayoutParseResult['fact'],diagnostics?:string[]):AppLayoutParseResult{
  return {matched,parserId,parserVersion,confidence,...(channel?{channel}:{}),...(fact?{fact}:{}),...(diagnostics?.length?{diagnostics}:{})};
}

export function unique(values:readonly (string|undefined)[]):string[]{
  return [...new Set(values.filter((value):value is string=>Boolean(value?.trim())).map(value=>value!.trim()))];
}

export function extractTags(text:string|undefined):string[]{
  if(!text)return [];
  return unique([...text.matchAll(/#\s*([^#\s]{1,80})/g)].map(match=>match[1]?.replace(/[，。！？；：、)）\]】]+$/g,''))).slice(0,100);
}

export function cleanMetric(text:string|undefined):string|undefined{
  const value=text?.trim().replace(/^(?:播放|点赞|投币|收藏|分享|评论|弹幕|观看)[:：\s]*/,'').replace(/(?:播放|点赞|投币|收藏|分享|评论|弹幕|观看)$/,'').trim();
  return value&&/^[\d.,]+(?:\s*[万亿wWkK])?$/.test(value)?value.replace(/\s+/g,''):undefined;
}

export function boxesToEntries(boxes:readonly OcrBox[]):LayoutText[]{
  return ocrAsLayoutText(groupOcrLines(boxes));
}
