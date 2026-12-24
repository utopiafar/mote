import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {join} from 'node:path';
import {z} from 'zod';
import {moteText} from './i18n.js';
import {PrivateFile} from './connectors/private-file.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {lockEvidence} from './pg-evidence.js';
import type {Connections,ConnectionCredential} from './connections.js';
import type {MaterialPublicationEvent} from './materials.js';

export const developerEventType='material.archived' as const;
const sensitiveMaterialKinds=new Set(['mote.screen-segment','mote.coding-session','mote.capture-event','mote.activity-window']);
const sensitiveSourceKinds=new Set(['screen','coding-agent']);
const allowedEventKinds=new Set([developerEventType]);
const maxEventRows=5_000;
const maxDeliveryRows=20_000;

const label=z.string().trim().min(1).max(120);
const sourceId=z.string().trim().min(1).max(128).regex(/^[^\0\r\n]+$/);
const sourceIdsSchema=z.array(sourceId).min(1).max(500);
const eventKindsSchema=z.array(z.literal(developerEventType)).min(1).max(20);
const timestamp=z.string().datetime();
const endpointSchema=z.object({
  id:z.string().uuid(),label,url:z.string().min(1).max(2048),sourceIds:sourceIdsSchema,eventKinds:eventKindsSchema,
  enabled:z.boolean(),secret:z.string().regex(/^[A-Za-z0-9_-]{43}$/),maxAttempts:z.number().int().min(1).max(10),
  createdAt:timestamp,updatedAt:timestamp,
}).strict();
const savedSchema=z.object({version:z.literal(1),endpoints:z.array(endpointSchema)}).strict();
type WebhookEndpoint=z.infer<typeof endpointSchema>;
type Saved=z.infer<typeof savedSchema>;
type DeliveryRow={id:string;event_id:string;event_sequence:number;endpoint_id:string;status:'pending'|'success'|'failed';
  attempts:number;next_attempt_at:number;http_status:number|null;last_error:string|null;created_at:Date;updated_at:Date;
  event_type:string|null;material_id:string|null;source_id:string|null;body:string|null};

export class DeveloperAccessError extends Error {
  constructor(readonly code:string,readonly statusCode:number,readonly publicMessage:string){super(code);this.name='DeveloperAccessError';}
}

export interface DeveloperEventPayload {
  readonly id:string;readonly type:typeof developerEventType;readonly version:1;readonly occurredAt:string;
  readonly sourceId:string;readonly material:{readonly id:string;readonly revision:string;readonly kind:string;readonly deviceId?:string};
}
export interface DeveloperWebhookView {
  readonly id:string;readonly label:string;readonly url:string;readonly sourceIds:string[];readonly eventKinds:string[];
  readonly enabled:boolean;readonly maxAttempts:number;readonly hasSecret:true;readonly createdAt:string;readonly updatedAt:string;
}
export interface DeveloperDeliveryView {
  readonly id:string;readonly endpointId:string;readonly endpointLabel:string;readonly eventId:string;readonly eventType:string;
  readonly materialId?:string;readonly sourceId?:string;readonly status:'pending'|'success'|'failed';readonly attempts:number;
  readonly nextAttemptAt:string;readonly httpStatus?:number;readonly lastError?:string;readonly createdAt:string;readonly updatedAt:string;
}
export interface DeveloperAccessInventory {
  readonly credentials:readonly ReturnType<Connections['publicCredential']>[];
  readonly endpoints:readonly DeveloperWebhookView[];readonly deliveries:readonly DeveloperDeliveryView[];
}

const denied=(message:string)=>new DeveloperAccessError('developer_target_denied',400,message);
const invalid=(code:string,message:string)=>new DeveloperAccessError(code,400,message);

