import {CONNECTIONS_REVISION} from './projection-revisions.js';
import { moteText } from './i18n.js';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {actionPluginIdentitySchema,centralConnectorActionTargetSchema,connectionClientPlatforms,connectionServerUrl,connectionUri,sourceIdSchema,type ConnectionInvitation} from '@mote/shared';
import {PrivateFile} from './connectors/private-file.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {SourceStore} from './sources.js';
import type {ConnectorConfig} from './connectors/types.js';
import {CAPTURE_ITEM_SQL,SOURCE_REGISTERED_SQL} from './unified-storage.js';

const deviceId=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/);
const label=z.string().trim().min(1).max(120);
const platform=z.enum([...connectionClientPlatforms,'other'] as const);
const timestamp=z.string().datetime();
const sourceId=z.string().min(1).max(128).regex(/^[^\0\r\n]+$/);
const eventKind=z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/);
const calendarTarget=centralConnectorActionTargetSchema.extend({calendarId:centralConnectorActionTargetSchema.shape.calendarId.unwrap(),capabilityId:z.literal('calendar.manage'),capabilityVersion:z.literal(1)});
const calendarGrant=z.object({name:z.string().min(1).max(1000),target:calendarTarget,identity:actionPluginIdentitySchema}).strict();
export type McpCalendarGrant=z.infer<typeof calendarGrant>;
const collectorSources=z.array(sourceIdSchema).max(500);
const credentialSchema=z.object({id:z.string().uuid(),label,scope:z.enum(['owner','collector','mcp-read','mcp-write','mcp-calendar','developer']),createdAt:timestamp,revokedAt:timestamp.optional(),expiresAt:timestamp.optional(),serverUrl:z.string().max(2048),hash:z.string().regex(/^[a-f0-9]{64}$/),deviceId:deviceId.optional(),deviceName:z.string().min(1).max(200).optional(),platform:platform.optional(),browser:z.literal(true).optional(),writeSourceIds:z.array(sourceId).max(500).optional(),allowedSourceIds:collectorSources.optional(),mcpResource:z.string().max(2048).optional(),calendarGrant:calendarGrant.optional(),eventSourceIds:z.array(sourceId).min(1).max(500).optional(),eventKinds:z.array(eventKind).min(1).max(20).optional(),rateLimitPerMinute:z.number().int().min(1).max(600).optional()}).strict()
  .refine(c=>c.scope!=='collector'||Boolean(c.deviceId&&c.platform),'Collector credentials require a device and platform')
  .refine(c=>!c.browser||c.scope==='collector'&&c.platform==='other'&&c.allowedSourceIds?.length===1,'Browser requires one collector source')
  .refine(c=>c.scope!=='developer'||Boolean(c.eventSourceIds?.length&&c.eventKinds?.length),'Developer credentials require an explicit event scope')
  .refine(c=>(c.scope==='mcp-calendar')===Boolean(c.calendarGrant),'Calendar credentials require an exact calendar grant');
