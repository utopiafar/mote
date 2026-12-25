import {z} from 'zod';
import type {SourceConnection,SourceContextSnapshot} from '@mote/shared';
import {sourceConnectionSchema} from '@mote/shared';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {SourceStore} from './sources.js';
import {moteText} from './i18n.js';

export const captureContextChannelSchema=z.enum(['screen','structured','activity','notifications']);
type Channel=z.infer<typeof captureContextChannelSchema>;
const sourceByChannel={screen:'screen',structured:'ui_page',activity:'activity',notifications:'notification'} as const;
const prefixBySource={screen:'screen',ui_page:'ui-page',activity:'activity',notification:'notification'} as const;
export const isCaptureContextSourceId=(id:string)=>/^(screen|ui-page|activity|notification):[a-f0-9]{64}$/.test(id);
/** Match existing screen and structured identities; this never grants Memory intake. */
export function captureContextSourceId(source:string,deviceId:string):string|undefined {
  const prefix=prefixBySource[source as keyof typeof prefixBySource];
  return prefix?`${prefix}:${sha256(JSON.stringify(deviceId))}`:undefined;
}
async function registeredChannels(store:Store,ids:string[]){
  const rows=ids.length?await store.db.all<{id:string;config:SourceConnection}>(`SELECT id,config_json AS config
    FROM sources WHERE id=ANY($1) AND config_json->>'id' IS NOT NULL`,[ids]):[];
  const channels=new Map(rows.map(row=>[row.id,row.config]));
  return (id:string,deviceId:string,platform:string)=>{
    const source=channels.get(id);
    return source?.kind==='custom'&&source.deviceId===deviceId&&source.platform===platform;
  };
}
/** Exact original lineage only. A neighboring record sharing the same app, file
 * or Material never acquires another device/channel's description. */
export async function captureContextMembers(store:Store,captureIds:string[]):Promise<Map<string,string[]>> {
  return (await captureContextLineages(store,[captureIds]))[0];
}
export async function captureContextLineages(store:Store,inputs:readonly string[][]){
  const groups=inputs.map(()=>new Map<string,string[]>());
  const ids=inputs.flat();
  if(!ids.length)return groups;
  // Keep the request ordinal in the recursive key, including across cycles.
  // Shared ancestors can occur once in each result, never in a sibling's scope.
  const rows=await store.db.all<{n:number;id:string;device_id:string;source:string;platform:string}>(`WITH RECURSIVE originals_by_channel(n,id) AS (
    SELECT n,id FROM unnest($1::text[],$2::int[]) w(id,n)
    UNION SELECT w.n,c.item_id FROM unnest($1::text[],$2::int[]) w(id,n) JOIN item_chunks c ON c.id=w.id AND c.artifact_id IS NOT NULL
    UNION SELECT o.n,l.owner_id FROM evidence_links l JOIN originals_by_channel o ON l.target_id=o.id
      WHERE l.owner_type='file' AND l.target_type='item' AND l.role='file_evidence')
    SELECT o.n,c.id,c.device_id,c.capture_source AS source,c.platform FROM originals_by_channel o JOIN items c ON c.id=o.id
    WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND NOT c.privacy_excluded ORDER BY o.n,c.id`,
    [ids,inputs.flatMap((group,n)=>group.map(()=>n))]);
  const channels=rows.flatMap(row=>{
    const id=captureContextSourceId(row.source,row.device_id);
    return id?[{id,row}]:[];
  });
  const matches=await registeredChannels(store,[...new Set(channels.map(c=>c.id))]);
  for(const {id,row} of channels){
    if(!matches(id,row.device_id,row.platform))continue;
    const group=groups[row.n],members=group.get(id)??[];
    members.push(row.id);group.set(id,members);
  }
  return groups;
}
export async function captureContextOriginals(store:Store,sourceId:string):Promise<string[]>{
  if(!isCaptureContextSourceId(sourceId))return [];
  const row=await store.db.get("SELECT config_json::text AS json FROM sources WHERE id=$1 AND (config_json->>'id') IS NOT NULL",[sourceId]);if(!row)return [];
  const source=JSON.parse(String(row.json)) as SourceConnection;
  const channel=Object.values(sourceByChannel).find(kind=>captureContextSourceId(kind,source.deviceId)===sourceId);
  if(!channel||source.kind!=='custom')return [];
  return (await store.db.all("SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=$1 AND capture_source=$2 AND platform=$3 ORDER BY id",[source.deviceId,channel,source.platform])).map(row=>String(row.id));
}
async function sourceIdentity(store:Store,deviceId:string,channel:Channel){
  const row=await store.db.get('SELECT json::text FROM devices WHERE id=$1',[deviceId]);
  if(!row)throw new StoreError('Capture context device is not registered',404);
  const device=JSON.parse(String(row.json)),id=captureContextSourceId(sourceByChannel[channel],deviceId)!;
  const platform=sourceConnectionSchema.shape.platform.safeParse(device.platform);
  if(!platform.success)throw new StoreError('Capture context is unavailable for this device platform',400);
  const names={screen:moteText('屏幕记录'),structured:moteText('内容'),activity:moteText('应用活动'),notifications:moteText('通知')};
  const name=`${String(device.deviceName||deviceId).slice(0,160)} · ${names[channel]}`.slice(0,200);
  return {id,deviceId,platform:platform.data,kind:'custom' as const,name,retention:'archive' as const,enabled:true};
}
/** Owner routes call authorization before these methods. Device state and
 * processing grants are untouched; GET does not create a source. */
export async function readCaptureContext(store:Store,sources:SourceStore,deviceId:string,channel:Channel):Promise<SourceContextSnapshot> {
  const source=await sourceIdentity(store,deviceId,channel);
  if(!await store.db.get("SELECT 1 FROM sources WHERE id=$1 AND (config_json->>'id') IS NOT NULL",[source.id]))return {sourceId:source.id,version:0,description:''};
  const matches=await registeredChannels(store,[source.id]);
  if(!matches(source.id,source.deviceId,source.platform))throw new StoreError('Capture context source identity changed',409);
  return await sources.contexts.current(source.id);
}
export async function updateCaptureContext(store:Store,sources:SourceStore,deviceId:string,channel:Channel,patch:{expectedVersion:number;description:string},authorize?:()=>void|Promise<void>):Promise<SourceContextSnapshot> {
  return await store.db.transaction(async()=>{
    await authorize?.();
    const source=await sourceIdentity(store,deviceId,channel);
    await sources.register(source,()=>authorize?.());
    const result=await sources.updateContext(source.id,patch,authorize);
    await authorize?.();
    return result;
  });
}