function metadataHost(hostname:string){
  const host=hostname.toLowerCase().replace(/^\[|\]$/g,'');
  if(['metadata.google.internal','metadata','instance-data','169.254.169.254','169.254.170.2','100.100.100.200','fd00:ec2::254'].includes(host))return true;
  if(host.startsWith('::ffff:')){
    const tail=host.slice(7);
    if(isIP(tail)===4)return metadataHost(tail);
    const mapped=/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if(mapped){const high=Number.parseInt(mapped[1]!,16),low=Number.parseInt(mapped[2]!,16);return metadataHost([high>>8,high&255,low>>8,low&255].join('.'));}
  }
  const version=isIP(host);
  if(version===4)return host.startsWith('169.254.');
  if(version===6)return host.startsWith('fe80:')||host.startsWith('fd00:ec2::254');
  return false;
}

function targetUrl(raw:unknown){
  if(typeof raw!=='string')throw invalid('developer_target_invalid',moteText("Webhook 目标必须是完整的 http(s) 地址。"));
  const value=raw.trim();
  if(!value||value.length>2048||/[\0\r\n]/.test(value))throw invalid('developer_target_invalid',moteText("Webhook 目标必须是完整的 http(s) 地址。"));
  let url:URL;
  try{url=new URL(value);}catch{throw invalid('developer_target_invalid',moteText("Webhook 目标必须是完整的 http(s) 地址。"));}
  if(url.protocol!=='http:'&&url.protocol!=='https:')throw invalid('developer_target_scheme',moteText("Webhook 目标只允许 http 或 https。"));
  if(url.username||url.password)throw denied(moteText("Webhook 目标不能包含用户名或密码。"));
  if(url.hash)throw invalid('developer_target_fragment',moteText("Webhook 目标不能包含片段。"));
  if(!url.hostname||metadataHost(url.hostname))throw denied(moteText("Webhook 目标不能是云元数据地址。"));
  return url.toString();
}

function explicitSources(raw:unknown){
  const values=sourceIdsSchema.parse(raw),ids=[...new Set(values)];
  if(ids.includes('*'))throw invalid('developer_scope_wildcard',moteText("来源范围必须明确列出，不能使用 * 通配整个资料库。"));
  return ids;
}

function explicitKinds(raw:unknown){
  const values=eventKindsSchema.parse(raw??[developerEventType]),kinds=[...new Set(values)];
  return kinds.filter(kind=>allowedEventKinds.has(kind));
}

/** Host-owned event journal and outbound webhook delivery for AI access.
 * Developer credentials live in Connections; this service owns the stable
 * event envelope, explicit source scope, endpoint secrets, retry budget and
 * delivery status. It is not a plugin package and cannot be installed. */
export class DeveloperAccessHost {
  private endpoints:WebhookEndpoint[]=[];
  private readonly file:PrivateFile<Saved>;
  private sequence:Promise<unknown>=Promise.resolve();
  private closed=false;
  private timer?:NodeJS.Timeout;
  private wakeQueued=false;
  private storageBackoffMs=0;
  private storageRetryAt=0;
  private scheduleGeneration=0;
  private recorded=0;
  private readonly inFlight=new Set<Promise<unknown>>();
  private readonly endpointInFlight=new Set<string>();
  private readonly limits=new Map<string,{window:number;count:number}>();
  private readonly clock:()=>number;
  private readonly requestTimeoutMs:number;

  constructor(private readonly options:{store:Store;connections:Connections;clock?:()=>number;requestTimeoutMs?:number;file?:PrivateFile<Saved>}){
    this.clock=options.clock??Date.now;this.requestTimeoutMs=options.requestTimeoutMs??5000;
    this.file=options.file??new PrivateFile<Saved>(join(options.store.directory,'connectors'),'developer-webhooks.json');
  }