const savedSchema=z.object({version:z.literal(1),credentials:z.array(credentialSchema)}).strict();
export type ConnectionCredential=z.infer<typeof credentialSchema>;
type Saved=z.infer<typeof savedSchema>;
type InvitationRecord={scope:'owner'|'collector';serverUrl:string;label:string;expiresAt:number;authorizedDeviceId?:string;allowedSourceIds?:string[];browser?:true};
export interface ConnectionFile {read():Promise<unknown>;write(value:Saved):Promise<void>}
export class ConnectionError extends Error {
  constructor(readonly code:string,readonly statusCode:number,readonly publicMessage:string){super(code);this.name='ConnectionError';}
}
const denied=()=>new ConnectionError('connection_scope_denied',403,moteText("此连接仅可同步本设备资料；中央管理和浏览需要单独使用所有者令牌。"));
// The implicit capture source belongs only to the matching device. An optional
// invitation scope narrows the device's sources, never grants another device.
export function collectorAllowsSource(c:ConnectionCredential,id:string):boolean{
  return c.scope==='collector'&&!!c.deviceId&&(!id.startsWith('device:')||id==='device:'+c.deviceId)
    &&(!c.allowedSourceIds||c.allowedSourceIds.includes(id));
}
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
function serverUrl(value:unknown){
  if(typeof value!=='string')throw new ConnectionError('connection_url_invalid',400,moteText("中央地址需为完整的 HTTPS 地址；本机回环地址可使用 HTTP。"));
  try{return connectionServerUrl(value);}catch{throw new ConnectionError('connection_url_invalid',400,moteText("中央地址需为完整的 HTTPS 地址，不能包含账号、路径、查询或片段。"));}
}
// Registered route templates, not URL prefixes: new API routes are denied by default.
const collectorRoutes=new Set([
  'GET /api/sync/endpoints','HEAD /api/sync/blobs/:sha256','PUT /api/sync/blobs/:sha256','POST /api/sync/batch',
  'POST /api/devices/heartbeat',
  'GET /api/capture-policy',
  'GET /api/managed-calendar-deliveries','POST /api/managed-calendar/:id/claim','POST /api/managed-calendar/:id/receipt',
  'GET /api/device-action-capabilities','POST /api/device-action-capabilities',
  'POST /api/notes','POST /api/captures','POST /api/captures/batch','POST /api/captures/bundle',
  'POST /api/capture-browser/reconcile',
  'GET /api/sources','POST /api/sources','PATCH /api/sources/:id',
  'PUT /api/sources/:id/items','POST /api/sources/:id/items/batch',
  'GET /api/file-sync/v1/capabilities','GET /api/file-sync/v1/head','GET /api/file-sync/v1/recovery',
  'GET /api/file-sync/v1/uploads/:id','POST /api/file-sync/v1/recovery/:id/uploads',
  'POST /api/file-sync/v1/manifests','POST /api/file-sync/v1/uploads',
  'POST /api/file-sync/v1/uploads/:id/commit','PUT /api/file-sync/v1/uploads/:id/parts/:part',
  'PUT /api/file-sync/v1/revisions',
]);
/** Trusted authorization assembly supplies the transport context; callers cannot
 * select a route verifier, issuer or repository through it. */
