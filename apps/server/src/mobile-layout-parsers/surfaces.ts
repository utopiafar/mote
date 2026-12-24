import type {AppLayoutParseInput,RawUiTreeNode} from '@mote/shared';
import {findLayoutNode,flattenLayoutTree,normalizedBounds,resourceId} from './parser-utils.js';

/** Only the market tab needs to read the potentially cold accessibility tree. */
export function needsMarketTree(appId?:string,activityName?:string){
  return appId==='com.xiaomi.market'&&/(?:^|\.)MarketTabActivity$/.test(activityName??'');
}
export function isMarketUpdateSurface(appId?:string,metadata?:{activityName?:string;rawUiTree?:RawUiTreeNode}):boolean{
  if(appId!=='com.xiaomi.market')return false;
  const activityName=metadata?.activityName;
  if(/(?:^|\.)UpdateListActivity$/.test(activityName??''))return true;
  return needsMarketTree(appId,activityName)&&
    Boolean(findLayoutNode(metadata?.rawUiTree,node=>resourceId(node)==='auto_update_via_wifi_checkbox'));
}

/** The feed's cards may all be drawn outside accessibility, leaving just
 * the persistent top and bottom tabs. Activity names are sometimes absent. */
export function isXhsFeedShell(input:AppLayoutParseInput):boolean{
  if(input.packageName!=='com.xingin.xhs'||input.activityName&&!/IndexActivityV2$/.test(input.activityName))return false;
  const tree=flattenLayoutTree(input);
  return tree.some(entry=>entry.bbox&&entry.bbox.y<0.15&&/^(?:关注|发现|同城)$/.test(entry.text))&&
    tree.some(entry=>entry.bbox&&entry.bbox.y>0.9&&/^(?:首页|消息)$/.test(entry.text))&&
    !tree.some(entry=>entry.bbox&&entry.bbox.y>=0.15&&entry.bbox.y<=0.9);
}

export const xhsCommentCount=/^共\s*[\d.,]+\s*[万亿]?\s*条评论$/;

export function idlefishEmptyPriceRegion(input:AppLayoutParseInput){
  if(input.packageName!=='com.taobao.idlefish'||!/(?:^|\.)DetailActivity$/.test(input.activityName??''))return undefined;
  const price=findLayoutNode(input.rawUiTree,node=>resourceId(node)==='detail_price_layout');
  if(!price||findLayoutNode(price,node=>Boolean(node.text?.trim()||node.contentDesc?.trim())))return undefined;
  return normalizedBounds(price,input);
}