  async init(){
    if(this.closed)throw new DeveloperAccessError('developer_unavailable',503,moteText("Webhook 与 Developer API 暂不可用。"));
    try{
      const raw=await this.file.read();
      if(raw!==undefined){
        const saved=savedSchema.parse(raw),ids=new Set<string>();
        for(const endpoint of saved.endpoints){
          if(ids.has(endpoint.id))throw Error('duplicate endpoint');
          targetUrl(endpoint.url);explicitSources(endpoint.sourceIds);explicitKinds(endpoint.eventKinds);ids.add(endpoint.id);
        }
        this.endpoints=saved.endpoints;
      }
    }catch(error){
      if(error instanceof DeveloperAccessError)throw error;
      throw new DeveloperAccessError('developer_storage_invalid',503,moteText("Webhook 配置文件无法读取。保留数据并检查中央文件权限。"));
    }
    for(const endpoint of this.endpoints)if(!endpoint.enabled)await this.failPending(endpoint.id);
    for(const row of await this.options.store.db.all("SELECT DISTINCT content_text AS endpoint_id FROM plugin_control_state WHERE kind='developer_delivery' AND revision='pending'") as {endpoint_id:string}[])
      if(!this.endpoints.some(endpoint=>endpoint.id===row.endpoint_id))await this.failPending(row.endpoint_id);
    await this.prune();
    await this.scheduleNext();
  }

  async inventory():Promise<DeveloperAccessInventory> {
    const credentials=this.options.connections.inventory().items.filter(item=>item.scope==='developer');
    return {credentials,endpoints:this.endpoints.map(endpoint=>this.publicEndpoint(endpoint)),deliveries:await this.deliveries(50)};
  }

  mintCredential(raw:unknown){
    return this.options.connections.mintDeveloper(raw);
  }

  revokeCredential(id:string){
    z.string().uuid().parse(id);
    const found=this.options.connections.inventory().items.find(item=>item.id===id&&item.scope==='developer');
    if(!found)throw new DeveloperAccessError('developer_credential_not_found',404,moteText("未找到此开发者凭据。"));
    return this.options.connections.revoke(id);
  }

  async createWebhook(raw:unknown){
    const input=z.object({label,url:z.string().max(2048),sourceIds:z.unknown(),eventKinds:z.unknown().optional(),
      enabled:z.boolean().optional(),maxAttempts:z.number().int().min(1).max(10).optional()}).strict().parse(raw);
    return await this.serialize(async()=>{
      const now=new Date(this.clock()).toISOString(),secret=randomBytes(32).toString('base64url');
      const endpoint:WebhookEndpoint={id:randomUUID(),label:input.label,url:targetUrl(input.url),sourceIds:explicitSources(input.sourceIds),
        eventKinds:explicitKinds(input.eventKinds),enabled:input.enabled??true,secret,maxAttempts:input.maxAttempts??5,createdAt:now,updatedAt:now};
      await this.persist([...this.endpoints,endpoint]);
      return {endpoint:this.publicEndpoint(endpoint),secret};
    });
  }

  async updateWebhook(id:string,raw:unknown){
    z.string().uuid().parse(id);
    const input=z.object({label:label.optional(),url:z.string().max(2048).optional(),sourceIds:z.unknown().optional(),
      eventKinds:z.unknown().optional(),enabled:z.boolean().optional(),maxAttempts:z.number().int().min(1).max(10).optional(),
      rotateSecret:z.boolean().optional()}).strict().parse(raw);
    return await this.serialize(async()=>{
      const found=this.endpoints.find(endpoint=>endpoint.id===id);
      if(!found)throw new DeveloperAccessError('developer_webhook_not_found',404,moteText("未找到此 Webhook 端点。"));
      const secret=input.rotateSecret?randomBytes(32).toString('base64url'):found.secret;
      const endpoint:WebhookEndpoint={...found,...(input.label!==undefined?{label:input.label}:{}),
        ...(input.url!==undefined?{url:targetUrl(input.url)}:{}),...(input.sourceIds!==undefined?{sourceIds:explicitSources(input.sourceIds)}:{}),
        ...(input.eventKinds!==undefined?{eventKinds:explicitKinds(input.eventKinds)}:{}),...(input.enabled!==undefined?{enabled:input.enabled}:{}),
        ...(input.maxAttempts!==undefined?{maxAttempts:input.maxAttempts}:{}),secret,updatedAt:new Date(this.clock()).toISOString()};
      await this.persist(this.endpoints.map(value=>value.id===id?endpoint:value));
      if(!endpoint.enabled){await this.failPending(id);await this.scheduleNext();}
      return {endpoint:this.publicEndpoint(endpoint),...(input.rotateSecret?{secret}:{})};
    });
  }