export interface ConnectionRouteContext {
  readonly serverVersion:string;
  readonly profile?:string;
  readonly serverUrl?:string;
  readonly identity:(request:FastifyRequest)=>ConnectionCredential|undefined;
}
export type ConnectionRoutes=(app:FastifyInstance,context:ConnectionRouteContext)=>void;
export class Connections {
  private credentials:ConnectionCredential[]=[];
  private invitations=new Map<string,InvitationRecord>();
  private sequence:Promise<unknown>=Promise.resolve();
  private closed=false;
  private readonly changed=new Set<()=>void>();
  private file:ConnectionFile;
  private clock:()=>number;
  private routeContribution:ConnectionRoutes|undefined;
  constructor(private store:Store,private sources:SourceStore,options?:{file?:ConnectionFile;clock?:()=>number}){
    this.file=options?.file??new PrivateFile<Saved>(join(store.directory,'connectors'),'client-connections.json');this.clock=options?.clock??Date.now;
  }
  /** Trusted assembly checks object provenance before taking lifecycle ownership. */
  usesStore(store:Store){return this.store===store&&this.sources.store===store;}
  async init(){
    if(this.closed)throw new ConnectionError('connection_closed',503,'Authorization platform is unavailable');
    try{const raw=await this.file.read();if(raw!==undefined){const saved=savedSchema.parse(raw);const ids=new Set(),hashes=new Set();for(const c of saved.credentials){serverUrl(c.serverUrl);if(ids.has(c.id)||hashes.has(c.hash)||(c.scope==='mcp-write'&&!c.writeSourceIds?.length)||(c.scope==='developer'&&(!c.eventSourceIds?.length||c.eventSourceIds.includes('*')||!c.eventKinds?.length)))throw Error();ids.add(c.id);hashes.add(c.hash);}this.credentials=saved.credentials;}}
    catch{throw new ConnectionError('connection_storage_invalid',503,moteText("连接凭据文件无法读取。保留数据并检查中央文件权限。"));}
  }
  private serialize<T>(run:()=>Promise<T>):Promise<T>{const work=this.sequence.catch(()=>{}).then(()=>{if(this.closed)throw new ConnectionError('connection_closed',503,moteText("中央正在关闭。稍后重试。"));return run();});this.sequence=work;return work;}
  private async persist(credentials:ConnectionCredential[]){
    // Reserve each record's revocation timestamp before issuing it, so a full store remains revocable.
    const reserved=credentials.map(c=>c.revokedAt?c:{...c,revokedAt:'2000-01-01T00:00:00.000Z'});
    if(Buffer.byteLength(JSON.stringify({version:1,credentials:reserved}))>2*1024*1024)throw new ConnectionError('connection_limit',409,moteText("连接记录已达到存储上限，联系节点管理员。"));
    try{await this.file.write({version:1,credentials});}catch{throw new ConnectionError('connection_storage_failed',503,moteText("连接凭据未保存，操作未生效。检查中央存储后重试。"));}
    this.credentials=credentials;
    for(const listener of this.changed)listener();
    await this.store.invalidation.bumpProjection(CONNECTIONS_REVISION);
  }
  private pruneInvitations(){for(const [key,value] of this.invitations)if(value.expiresAt<=this.clock())this.invitations.delete(key);}
  invite(raw:unknown,scope:'owner'|'collector'='owner'){
    if(this.closed)throw new ConnectionError('connection_closed',503,moteText("中央正在关闭。稍后重试。"));
    const input=z.object({serverUrl:z.string().max(2048),label,deviceId:deviceId.optional(),browser:z.literal(true).optional(),allowedSourceIds:scope==='collector'?collectorSources.optional():z.never().optional()}).strict().parse(raw),url=serverUrl(input.serverUrl);
    if(input.browser&&(scope!=='collector'||!input.deviceId||input.allowedSourceIds?.length!==1))throw denied();
    this.pruneInvitations();
    const code=randomBytes(32).toString('base64url'),expiresAt=this.clock()+10*60000;
    const invitation:ConnectionInvitation={format:'mote.connection',version:1,serverUrl:url,code,expiresAt:new Date(expiresAt).toISOString(),platforms:[...connectionClientPlatforms]};
    this.invitations.set(digest(code),{scope,serverUrl:url,label:input.label,expiresAt,authorizedDeviceId:input.deviceId,allowedSourceIds:input.allowedSourceIds,browser:input.browser});
    return {invitation,uri:connectionUri(invitation,this.clock()),scope};
  }
  cancelInvitation(raw:unknown){const {code}=z.object({code:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict().parse(raw);return this.serialize(async()=>{this.invitations.delete(digest(code));return {revoked:true as const};});}
  redeem(raw:unknown){
    const input=z.object({code:z.string().regex(/^[A-Za-z0-9_-]{43}$/),deviceId,deviceName:z.string().trim().min(1).max(200),platform,expectedCollectorSourceId:sourceIdSchema.optional()}).strict().parse(raw);
    return this.serialize(async()=>{
      this.pruneInvitations();const key=digest(input.code),invitation=this.invitations.get(key);
      if(!invitation)throw new ConnectionError('invitation_invalid_or_expired',410,moteText("邀请已使用、取消或过期。在中央重新生成。"));
      if(invitation.authorizedDeviceId&&invitation.authorizedDeviceId!==input.deviceId)throw new ConnectionError('invitation_device_mismatch',403,moteText("此邀请已绑定另一台设备。在中央确认设备后重新生成。"));
      // Check the server-held grant before rotating credentials or consuming
      // the code. A client-supplied constraint can only narrow an invitation.
      const expected=input.expectedCollectorSourceId;
      if(invitation.browser||expected!==undefined){
        if(!expected||input.platform!=='other'||invitation.scope!=='collector'||invitation.authorizedDeviceId!==input.deviceId||
           invitation.allowedSourceIds?.length!==1||invitation.allowedSourceIds[0]!==expected||expected.startsWith('device:'))throw denied();
      }
      const known=this.credentials.some(c=>c.deviceId===input.deviceId)||Boolean(await this.store.db.get('SELECT id FROM devices WHERE id=$1',[input.deviceId]))||(await this.sources.listSources()).some(s=>s.deviceId===input.deviceId);
      if(known&&!invitation.authorizedDeviceId)throw new ConnectionError('device_already_registered',409,moteText("此设备 ID 已在中央登记。由所有者选择该设备并生成绑定邀请。"));
      const token=randomBytes(32).toString('base64url'),now=new Date(this.clock()).toISOString();
      const credential:ConnectionCredential={id:randomUUID(),label:invitation.label,scope:invitation.scope,createdAt:now,serverUrl:invitation.serverUrl,hash:digest(token),deviceId:input.deviceId,deviceName:input.deviceName,platform:input.platform,...(expected?{browser:true as const}:{}),...(invitation.allowedSourceIds?{allowedSourceIds:[...new Set(invitation.allowedSourceIds)]}:{})};
      const next=this.credentials.map(c=>c.scope===invitation.scope&&c.deviceId===input.deviceId&&!c.revokedAt?{...c,revokedAt:now}:c);
      await this.persist([...next,credential]);
      this.invitations.delete(key);
      return {serverUrl:invitation.serverUrl,token,credentialId:credential.id,scope:invitation.scope};
    });
  }
  authenticate(header:string|undefined):ConnectionCredential|undefined{
    if(this.closed||typeof header!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(header))return;
    const hash=digest(header.slice(7));return this.credentials.find(c=>c.hash===hash&&!c.revokedAt&&(!c.expiresAt||Date.parse(c.expiresAt)>this.clock()));
  }
  assertAtCommit(check:()=>void){this.store.db.assertAtCommit(check);}
  assertActive(credential:ConnectionCredential){
    this.checkCredential(credential);
    // A file-backed revocation can race a PostgreSQL projection flush.
    // Every policy using this credential inherits the final check.
    this.store.db.assertAtCommit(()=>this.checkCredential(credential));
  }
  private checkCredential(credential:ConnectionCredential){if(!this.credentials.some(c=>c.id===credential.id&&!c.revokedAt&&(!c.expiresAt||Date.parse(c.expiresAt)>this.clock())))throw new ConnectionError('connection_revoked',401,moteText("此设备连接已撤销，重新配对。"));if(this.closed)throw new ConnectionError('connection_closed',503,moteText("中央正在关闭。稍后重试。"));}
  publicCredential(c:ConnectionCredential){const {hash:_,allowedSourceIds,writeSourceIds,mcpResource:__,calendarGrant,...visible}=c;return {...visible,...(allowedSourceIds?{allowedSourceIds:[...allowedSourceIds]}:{}),tokenHint:`…${c.id.slice(-8)}`,...(writeSourceIds?{writeSourceIds:[...writeSourceIds]}:{}),...(calendarGrant?{calendarName:calendarGrant.name}:{})};}
  inventory(config?:ConnectorConfig){return {items:this.credentials.map(c=>this.publicCredential(c)),mcp:{enabled:Boolean(config?.mcpEnabled),writeEnabled:Boolean(config?.mcpEnabled&&config.mcpWriteEnabled&&config.mcpWriteSourceIds?.length),writeSourceIds:config?.mcpWriteSourceIds??[]}};}
  revoke(id:string){z.string().uuid().parse(id);return this.serialize(async()=>{const found=this.credentials.find(c=>c.id===id);if(!found)throw new ConnectionError('connection_not_found',404,moteText("未找到此连接。"));if(!found.revokedAt)await this.persist(this.credentials.map(c=>c.id===id?{...c,revokedAt:new Date(this.clock()).toISOString()}:c));return {revoked:true as const,id};});}
  private async issueMcp(input:Pick<ConnectionCredential,'label'|'serverUrl'|'scope'|'writeSourceIds'|'calendarGrant'>){
    const token=randomBytes(32).toString('base64url');
    const credential:ConnectionCredential={...input,id:randomUUID(),createdAt:new Date(this.clock()).toISOString(),hash:digest(token)};
    await this.persist([...this.credentials,credential]);
    return {credential:this.publicCredential(credential),config:{mcpServers:{mote:{type:'http' as const,url:input.serverUrl+'/mcp',headers:{Authorization:`Bearer ${token}`}}}}};
  }
  mintMcp(raw:unknown,config?:ConnectorConfig){
    const input=z.object({serverUrl:z.string().max(2048),label,access:z.enum(['read','write'])}).strict().parse(raw),url=serverUrl(input.serverUrl);
    if(!config?.mcpEnabled)throw new ConnectionError('mcp_disabled',409,moteText("在 mote.yaml 配置 connectors.mcpReadToken 并开启 connectors.mcpEnabled，再重启节点。"));
    if(input.access==='write'&&(!config.mcpWriteEnabled||!config.mcpWriteSourceIds?.length))throw new ConnectionError('mcp_write_disabled',409,moteText("在 mote.yaml 配置 connectors.mcpWriteToken、connectors.mcpWriteSourceIds 并开启 connectors.mcpWriteEnabled，再重启节点。"));
    const sourceIds=input.access==='write'?z.array(z.string().min(1).max(128)).min(1).max(500).parse([...new Set(config.mcpWriteSourceIds)]):undefined;
    return this.serialize(()=>this.issueMcp({
      label:input.label,scope:input.access==='write'?'mcp-write':'mcp-read',serverUrl:url,...(sourceIds?{writeSourceIds:sourceIds}:{}),
    }));
  }
  /** A trusted Actions route resolves the owner's choice inside the issuance
   * queue. Reading the calendar catalog alone does not confer a grant. */
  mintMcpCalendar(raw:unknown,resolve:(target:McpCalendarGrant['target'])=>McpCalendarGrant|Promise<McpCalendarGrant>){
    const input=z.object({serverUrl:z.string().max(2048),label,target:calendarTarget}).strict().parse(raw);
    const url=serverUrl(input.serverUrl);
    return this.serialize(async()=>{
      const grant=calendarGrant.parse(await resolve(input.target));
      return this.issueMcp({label:input.label,scope:'mcp-calendar',serverUrl:url,calendarGrant:grant});
    });
  }
  mcpCalendarGrant(id:string){
    const c=this.credentials.find(c=>c.id===id);
    if(!c||c.scope!=='mcp-calendar'||!c.calendarGrant)return;
    this.assertActive(c);
    return structuredClone(c.calendarGrant);
  }
  mcpCalendarConnection(header:string|undefined){
    const c=this.authenticate(header);
    return c?.scope==='mcp-calendar'?c.id:undefined;
  }
  /** A Developer API credential reads the host event journal only. It has no
   * device, MCP, plugin-control or action authority, and its source scope is
   * frozen when issued. The full token is returned once; only its hash is kept. */
  mintDeveloper(raw:unknown){
    const input=z.object({label,sourceIds:z.array(sourceId).min(1).max(500),
      eventKinds:z.array(z.literal('material.archived')).min(1).max(20).optional(),
      rateLimitPerMinute:z.number().int().min(1).max(600).optional()}).strict().parse(raw);
    const sourceIds=[...new Set(input.sourceIds)];
    if(sourceIds.includes('*'))throw new ConnectionError('developer_scope_wildcard',400,moteText("开发者凭据必须列出明确来源，不能使用 * 通配。"));
    const eventKinds=[...new Set(input.eventKinds??['material.archived'] as const)];
    return this.serialize(async()=>{
      const token=randomBytes(32).toString('base64url');
      const c:ConnectionCredential={id:randomUUID(),label:input.label,scope:'developer',createdAt:new Date(this.clock()).toISOString(),
        serverUrl:'https://developer.invalid',hash:digest(token),eventSourceIds:sourceIds,eventKinds,rateLimitPerMinute:input.rateLimitPerMinute??60};
      await this.persist([...this.credentials,c]);
      return {token,credential:this.publicCredential(c)};
    });
  }
  /** OAuth access tokens are ordinary MCP credentials, so revocation and the
   * existing /mcp authorization path cover them without a second token store. */
  mintMcpOAuth(input:{serverUrl:string;label:string;access:'read'|'write';expiresAt:string;resource:string},policy:{enabled:boolean;writeEnabled:boolean;writeSourceIds:readonly string[]}){
    const url=serverUrl(input.serverUrl),access=z.enum(['read','write']).parse(input.access),expiresAt=z.string().datetime().parse(input.expiresAt);
    if(!policy.enabled)throw new ConnectionError('mcp_disabled',409,moteText("在 mote.yaml 配置 connectors.mcpReadToken 并开启 connectors.mcpEnabled，再重启节点。"));
    const sourceIds=access==='write'?z.array(z.string().min(1).max(128)).min(1).max(500).parse([...new Set(policy.writeSourceIds)]):[];
    if(access==='write'&&(!policy.writeEnabled||!sourceIds.length))throw new ConnectionError('mcp_write_disabled',409,moteText("在 mote.yaml 配置 connectors.mcpWriteToken、connectors.mcpWriteSourceIds 并开启 connectors.mcpWriteEnabled，再重启节点。"));
    if(Date.parse(expiresAt)<=this.clock())throw new ConnectionError('mcp_token_expired',400,'MCP token lifetime is invalid');
    return this.serialize(async()=>{
      const token=randomBytes(32).toString('base64url');
      const c:ConnectionCredential={id:randomUUID(),label:label.parse(input.label),scope:access==='write'?'mcp-write':'mcp-read',createdAt:new Date(this.clock()).toISOString(),serverUrl:url,hash:digest(token),expiresAt,...(sourceIds.length?{writeSourceIds:sourceIds}:{}),mcpResource:z.string().url().max(2048).parse(input.resource)};
      await this.persist([...this.credentials,c]);
      return {token,credential:this.publicCredential(c)};
    });
  }
  /** Refresh rotates the existing credential in place so an owner revocation
   * of that ID cannot race into a surviving second credential. */
  rotateMcpOAuth(input:{credentialId:string;write:boolean;expiresAt:string},policy:{enabled:boolean;writeEnabled:boolean;writeSourceIds:readonly string[]}){
    const expiresAt=z.string().datetime().parse(input.expiresAt);
    if(!policy.enabled)throw new ConnectionError('mcp_disabled',409,moteText("在 mote.yaml 配置 connectors.mcpReadToken 并开启 connectors.mcpEnabled，再重启节点。"));
    if(Date.parse(expiresAt)<=this.clock())throw new ConnectionError('mcp_token_expired',400,'MCP token lifetime is invalid');
    return this.serialize(async()=>{
      const found=this.credentials.find(c=>c.id===input.credentialId);
      if(!found||found.revokedAt)throw new ConnectionError('connection_revoked',401,moteText("此连接已撤销，重新授权。"));
      if(found.scope!==(input.write?'mcp-write':'mcp-read'))throw denied();
      if(found.scope==='mcp-write'&&(!policy.writeEnabled||!policy.writeSourceIds.length))throw new ConnectionError('mcp_write_disabled',409,moteText("MCP 写入权限已关闭。"));
      const token=randomBytes(32).toString('base64url'),updated={...found,hash:digest(token),expiresAt};
      await this.persist(this.credentials.map(c=>c.id===found.id?updated:c));
      return {token,credential:this.publicCredential(updated)};
    });
  }
  mcpAuthorization(header:string|undefined,config?:ConnectorConfig,resource?:string){
    const c=this.authenticate(header);if(!c||!['mcp-read','mcp-write'].includes(c.scope)||!config?.mcpEnabled)return;
    if(c.mcpResource&&c.mcpResource!==resource)return;
    const write=c.scope==='mcp-write',sourceIds=write?(c.writeSourceIds??[]).filter(id=>config.mcpWriteSourceIds?.includes(id)):undefined;
    if(write&&(!config.mcpWriteEnabled||!sourceIds?.length))return;
    return {write,sourceIds,authorize:()=>this.assertActive(c)};
  }
  /** Owner credentials are the explicit central-management authority. */
  isOwner(c:ConnectionCredential){return c.scope==='owner';}
  /** The host records events only while someone can actually consume them. */
  hasActiveDeveloper(){return this.credentials.some(c=>c.scope==='developer'&&!c.revokedAt&&(!c.expiresAt||Date.parse(c.expiresAt)>this.clock()));}
  async session(server:string,label:string,device?:{deviceId:string;deviceName:string;platform:z.infer<typeof platform>},durationMs=30*86400000,deadline?:number){
    const url=serverUrl(server);platform.parse(device?.platform??'other');
    if(device){deviceId.parse(device.deviceId);if(!device.deviceName.trim()||device.deviceName.length>200)throw new ConnectionError('invalid_device',400,'Invalid device');}
    if(![0,86400000,7*86400000,30*86400000].includes(durationMs))throw new ConnectionError('invalid_lifetime',400,'Invalid lifetime');
    return this.serialize(async()=>{
      const token=randomBytes(32).toString('base64url'),now=this.clock();
      const expiresAt=durationMs?Math.min(now+durationMs,deadline??Infinity):deadline;
      if(expiresAt!==undefined&&expiresAt<=now)throw new ConnectionError('login_expired',410,'Login link expired');
      const c:ConnectionCredential={id:randomUUID(),hash:digest(token),label:label.slice(0,120),scope:'owner',createdAt:new Date(now).toISOString(),serverUrl:url,...device,...(expiresAt?{expiresAt:new Date(expiresAt).toISOString()}:{} )};
      await this.persist([...this.credentials,c]);
      return {serverUrl:url,token,credentialId:c.id,scope:'owner' as const,...(c.expiresAt?{expiresAt:Date.parse(c.expiresAt)}:{})};
    });
  }
  assertCollectorRoute(credential:ConnectionCredential,method:string,route:string){
    this.assertActive(credential);
    if(route==='/api/connections/self'&&['GET','HEAD'].includes(method))return;
    if(this.isOwner(credential))return;
    if(credential.browser){
      if(method==='POST'&&(route==='/api/login/logout'||route==='/api/sources')||
         method==='GET'&&route==='/api/sources'||method==='PUT'&&route==='/api/sources/:id/items')return;
      throw denied();
    }
    const verb=method==='HEAD'?'GET':method;
    if(credential.scope==='collector'&&(collectorRoutes.has(method+' '+route)||collectorRoutes.has(verb+' '+route)))return;
    // Developer credentials are read-only over the shared event journal. They
    // cannot reach owner control, MCP, source authorization or action routes.
    if(credential.scope==='developer'&&verb==='GET'&&route==='/api/developer/v1/events')return;
    throw denied();
  }
  assertOwnDevice(c:ConnectionCredential,body:unknown){this.assertActive(c);if(!body||typeof body!=='object'||(body as {deviceId?:unknown}).deviceId!==c.deviceId)throw denied();}
  assertPlatform(c:ConnectionCredential,value:unknown){if(value!==(c.platform==='other'?'import':c.platform))throw denied();}
  private sourceBinding(id:string){
    return this.store.db.get(`SELECT device_id,platform,enabled,${SOURCE_REGISTERED_SQL} AS registered FROM sources WHERE id=$1`,[id]);
  }
  /** Before any staging or registration, check the persisted binding as well
   * as the proposed one. A lightweight registration may only create a new ID. */
  async assertSyncSource(c:ConnectionCredential,id:string,registration?:{deviceId:string;platform:string}){
    this.assertActive(c);
    if(!collectorAllowsSource(c,id))throw denied();
    if(registration){this.assertOwnDevice(c,registration);this.assertPlatform(c,registration.platform);}
    const current=await this.sourceBinding(id);this.assertActive(c);
    if(!current){if(!registration)throw denied();return;}
    if(!current.registered||!current.enabled||current.device_id!==c.deviceId)throw denied();
    this.assertPlatform(c,current.platform);
  }
  async assertOwnSource(c:ConnectionCredential,id:string){this.assertActive(c);if(c.scope==='collector'&&!collectorAllowsSource(c,id))throw denied();const source=await this.sources.getSource(id);this.assertActive(c);if(source.deviceId!==c.deviceId)throw denied();if(c.scope==='collector')this.assertPlatform(c,source.platform);}
  async assertCapture(c:ConnectionCredential,body:unknown){
    this.assertOwnDevice(c,body);
    if(c.scope==='collector'){
      const id='device:'+c.deviceId;
      if(!collectorAllowsSource(c,id))throw denied();
      const binding=await this.sourceBinding(id);this.assertActive(c);
      if(binding){
        if(!binding.enabled||binding.device_id!==c.deviceId)throw denied();
        this.assertPlatform(c,binding.platform);
      }
    }
    const input=body as {id?:unknown;provenance?:unknown;platform?:unknown;source?:unknown};
    this.assertPlatform(c,input.platform);if(input.provenance!==undefined||!['screen','ui_page','note','activity','media','notification','device_event'].includes(String(input.source)))throw denied();
    if(typeof input.id==='string'){
      // Check the same immutable fields as the original record. A replay
      // needs no OCR, file snapshots or other derived evidence hydration.
      const prior=await this.store.db.get(`SELECT payload_json->>'deviceId' AS "deviceId",
        payload_json->>'platform' AS platform,payload_json ? 'provenance' AS provenance
        FROM items WHERE id=$1 AND ${CAPTURE_ITEM_SQL}`,[input.id]);
      this.assertActive(c);
      if(prior&&(prior.deviceId!==c.deviceId||prior.platform!==input.platform||prior.provenance))throw denied();
    }
  }
  /** Trusted authorization assembly observes durable credential changes, never token values. */
  onChange(listener:()=>void){this.changed.add(listener);return ()=>{this.changed.delete(listener);};}
  /** Trusted authorization assembly provides the single HTTP contribution. The
   * contribution itself dispatches against the platform's current activation. */
  bindRoutes(routes:ConnectionRoutes){
    if(this.closed)throw new ConnectionError('connection_closed',503,'Authorization platform is unavailable');
    if(this.routeContribution)throw new ConnectionError('connection_routes_installed',409,'Connection routes are already installed');
    this.routeContribution=routes;
  }
  /** Mount the contributed route table once, before the host starts listening. */
  routes(app:FastifyInstance,context:ConnectionRouteContext){
    const routes=this.routeContribution;
    if(!routes)throw new ConnectionError('connection_routes_unavailable',503,'Authorization platform is unavailable');
    routes(app,context);
  }
  async close(){this.closed=true;this.invitations.clear();for(const listener of this.changed)listener();await this.sequence.catch(()=>{});this.changed.clear();}
}
