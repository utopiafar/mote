import type {AppLayoutParseInput,RawUiTreeNode,StructuredMobileFact} from '@mote/shared';
import {centerX,findLayoutNode,flattenLayoutTree,normalizedBounds,resourceId,unique} from './parser-utils.js';

type Feed=Extract<StructuredMobileFact,{kind:'content_feed'}>;
const loading=/^(?:加载中|正在加载|载入中|登录中|loading)[.。…]*$/i;

export function larkWebView(input:AppLayoutParseInput){
  if(!/(?:^|\.)WebContainerFullScreenOptActivity$/.test(input.activityName??''))return undefined;
  return findLayoutNode(input.rawUiTree,node=>node.className==='android.webkit.WebView');
}

// Image labels can be long asset names. Only count actual DOM text away
// from the bottom tab bar when assessing coverage of the current page.
export function larkWebState(input:AppLayoutParseInput,web:RawUiTreeNode){
  const entries=flattenLayoutTree({...input,rawUiTree:web}).filter(entry=>entry.bbox&&entry.bbox.y<0.88&&
    entry.source==='text'&&!/Image(?:View|Button)?$/.test(entry.className)&&entry.id!=='right-arrow');
  if(entries.some(entry=>!loading.test(entry.text)))return 'content';
  const pending=findLayoutNode(input.rawUiTree,node=>resourceId(node)==='web_load_progressbar'||loading.test(node.text?.trim()??''));
  return pending?'loading':'empty';
}

function webCard(input:AppLayoutParseInput,row:RawUiTreeNode):Feed['items'][number]|undefined{
  // A stacked title and aligned detail distinguish cards from a row of
  // shortcuts. Leave right-side buttons and image descriptions out.
  const labels=(row.children??[]).flatMap(node=>{
    const text=node.text?.trim(),box=normalizedBounds(node,input);
    if(node.className!=='android.widget.TextView'||!text||!box||box.x>0.6||box.y>0.86)return [];
    return [{text,box,clickable:node.clickable}];
  }).sort((a,b)=>a.box.y-b.box.y||a.box.x-b.box.x);
  const head=labels[0];
  if(!head?.clickable||head.text.length<4)return undefined;
  const details=labels.slice(1).filter(label=>label.box.y>=head.box.y+head.box.h/2&&Math.abs(label.box.x-head.box.x)<0.05);
  const summary=unique(details.map(label=>label.text)).filter(text=>text!==head.text).join('\n');
  if(!summary)return undefined;
  return {title:head.text.slice(0,4000),summary:summary.slice(0,10000)};
}

function siblingCards(input:AppLayoutParseInput,parent:RawUiTreeNode):Feed['items']|undefined{
  const children=parent.children??[];
  if(children.length>=2){
    const cards=children.map(row=>webCard(input,row)).filter((item):item is Feed['items'][number]=>Boolean(item));
    if(cards.length>=2)return cards.slice(0,100);
  }
  for(const child of children){
    const cards=siblingCards(input,child);
    if(cards)return cards;
  }
  return undefined;
}

export function parseLarkWebCards(input:AppLayoutParseInput,web:RawUiTreeNode):Feed|undefined{
  const bounds=normalizedBounds(web,input);
  if(!bounds)return undefined;
  const title=flattenLayoutTree(input).filter(entry=>entry.source==='text'&&entry.className==='android.widget.TextView'&&
    entry.bbox&&entry.bbox.y+entry.bbox.h<=bounds.y&&Math.abs(centerX(entry)-0.5)<0.1&&!loading.test(entry.text)&&!/^\d[\d:：]*$/.test(entry.text))
    .sort((a,b)=>b.bbox!.y-a.bbox!.y)[0]?.text;
  if(!title)return undefined;
  const items=siblingCards(input,web);
  if(items)return {kind:'content_feed',app:input.packageName,title:title.slice(0,1000),pageKind:'web_cards',items};
  return undefined;
}