  /** Disabling is durable and immediate: pending deliveries to this endpoint
   * fail closed instead of being sent after the owner turned it off. */
  async disableWebhook(id:string){
    z.string().uuid().parse(id);
    return await this.serialize(async()=>{
      const found=this.endpoints.find(endpoint=>endpoint.id===id);
      if(!found)throw new DeveloperAccessError('developer_webhook_not_found',404,moteText("未找到此 Webhook 端点。"));
      const endpoint={...found,enabled:false,updatedAt:new Date(this.clock()).toISOString()};
      await this.persist(this.endpoints.map(value=>value.id===id?endpoint:value));
      await this.failPending(id);
      await this.scheduleNext();
      return {endpoint:this.publicEndpoint(endpoint)};
    });
  }

  async deliveries(limit=50){
    const rows=await this.options.store.db.all(`SELECT (d.metadata_json->>'id') AS id,d.item_id AS event_id,
      CAST((d.metadata_json->>'event_sequence') AS bigint) AS event_sequence,d.content_text AS endpoint_id,
      d.revision AS status,CAST((d.metadata_json->>'attempts') AS bigint) AS attempts,
      CAST((d.metadata_json->>'next_attempt_at') AS bigint) AS next_attempt_at,
      (d.metadata_json->>'http_status')::int AS http_status,(d.metadata_json->>'last_error') AS last_error,
      d.created_at,d.updated_at,e.revision AS event_type,(e.metadata_json->>'material_id') AS material_id,e.item_id AS source_id
      FROM plugin_control_state d LEFT JOIN plugin_control_state e ON e.id='dev_evt:'||d.item_id AND e.kind='developer_event'
      WHERE d.kind='developer_delivery'
      ORDER BY d.control_seq DESC LIMIT $1`,[limit]) as DeliveryRow[];
    const labels=new Map(this.endpoints.map(endpoint=>[endpoint.id,endpoint.label]));
    return rows.map(row=>({id:row.id,endpointId:row.endpoint_id,endpointLabel:labels.get(row.endpoint_id)??moteText('已停用端点'),
      eventId:row.event_id,eventType:row.event_type??developerEventType,...(row.material_id?{materialId:row.material_id}:{}),
      ...(row.source_id?{sourceId:row.source_id}:{}),status:row.status,attempts:row.attempts,
      nextAttemptAt:new Date(row.next_attempt_at).toISOString(),...(row.http_status!==null?{httpStatus:row.http_status}:{}),
      ...(row.last_error?{lastError:row.last_error}:{}),createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString()})) satisfies DeveloperDeliveryView[];
  }

