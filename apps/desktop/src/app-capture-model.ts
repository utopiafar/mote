import type {UiRule} from '@mote/shared';
import type {CollectionMode} from './contracts';

export interface CaptureApplication {appId:string;appName:string;appVersion?:string}
export interface CaptureRuleSummary {
  id:string;version:string;appVersion?:string;kind:string;fields:string[];
  source:'builtin'|'configured';
  applicability:'available'|'version_unknown'|'version_mismatch'|'unused';
}
export interface CaptureAppRow extends CaptureApplication {
  installed:boolean;custom:boolean;selection:CollectionMode;rules:CaptureRuleSummary[];
}
export type CaptureAppFilter='all'|'custom'|'rules'|'attention';
export const captureChannelKeys=['duration','screenshots','structured'] as const;

/** Describes generic macOS Accessibility reading; legacy configured page rules are not executed by the generic reader. */
export function captureRulesForApp(app:CaptureApplication,rules:UiRule[]):CaptureRuleSummary[] {
  const summaries:CaptureRuleSummary[]=[
    {id:'macos.accessibility.generic',version:'2',kind:'visible_text',fields:['text'],source:'builtin',applicability:'available'},
  ];
  for(const rule of rules.filter(rule=>rule.platform==='macos'&&rule.appId===app.appId)) {
    summaries.push({id:rule.id,version:rule.version,appVersion:rule.appVersion,kind:'kind'in rule?rule.kind:'visible_text',
      fields:'fields'in rule?Object.keys(rule.fields):['text'],source:'configured',
      applicability:'unused'});
  }
  return summaries;
}

export function captureAppRows(installed:CaptureApplication[],overrides:Record<string,CollectionMode>,defaults:CollectionMode,rules:UiRule[]):CaptureAppRow[] {
  const applications=new Map(installed.map(app=>[app.appId,app]));
  const installedIds=new Set(applications.keys());
  for(const id of [...Object.keys(overrides),...rules.filter(rule=>rule.platform==='macos').map(rule=>rule.appId)])
    if(!applications.has(id))applications.set(id,{appId:id,appName:id});
  return [...applications.values()].map(app=>({...app,installed:installedIds.has(app.appId),custom:Object.hasOwn(overrides,app.appId),
    selection:{...(overrides[app.appId]??defaults)},rules:captureRulesForApp(app,rules)}))
    .sort((a,b)=>a.appName.localeCompare(b.appName)||a.appId.localeCompare(b.appId));
}

export function captureAppNeedsAttention(row:CaptureAppRow,screenPermission:string,platform:string):boolean {
  if(!captureChannelKeys.some(key=>row.selection[key]))return false;
  if(platform!=='macos'||!row.installed)return true;
  if(row.selection.screenshots&&screenPermission!=='granted')return true;
  if(!row.selection.structured)return false;
  return !row.rules.some(rule=>rule.applicability==='available');
}

export function captureRowsInFilter(rows:CaptureAppRow[],filter:CaptureAppFilter,query:string,screenPermission:string,platform:string):CaptureAppRow[] {
  const search=query.trim().toLocaleLowerCase();
  return rows.filter(row=>(!search||row.appName.toLocaleLowerCase().includes(search)||row.appId.toLocaleLowerCase().includes(search))&&
    (filter==='all'||filter==='custom'&&row.custom||filter==='rules'&&row.rules.length>0||filter==='attention'&&captureAppNeedsAttention(row,screenPermission,platform)));
}