  /** The same journal backs the Developer API. A credential can only read the
   * event types and explicit source IDs frozen at issue time. */
  async events(credential:ConnectionCredential,query:{after?:string;limit?:string}){
    if(credential.scope!=='developer')throw new DeveloperAccessError('developer_credential_required',403,moteText("此读取需要独立的开发者凭据。"));
    this.options.connections.assertActive(credential);
    if(!this.allow(credential))throw new DeveloperAccessError('developer_rate_limited',429,moteText("Developer API 请求过于频繁，稍后重试。"));
    const sourceIds=credential.eventSourceIds??[],kinds=credential.eventKinds??[];
    if(!sourceIds.length||!kinds.length)return {events:[],nextCursor:null,hasMore:false};
    const after=Math.max(0,Number.parseInt(query.after??'0',10)||0);
    const limit=Math.min(100,Math.max(1,Number.parseInt(query.limit??'50',10)||50));
    const rows=await this.options.store.db.all<{sequence:number;payload:string}>(`SELECT e.control_seq AS sequence,e.content_text AS payload
      FROM plugin_control_state e LEFT JOIN sources s ON s.id=e.item_id
      WHERE e.kind='developer_event' AND e.control_seq>$1 AND e.revision=ANY($2::text[]) AND e.item_id=ANY($3::text[])
      AND (s.id IS NULL OR s.enabled AND NOT s.excluded AND NOT s.kind=ANY($4::text[]))
      ORDER BY e.control_seq LIMIT $5`,[after,kinds,sourceIds,[...sensitiveSourceKinds],limit+1]);
    this.options.connections.assertActive(credential);
    const events=rows.slice(0,limit).map(row=>({cursor:Number(row.sequence),...JSON.parse(String(row.payload)) as DeveloperEventPayload}));
    return {events,nextCursor:events.length?events[events.length-1]!.cursor:null,hasMore:rows.length>limit};
  }

  /** Called from the Material publication transaction. The journal row and its
   * deliveries commit or roll back with the material itself. Network work is
   * never performed here. */
  async recordPublication(event:MaterialPublicationEvent){
    if(this.closed||sensitiveMaterialKinds.has(event.kind))return;
    if(!this.hasConsumers())return;
    try{await this.recordUnsafe(event);}catch{/* Event delivery must not block archival. */}
  }

  async flush(force=true){
    const deadline=this.clock()+15_000;
    while(!this.closed&&this.clock()<deadline){
      if(this.inFlight.size)await Promise.allSettled([...this.inFlight]);
      const worked=await this.deliverDue(force?Number.MAX_SAFE_INTEGER:this.clock());
      if(!worked&&!this.inFlight.size)break;
    }
    await Promise.allSettled([...this.inFlight]);
    await this.scheduleNext();
  }

  async close(){
    if(this.closed)return;this.closed=true;this.stopTimer();
    await this.sequence.catch(()=>{});await Promise.allSettled([...this.inFlight]);this.endpoints=[];
  }

  private hasConsumers(){
    return this.endpoints.some(endpoint=>endpoint.enabled)||this.options.connections.hasActiveDeveloper();
  }

  private async permitted(sourceId:string){
    const row=await this.options.store.db.get<{enabled:boolean;excluded:boolean;kind:string}>(
      'SELECT enabled,excluded,kind FROM sources WHERE id=$1',[sourceId]);
    return !row||row.enabled&&!row.excluded&&!sensitiveSourceKinds.has(row.kind);
  }

  private async recordUnsafe(event:MaterialPublicationEvent){
    const db=this.options.store.db,payload:DeveloperEventPayload={id:`evt_${randomUUID()}`,type:developerEventType,version:1,
      occurredAt:event.occurredAt,sourceId:event.sourceId,material:{id:event.id,revision:event.revision,kind:event.kind,
        ...(event.deviceId?{deviceId:event.deviceId}:{})}};
    const body=JSON.stringify(payload),now=this.clock(),deliveries=this.endpoints.filter(endpoint=>endpoint.enabled&&
      endpoint.eventKinds.includes(developerEventType)&&endpoint.sourceIds.includes(event.sourceId));
    return await db.transaction(async tx=>{
      // Event cursors must follow commit order even across independent publishers.
      await lockEvidence(tx,['developer:events']);
      if(!await this.permitted(event.sourceId))return;
      const created=new Date(now);
      const inserted=await tx.get<{control_seq:number}>(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
        VALUES($1,$2,'developer_event',$3,$4,$5,$6,$6) RETURNING control_seq`,
        ['dev_evt:'+payload.id,event.sourceId,payload.type,body,JSON.stringify({id:payload.id,material_id:event.id,revision:event.revision,
          material_kind:event.kind,device_id:event.deviceId??null,occurred_at:event.occurredAt}),created]);
      if(!inserted)throw Error('Developer event sequence unavailable');
      const sequence=inserted.control_seq;
      for(const endpoint of deliveries){
        const deliveryId=randomUUID();
        await db.run("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'developer_delivery','pending',$3,$4,true,$5,$6)",['dev_del:'+deliveryId,payload.id,endpoint.id,JSON.stringify({id:deliveryId,event_sequence:sequence,attempts:0,next_attempt_at:now,http_status:null,last_error:null}),created,created]);
      }
      tx.afterCommit(async()=>{
        if(deliveries.length)this.wake();
        if(++this.recorded%100===0)await this.prune();
      });
    });
  }

  private wake(){
    if(this.closed||this.wakeQueued)return;this.wakeQueued=true;
    queueMicrotask(()=>{this.wakeQueued=false;if(!this.closed)void this.deliverDue(this.clock()).finally(async ()=>await this.scheduleNext()).catch(()=>{});});
  }

  private async nextPendingDueAt(){
    const row=await this.options.store.db.get<{due:number|null}>(`SELECT min((metadata_json->>'next_attempt_at')::bigint) AS due
      FROM plugin_control_state WHERE kind='developer_delivery' AND revision='pending' AND content_text<>ALL($1::text[])`,
      [[...this.endpointInFlight]]);
    return row?.due??null;
  }

  private recordStorageFailure(){
    this.storageBackoffMs=this.storageBackoffMs?Math.min(60_000,this.storageBackoffMs*2):1_000;
    this.storageRetryAt=this.clock()+this.storageBackoffMs;
  }

  private clearStorageFailure(){
    this.storageBackoffMs=0;
    this.storageRetryAt=0;
  }

  private async scheduleNext(){
    const generation=++this.scheduleGeneration;
    this.stopTimer();
    if(this.closed)return;
    let due:number|null;
    try{
      due=await this.nextPendingDueAt();
      if(due===null){this.clearStorageFailure();return;}
    }catch{
      if(this.clock()>=this.storageRetryAt)this.recordStorageFailure();
      due=this.storageRetryAt;
    }
    if(this.closed||generation!==this.scheduleGeneration)return;
    const effectiveDue=Math.max(due,this.storageRetryAt);
    const delay=Math.min(2_147_483_647,Math.max(0,effectiveDue-this.clock()));
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      if(!this.closed)void this.deliverDue(this.clock()).finally(async ()=>await this.scheduleNext()).catch(()=>{});
    },delay);
    this.timer.unref?.();
  }

  private stopTimer(){if(this.timer){clearTimeout(this.timer);this.timer=undefined;}}

  private async deliverDue(at:number){
    if(this.closed||this.clock()<this.storageRetryAt)return 0;
    const busy=[...this.endpointInFlight];
    let rows:DeliveryRow[];
    try{
      rows=await this.options.store.db.all<DeliveryRow>(`SELECT (d.metadata_json->>'id') AS id,d.item_id AS event_id,
        CAST((d.metadata_json->>'event_sequence') AS bigint) AS event_sequence,d.content_text AS endpoint_id,
        d.revision AS status,CAST((d.metadata_json->>'attempts') AS bigint) AS attempts,
        CAST((d.metadata_json->>'next_attempt_at') AS bigint) AS next_attempt_at,
        (d.metadata_json->>'http_status')::int AS http_status,(d.metadata_json->>'last_error') AS last_error,
        d.created_at,d.updated_at,e.revision AS event_type,(e.metadata_json->>'material_id') AS material_id,
        e.item_id AS source_id,e.content_text AS body
        FROM plugin_control_state d LEFT JOIN plugin_control_state e ON e.id='dev_evt:'||d.item_id AND e.kind='developer_event'
        WHERE d.kind='developer_delivery' AND d.revision='pending' AND CAST((d.metadata_json->>'next_attempt_at') AS bigint)<=$1 AND d.content_text<>ALL($2::text[])
        ORDER BY d.control_seq LIMIT 20`,[at,busy]);
    }catch{
      this.recordStorageFailure();
      return 0;
    }
    if(!rows.length&&this.storageRetryAt)this.clearStorageFailure();
    let worked=0;
    for(const row of rows){
      if(this.closed||this.clock()<this.storageRetryAt)break;
      const endpoint=this.endpoints.find(value=>value.id===row.endpoint_id);
      if(!endpoint||!endpoint.enabled){await this.failDelivery(row,'endpoint_disabled',undefined);worked++;continue;}
      if(this.endpointInFlight.has(endpoint.id))continue;
      if(!row.body||!row.event_type){await this.failDelivery(row,'event_unavailable',undefined);worked++;continue;}
      this.endpointInFlight.add(endpoint.id);worked++;
      const work=this.attempt(row,endpoint).finally(async ()=>{this.endpointInFlight.delete(endpoint.id);return await this.scheduleNext();});
      this.inFlight.add(work);void work.finally(()=>this.inFlight.delete(work)).catch(()=>{});
    }
    await this.scheduleNext();
    if(worked)await Promise.allSettled([...this.inFlight]);
    return worked;
  }

  private async attempt(row:DeliveryRow,endpoint:WebhookEndpoint){
    const deliveryId=row.id,timestamp=new Date(this.clock()).toISOString(),body=row.body!;
    const signature=createHmac('sha256',endpoint.secret).update(`${timestamp}.${deliveryId}.${body}`).digest('hex');
    let httpStatus:number|undefined,error:string|undefined;
    try{
      if(!row.source_id||!await this.permitted(row.source_id))return await this.failDelivery(row,'source_unavailable',undefined);
      await this.assertResolvedTarget(endpoint.url);
      if(!await this.permitted(row.source_id)||this.closed||this.endpoints.find(e=>e.id===endpoint.id)!==endpoint||
          !endpoint.enabled||!endpoint.sourceIds.includes(row.source_id)||!endpoint.eventKinds.includes(developerEventType))
        return await this.failDelivery(row,'authorization_changed',undefined);
      const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),this.requestTimeoutMs);
      try{
        const response=await fetch(endpoint.url,{method:'POST',redirect:'manual',signal:controller.signal,
          headers:{'content-type':'application/json','user-agent':'mote-webhook/1','x-mote-delivery-id':deliveryId,
            'x-mote-event':developerEventType,'x-mote-timestamp':timestamp,'x-mote-signature':`sha256=${signature}`},body});
        httpStatus=response.status;
        try{await response.body?.cancel();}catch{}
        if(response.status<200||response.status>=300)error=`http_${response.status}`;
      }finally{clearTimeout(timeout);}
    }catch(cause){
      error=cause instanceof DeveloperAccessError?cause.code:cause instanceof Error&&cause.name==='AbortError'?'timeout':'transport_error';
    }
    const success=error===undefined,attempts=row.attempts+1,failed=!success&&attempts>=endpoint.maxAttempts;
    const status=success?'success':failed?'failed':'pending';
    const next=success||failed?row.next_attempt_at:this.clock()+Math.min(60_000,1000*2**(attempts-1));
    try{
      await this.options.store.db.run(`UPDATE plugin_control_state SET revision=$1,metadata_json=metadata_json||$2::jsonb,updated_at=$3
        WHERE id=$4 AND kind='developer_delivery' AND revision='pending' AND (metadata_json->>'attempts')::int=$5`,
        [status,JSON.stringify({attempts,next_attempt_at:next,http_status:httpStatus??null,last_error:error?.slice(0,200)??null}),
          new Date(this.clock()),'dev_del:'+deliveryId,row.attempts]);
      this.clearStorageFailure();
    }catch{
      this.recordStorageFailure();
    }
  }

  private async failDelivery(row:DeliveryRow,error:string,httpStatus:number|undefined){
    try{
      await this.options.store.db.run(`UPDATE plugin_control_state SET revision='failed',metadata_json=metadata_json||$1::jsonb,updated_at=$2
        WHERE id=$3 AND kind='developer_delivery' AND revision='pending'`,
        [JSON.stringify({attempts:row.attempts+1,http_status:httpStatus??null,last_error:error}),new Date(this.clock()),'dev_del:'+row.id]);
      this.clearStorageFailure();
    }catch{
      this.recordStorageFailure();
    }
  }

  private async failPending(endpointId:string){
    await this.options.store.db.run(`UPDATE plugin_control_state SET revision='failed',
      metadata_json=metadata_json||'{"last_error":"endpoint_disabled"}'::jsonb,updated_at=$1
      WHERE kind='developer_delivery' AND content_text=$2 AND revision='pending'`,[new Date(this.clock()),endpointId]);
  }

  private async assertResolvedTarget(raw:string){
    const host=new URL(raw).hostname.replace(/^\[|\]$/g,'');
    const addresses=await lookup(host,{all:true,verbatim:true});
    if(!addresses.length||addresses.some(value=>metadataHost(value.address)))throw denied(moteText("Webhook 目标解析到云元数据地址，已拒绝投递。"));
  }

  private allow(credential:ConnectionCredential){
    const limit=credential.rateLimitPerMinute??60,now=this.clock(),bucket=this.limits.get(credential.id);
    if(!bucket||now-bucket.window>=60_000){this.limits.set(credential.id,{window:now,count:1});return true;}
    if(bucket.count>=limit)return false;
    bucket.count++;return true;
  }

  private async prune(){
    try{
      await this.options.store.db.run(`DELETE FROM plugin_control_state WHERE id IN
        (SELECT e.id FROM plugin_control_state e WHERE e.kind='developer_event' AND NOT EXISTS
           (SELECT 1 FROM plugin_control_state d WHERE d.kind='developer_delivery' AND d.item_id=e.metadata_json->>'id' AND d.revision='pending')
         ORDER BY e.control_seq DESC LIMIT 200 OFFSET $1)`,[maxEventRows]);
      await this.options.store.db.run(`DELETE FROM plugin_control_state WHERE id IN
        (SELECT id FROM plugin_control_state WHERE kind='developer_delivery' AND revision<>'pending' ORDER BY control_seq DESC OFFSET $1)`,[maxDeliveryRows]);
    }catch{this.recordStorageFailure();}
  }
  private publicEndpoint(endpoint:WebhookEndpoint):DeveloperWebhookView{
    const {secret:_,...visible}=endpoint;return {...visible,hasSecret:true};
  }

  private async persist(endpoints:WebhookEndpoint[]){
    if(this.closed)throw new DeveloperAccessError('developer_unavailable',503,moteText("Webhook 与 Developer API 暂不可用。"));
    if(Buffer.byteLength(JSON.stringify({version:1,endpoints}))>2*1024*1024)
      throw new DeveloperAccessError('developer_storage_limit',409,moteText("Webhook 配置已达到存储上限。"));
    try{await this.file.write({version:1,endpoints});}catch{throw new DeveloperAccessError('developer_storage_failed',503,moteText("Webhook 配置未保存，操作未生效。"));}
    this.endpoints=endpoints;await this.scheduleNext();
  }

  private serialize<T>(run:()=>Promise<T>):Promise<T>{
    const work=this.sequence.catch(()=>{}).then(async ()=>{
      if(this.closed)throw new DeveloperAccessError('developer_unavailable',503,moteText("Webhook 与 Developer API 暂不可用。"));
      return await run();
    });this.sequence=work;return work;
  }
}
