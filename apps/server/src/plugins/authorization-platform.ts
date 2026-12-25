import {AsyncLocalStorage} from 'node:async_hooks';
import {timingSafeEqual,createHash} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {MOTE_PROTOCOL_RANGE,captureSchema,sourceItemSchema,fileRevisionSchema,type CaptureInput,type SyncCaptureItem} from '@mote/shared';
import type {StopReason} from '@mote/shared/plugin-contracts';
import type {SourceStore} from '../sources.js';
import type {FileStore} from '../files.js';
import type {MaterialStore} from '../materials.js';
import type {MaterialMemoryWork} from '../material-memory-work.js';
import type {ConnectorConfig} from '../connectors/types.js';
import {moteText} from '../i18n.js';
import {INGRESS_PROTOCOL_VERSION} from '../ingress.js';
import {ConnectionError,type ConnectionCredential,type ConnectionRouteContext,type Connections} from '../connections.js';
import type {LoginHandoffs} from '../login-handoffs.js';
import {LocalRateLimit,LocalRateLimitError,localRateLimitErrors,localRetryHeader,verifiedCredentialIdentity} from '../local-rate-limits.js';
import {safeError} from '../diagnostics.js';
import type {IngressService} from '../ingress.js';
import {assertExternalCaptures,assertCaptureAttachments} from '../capture-admission.js';
import type {BackgroundModelAuthorization,ModelConnection} from '../background-model-authorization.js';
import {sourceModelIdentity,type ModelAuthorizationHost} from '../model-authorization-host.js';
import {registerModelAuthorizationRoutes} from './model-authorization-routes.js';
import {McpOAuthServer} from '../connectors/mcp-oauth.js';
import {registerMcpOAuthRoutes} from '../connectors/mcp-oauth-routes.js';
import {automaticMemoryGrantSchema,type AutomaticMemoryGrant,type MemoryInputAuthorization} from '../memory-input-authorization.js';
import type {RequestAuthority,RequestAuthorization,CommitAuthority,CommitAuthorization,CaptureIntake,SourceIntake} from './central-contracts.js';
import type {VaultAuthorizationFactories} from './vault-platform.js';
import {authorizationControlPort,authorizationHostPort,connectionsPort,handoffsPort,type AuthorizationControlPort,type AuthorizationHostPort,type ConnectionsPort,type HandoffsPort} from '../plugin-runtime-ports.js';

export interface AuthorizationPlatformOptions {
  readonly ownerToken:string;
  readonly connectorConfiguration?:()=>ConnectorConfig|undefined;
  readonly allowedOrigins?:readonly string[];
  readonly clock?:()=>number;
}
export interface AuthorizationPlatformDependencies {
  readonly vault:VaultAuthorizationFactories;
  readonly availableModelConnections:()=>ModelConnection[];
  /** Matches existing buildApp ownership: supplied Connections is owned and closed. */
  readonly connections?:Connections;
}
export interface AuthorizationRepositories {
  readonly sources:SourceStore;readonly files:FileStore;readonly materials:MaterialStore;
  readonly ingress?:IngressService;readonly memoryInputs?:MemoryInputAuthorization;readonly memoryWork?:MaterialMemoryWork;
}
export interface BoundAuthorizationRequest {
  readonly authorization?:string;readonly method:string;readonly route:string;
  readonly params?:Readonly<{id?:string}>;readonly origin?:string;readonly signal?:AbortSignal;
}

type RequestState={credential?:Readonly<ConnectionCredential>;mcp?:{write:boolean;sourceIds:readonly string[];staticTokenHash?:string};
  controller:AbortController;signal:AbortSignal;active:boolean;bound?:Readonly<Omit<BoundAuthorizationRequest,'authorization'|'signal'>>;timer?:ReturnType<typeof setTimeout>};
type Target={kind:'capture';input:CaptureInput}|{kind:'captures';input:CaptureInput[]}|{kind:'sync';input:SyncCaptureItem[]}|{kind:'source'|'sources';sourceId:string;input:unknown};
type Admission={request:RequestAuthority;target:Target;active:boolean};
const denied=(code='connection_scope_denied',status=403)=>new ConnectionError(code,status,'Authorization is unavailable');
const equalBearer=(header:string|undefined,token:string|undefined)=>{
  if(typeof header!=='string'||!token)return false;const supplied=Buffer.from(header),expected=Buffer.from('Bearer '+token);
  return supplied.length===expected.length&&timingSafeEqual(supplied,expected);
};

/** All admission/issuer/control members are trusted server assembly only, never ordinary
 * plugin ports. ALS carries an already-issued admission; provenance, request, target,
 * existing policy and current domain fences are independently checked at actual writes. */
export function createAuthorizationPlatform(options:AuthorizationPlatformOptions,dependencies:AuthorizationPlatformDependencies){
  if(!options.ownerToken)throw denied('authorization_unavailable',503);
  const ownerToken=options.ownerToken,now=options.clock??Date.now,origins=[...(options.allowedOrigins??[])];
  const configuration=options.connectorConfiguration??(()=>undefined);
  let phase:'created'|'prepared'|'bound'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let control:BackgroundModelAuthorization|undefined,host:ModelAuthorizationHost|undefined,connections:Connections|undefined,handoffs:LoginHandoffs|undefined;
  let repositories:AuthorizationRepositories|undefined,ingress:IngressService|undefined,closing:Promise<void>|undefined;
  let controlPort:AuthorizationControlPort|undefined,hostPort:AuthorizationHostPort|undefined,connectionsPortValue:ConnectionsPort|undefined,handoffsPortValue:HandoffsPort|undefined;
  let routesInstalled=false,modelRoutesInstalled=false,oauthRoutesInstalled=false;
  const disposers:(()=>void)[]=[],pending=new Set<Promise<unknown>>();
  const requestRegistry=new WeakMap<object,RequestState>(),commitRegistry=new WeakMap<object,Admission>();
  const liveAdmissions=new Set<Admission>();
  const liveRequests=new Map<RequestAuthority,RequestState>(),memoryRuns=new Set<{controller:AbortController;assert:()=>Promise<void>}>();
  const context=new AsyncLocalStorage<Admission>();
  const loginAdmissions=new Map<string,LocalRateLimit>(),loginFailures=new Map<string,LocalRateLimit>();
  // Call only for the fixed, locally registered login/pairing route sets below.
  // A full public entry point cannot consume another entry point's key space.
  const takeLogin=(limits:Map<string,LocalRateLimit>,route:string,key:string)=>{
    if(phase==='stopped'||phase==='disposed')throw denied('authorization_unavailable',503);
    let limit=limits.get(route);if(!limit){limit=new LocalRateLimit(10,now);limits.set(route,limit);}limit.take(key);
  };
  const running=()=>{if(phase!=='active'&&phase!=='quiescing')throw denied('authorization_unavailable',503);};
  const ready=()=>{if(!control||phase==='stopped'||phase==='disposed')throw denied('authorization_unavailable',503);};
  const track=<T>(work:Promise<T>):Promise<T>=>{pending.add(work);void work.then(()=>pending.delete(work),()=>pending.delete(work));return work;};
  const state=(request:RequestAuthority)=>{
    running();const found=request&&typeof request==='object'?requestRegistry.get(request):undefined;
    if(!found||!found.active)throw denied('connection_revoked',401);return found;
  };
  function assertRequest(request:RequestAuthority,bind=true){
    // Source, file and registration policies call this inside their write.
    // Recheck the same request after any delayed projection flush.
    if(bind)connections?.assertAtCommit(()=>{assertRequest(request,false);});
    const value=state(request);value.signal.throwIfAborted();
    if(value.credential)connections!.assertActive(value.credential);
    if(value.mcp){
      const config=configuration();if(!config?.mcpEnabled||value.mcp.write&&!config.mcpWriteEnabled)throw denied('mcp_disabled',503);
      if(value.mcp.staticTokenHash!==undefined&&value.mcp.staticTokenHash!==createHash('sha256').update('Bearer '+(value.mcp.write?config.mcpWriteToken:config.mcpReadToken)).digest('hex'))throw denied('connection_revoked',401);
    }
    return value;
  }
  function releaseRequest(request:RequestAuthority){
    const value=requestRegistry.get(request);if(!value)return;value.active=false;liveRequests.delete(request);if(value.timer)clearTimeout(value.timer);
    if(!value.controller.signal.aborted)value.controller.abort(denied('connection_revoked',401));
  }
  const owner=(value:RequestState)=>!value.mcp&&(!value.credential||value.credential.scope==='owner');
  const requestChecks={
    authenticate(header:string|undefined):RequestAuthority|undefined {
      if(phase!=='active')return;
      const credential=connections!.authenticate(header);
      if(!equalBearer(header,ownerToken)&&!credential)return;
      const controller=new AbortController(),reference:object=Object.freeze({});
      requestRegistry.set(reference,{credential:credential?{...credential}:undefined,controller,signal:controller.signal,active:true});
      return reference as RequestAuthority;
    },
    assertCurrent(request:RequestAuthority){assertRequest(request);},
    assertOwnDevice(request:RequestAuthority,input:{deviceId:string}){const value=assertRequest(request);if(!owner(value)){if(value.mcp)throw denied();connections!.assertOwnDevice(value.credential!,input);}},
    assertOwnPlatform(request:RequestAuthority,platform:unknown){
      const value=assertRequest(request);
      if(!owner(value)){if(value.mcp)throw denied();connections!.assertPlatform(value.credential!,platform);}
    },
    async assertOwnSource(request:RequestAuthority,sourceId:string){
      const value=assertRequest(request);
      if(value.mcp){if(!value.mcp.write||!value.mcp.sourceIds.includes(sourceId)||!configuration()?.mcpWriteSourceIds?.includes(sourceId))throw denied('mcp_write_scope_denied');}
      else if(!owner(value))await connections!.assertOwnSource(value.credential!,sourceId);
      assertRequest(request);
    },
    async assertCapture(request:RequestAuthority,input:CaptureInput){
      const value=assertRequest(request);if(value.mcp)throw denied();
      if(!owner(value))await connections!.assertCapture(value.credential!,input);
      assertExternalCaptures([input],owner(value));await assertCaptureAttachments([input],repositories!.files,owner(value)?undefined:value.credential);
    },
  } satisfies RequestAuthorization;
  async function policy(request:RequestAuthority,target:Target){
    const value=assertRequest(request),bound=value.bound;if(!bound)throw denied();
    const syncBatch=bound.route==='/api/sync/batch'&&bound.method==='POST';
    if(target.kind==='sync'){
      if(!syncBatch||value.mcp)throw denied();
      // The transport checks every item before probing any blob. This
      // request fence also runs at issuance, on revocation and at return.
    }else if(target.kind==='capture'||target.kind==='captures'){
      const routes=target.kind==='capture'?['/api/captures','/api/notes']:['/api/captures/batch','/api/captures/bundle'];
      if(bound.method!=='POST'||(!routes.includes(bound.route)&&!syncBatch))throw denied();
      for(const input of target.kind==='capture'?[target.input]:target.input)await requestChecks.assertCapture(request,input);
    }else{
      const mcp=bound.route==='/mcp'&&target.kind==='source';
      if(!mcp&&!syncBatch&&(bound.method!==(target.kind==='source'?'PUT':'POST')||bound.route!==(target.kind==='source'?'/api/sources/:id/items':'/api/sources/:id/items/batch')||bound.params?.id!==target.sourceId))throw denied();
      await requestChecks.assertOwnSource(request,target.sourceId);
      if(!(await repositories!.sources.getSource(target.sourceId)).enabled)throw denied();
    }
    assertRequest(request);
  }
  function admission(authority:CommitAuthority,actual?:Target){
    running();const value=authority&&typeof authority==='object'?commitRegistry.get(authority):undefined;
    if(!value||!value.active||context.getStore()!==value)throw denied('commit_authority_invalid');
    if(actual&&actual.kind!==value.target.kind)throw denied('commit_target_mismatch');
    if(actual&&(actual.kind==='source'||actual.kind==='sources')&&(value.target.kind==='source'||value.target.kind==='sources')&&actual.sourceId!==value.target.sourceId)throw denied('commit_target_mismatch');
    return policy(value.request,actual??value.target).then(()=>{
      if(!value.active||context.getStore()!==value)throw denied('commit_authority_invalid');
    });
  }
  const commits={
    capture():CommitAuthority{
      const value=context.getStore();if(!value?.active)throw denied('commit_authority_invalid');assertRequest(value.request);
      const reference:object={};commitRegistry.set(reference,value);return reference as CommitAuthority;
    },
    assertCurrent(authority:CommitAuthority){return admission(authority);},
  } satisfies CommitAuthorization;
  async function withTarget<T>(request:RequestAuthority,target:Target,work:()=>Promise<T>):Promise<T>{
    await policy(request,target);const accepted:Admission={request,target,active:true};liveAdmissions.add(accepted);
    return context.run(accepted,()=>{
      try{return track(Promise.resolve(work()).then(async value=>{await policy(request,accepted.target);return value;}).finally(()=>{accepted.active=false;liveAdmissions.delete(accepted);}));}
      catch(error){accepted.active=false;liveAdmissions.delete(accepted);throw error;}
    });
  }
  const ingressRequired=()=>{if(!ingress)throw denied('authorization_unavailable',503);return ingress;};
  function captureFence(authority:CommitAuthority){
    const accepted=commitRegistry.get(authority);
    if(!accepted?.active)throw denied('commit_authority_invalid');
    return {signal:assertRequest(accepted.request).signal,assertCurrent:()=>{
      if(!accepted.active)throw denied('commit_authority_invalid');
      assertRequest(accepted.request);
    }};
  }
  const captures={
    async capture(input:CaptureInput,authority:CommitAuthority){
      const actual=captureSchema.parse(input);await admission(authority,{kind:'capture',input:actual});
      return track(ingressRequired().capture(actual,()=>admission(authority,{kind:'capture',input:actual}),captureFence(authority)));
    },
    async captureSettled(inputs:CaptureInput[],authority:CommitAuthority){
      const actual=inputs.map(input=>captureSchema.parse(input));await admission(authority,{kind:'captures',input:actual});
      return track(ingressRequired().captureSettled(actual,(start,end)=>admission(authority,{kind:'captures',input:actual.slice(start,end)}),captureFence(authority)));
    },
  } satisfies CaptureIntake;
  /** Only the trusted sync transport can supply schema-checked, visible
   * references. The issuer and the chunk range stay inside this closure. */
  function captureSyncBatch(request:RequestAuthority,input:SyncCaptureItem[],signal:AbortSignal){
    return withTarget(request,{kind:'sync',input},()=>{
      const authority=commits.capture();
      return ingressRequired().captureSettledBlobs(input,async(start,end)=>{
        await admission(authority);
        for(let i=start;i<end;i++)await requestChecks.assertCapture(request,input[i]!);
      },AbortSignal.any([assertRequest(request).signal,signal]),captureFence(authority).assertCurrent);
    });
  }
  /** One-round-trip file revision admission. The sync transport admits the
   * original bytes separately (inline or content-addressed blob); this facade
   * fences the revision transaction exactly like a source item write. */
  const fileRevisions={
    async revision(input:unknown,authority:CommitAuthority,onCommit?:(id:string)=>unknown){
      const actual=fileRevisionSchema.parse(input);await admission(authority,{kind:'source',sourceId:actual.sourceId,input:actual});
      return track(repositories!.files.revision(actual,()=>admission(authority,{kind:'source',sourceId:actual.sourceId,input:actual}),onCommit));
    },
  };
  const sources={
    async sourceItem(sourceId:string,input:unknown,authority:CommitAuthority){
      const actual=sourceItemSchema.parse(input);await admission(authority,{kind:'source',sourceId,input:actual});
      return track(ingressRequired().sourceItem(sourceId,actual,()=>admission(authority,{kind:'source',sourceId,input:actual})));
    },
    async sourceBatch(sourceId:string,inputs:unknown,authority:CommitAuthority){
      if(!Array.isArray(inputs))throw denied('invalid_source_batch',400);
      const actual=inputs.map(input=>sourceItemSchema.parse(input));await admission(authority,{kind:'sources',sourceId,input:actual});
      return track(ingressRequired().sourceBatch(sourceId,actual,()=>admission(authority,{kind:'sources',sourceId,input:actual})));
    },
  } satisfies SourceIntake;
  function bindRequest(input:BoundAuthorizationRequest):RequestAuthority{
    if(phase!=='active')throw denied('authorization_unavailable',503);
    let reference:RequestAuthority|undefined,mcp:RequestState['mcp'];
    if(input.route==='/mcp'){
      const config=configuration();if(!config?.mcpEnabled)throw denied('mcp_disabled',503);
      if(input.origin&&!origins.includes(input.origin))throw denied('mcp_origin_denied');
      if(input.method!=='POST')throw denied('method_not_allowed',405);
      const issued=connections!.mcpAuthorization(input.authorization,config);
      const staticWrite=Boolean(config.mcpWriteEnabled&&config.mcpWriteSourceIds?.length&&equalBearer(input.authorization,config.mcpWriteToken));
      if(!issued&&!staticWrite&&!equalBearer(input.authorization,config.mcpReadToken))throw denied('mcp_unauthorized',401);
      // Credential MCP grants retain their own frozen source scope; static grants keep only private token identity.
      mcp={write:Boolean(issued?.write||staticWrite),sourceIds:[...(issued?.write?issued.sourceIds??[]:staticWrite?config.mcpWriteSourceIds??[]:[])],...(!issued||!issued.write&&staticWrite?{staticTokenHash:createHash('sha256').update(input.authorization!).digest('hex')}:{})};
      const raw:object={},controller=new AbortController(),credential=issued?connections!.authenticate(input.authorization):undefined;
      requestRegistry.set(raw,{credential:credential?{...credential}:undefined,mcp,controller,signal:controller.signal,active:true});reference=raw as RequestAuthority;
    }else{
      reference=requestChecks.authenticate(input.authorization);if(!reference)throw denied('unauthorized',401);
      const entry=requestRegistry.get(reference)!;if(entry.credential)connections!.assertCollectorRoute(entry.credential,input.method,input.route);
    }
    const entry=requestRegistry.get(reference)!;
    entry.bound={method:input.method,route:input.route,params:input.params?{...input.params}:undefined,origin:input.origin};
    entry.signal=AbortSignal.any([entry.controller.signal,...(input.signal?[input.signal]:[])]);
    if(entry.credential?.expiresAt){const expiresAt=Date.parse(entry.credential.expiresAt);const expire=()=>{const remaining=expiresAt-now();if(remaining<=0){releaseRequest(reference!);return;}entry.timer=setTimeout(expire,Math.min(remaining,2147483647));entry.timer.unref();};expire();}
    liveRequests.set(reference,entry);
    if(input.signal){const revoke=()=>releaseRequest(reference!);input.signal.addEventListener('abort',revoke,{once:true});entry.controller.signal.addEventListener('abort',()=>input.signal!.removeEventListener('abort',revoke),{once:true});}
    try{assertRequest(reference);return reference;}catch(error){releaseRequest(reference);throw error;}
  }
  /** The single HTTP contribution for credentials and login handoffs. It is mounted
   * once by the host feature bridge; every handler dispatches against this
   * platform's current activation instead of installing a second route table. */
  function connectionRoutes(app:FastifyInstance,context:ConnectionRouteContext){
    if(routesInstalled)throw denied('connection_routes_installed',409);
    if(phase!=='bound'&&phase!=='prepared'&&phase!=='active'&&phase!=='quiescing')throw denied('authorization_unavailable',503);
    routesInstalled=true;
    const fixed=()=>{
      if(!connections||!handoffs)throw denied('authorization_unavailable',503);
      return {connections,handoffs};
    };
    const readable=()=>{if(phase!=='active'&&phase!=='quiescing')throw denied('authorization_unavailable',503);return fixed();};
    const writable=()=>{if(phase!=='active')throw denied('authorization_unavailable',503);return fixed();};
    const authorize=(request:FastifyRequest)=>()=>{const credential=context.identity(request);if(credential)connections!.assertActive(credential);};
    const publicAdmissions=new Set(['/api/login/exchange','/api/login/requests','/api/connections/redeem']);
    const ownerAdmissions=new Set(['/api/login/ticket','/api/login/session','/api/login/requests/:id/approve','/api/connections/invitations','/api/connections/collector-invitations']);
    const failedAdmissions=new Set([...ownerAdmissions,'/api/login/poll','/api/login/ack']);
    localRateLimitErrors(app);
    app.addHook('onRequest',async request=>{
      if(request.method!=='POST')return;
      const route=request.routeOptions.url??'';
      // Fastify owns proxy trust. Never parse Forwarded/X-Forwarded-For here.
      if(publicAdmissions.has(route))takeLogin(loginAdmissions,route,request.ip);
      else if(ownerAdmissions.has(route))takeLogin(loginAdmissions,route,verifiedCredentialIdentity(request));
    });
    // The root auth hook rejects bad owner bearers before this child's
    // onRequest hook. Count those failures at the same narrow login surface.
    // Correct PKCE polls are instead isolated by their verified handoff below.
    app.addHook('onSend',async(request,reply,payload)=>{
      if(request.method!=='POST'||![400,401,410].includes(reply.statusCode)||!failedAdmissions.has(request.routeOptions.url??''))return payload;
      try{takeLogin(loginFailures,request.routeOptions.url??'',request.ip);}
      catch(error){
        if(!(error instanceof LocalRateLimitError))throw error;
        localRetryHeader(reply,error);reply.code(429);
        const failure=safeError(error);
        return JSON.stringify({error:failure.category,message:failure.message,requestId:request.id});
      }
      return payload;
    });
    app.post('/api/login/ticket',{bodyLimit:8192},request=>{
      const {handoffs}=writable(),{expiresAt}=z.object({expiresAt:z.number().int().positive().optional()}).strict().parse(request.body??{});
      const credential=context.identity(request),deadline=credential?.expiresAt?Date.parse(credential.expiresAt):undefined;
      // Root tickets carry only a trusted node origin. Never retain the root
      // bearer (or the request containing it) for a browser exchange.
      if(!credential)return handoffs.ticket({serverUrl:context.serverUrl??'http://127.0.0.1'},()=>{writable();},expiresAt);
      return handoffs.ticket(request.headers.authorization!.slice(7),authorize(request),deadline&&expiresAt?Math.min(deadline,expiresAt):deadline??expiresAt);
    });
    app.post('/api/login/exchange',{bodyLimit:8192},request=>writable().handoffs.exchange(request.body));
    app.post('/api/login/requests',{bodyLimit:8192},request=>writable().handoffs.create(request.body));
    app.get('/api/login/requests/:id',request=>readable().handoffs.detail((request.params as {id:string}).id));
    app.post('/api/login/requests/:id/approve',{bodyLimit:8192},request=>writable().handoffs.approve((request.params as {id:string}).id,authorize(request)));
    app.post('/api/login/requests/:id/reject',{bodyLimit:8192},request=>writable().handoffs.reject((request.params as {id:string}).id,authorize(request)));
    app.post('/api/login/poll',{bodyLimit:8192},request=>writable().handoffs.poll(request.body));
    app.post('/api/login/ack',{bodyLimit:8192},request=>writable().handoffs.poll(request.body,true));
    app.post('/api/login/session',{bodyLimit:8192},async request=>{
      const {connections}=writable(),{serverUrl,deviceId,deviceName,platform,durationMs}=z.object({serverUrl:z.string(),deviceId:z.string(),deviceName:z.string(),platform:z.enum(['android','macos','windows','linux','other']),durationMs:z.number().optional()}).strict().parse(request.body);
      const grant=await connections.session(serverUrl,deviceName,{deviceId,deviceName,platform},durationMs);
      try{authorize(request)();}catch(error){await connections.revoke(grant.credentialId);throw error;}return grant;
    });
    app.post('/api/login/logout',async request=>{
      const {connections}=writable(),credential=context.identity(request);
      if(!credential)return {revoked:false};
      const {revoked}=await connections.revoke(credential.id);
      return {revoked};
    });
    app.post('/api/connections/invitations',{bodyLimit:8192},request=>writable().connections.invite(request.body));
    app.post('/api/connections/collector-invitations',{bodyLimit:8192},request=>writable().connections.invite(request.body,'collector'));
    app.post('/api/connections/invitations/revoke',{bodyLimit:8192},request=>writable().connections.cancelInvitation(request.body));
    app.post('/api/connections/redeem',{bodyLimit:8192},request=>writable().connections.redeem(request.body));
    app.get('/api/connections',()=>readable().connections.inventory(configuration()));
    app.delete('/api/connections/:id',request=>writable().connections.revoke((request.params as {id:string}).id));
    app.post('/api/connections/mcp',{bodyLimit:8192},request=>writable().connections.mintMcp(request.body,configuration()));
    app.get('/api/connections/self',request=>{
      const {connections}=readable(),credential=context.identity(request);
      if(credential)connections.assertActive(credential);
      const owner=!credential||connections.isOwner(credential);
      // Current native clients require explicit protocol metadata.
      const protocol={protocol:MOTE_PROTOCOL_RANGE};
      return {credential:credential?{id:credential.id,scope:owner?'owner':credential.scope,label:credential.label,serverUrl:credential.serverUrl,...(credential.deviceId?{deviceId:credential.deviceId,deviceName:credential.deviceName,platform:credential.platform}:{})}:{id:'owner',scope:'owner',label:moteText("节点所有者")},node:{version:context.serverVersion,profile:context.profile??'default',...protocol},capabilities:{ingest:owner||credential?.scope==='collector',ingressVersion:Number(INGRESS_PROTOCOL_VERSION),ownSources:owner||credential?.scope==='collector',archiveRead:owner||credential?.scope==='mcp-read'}};
    });
  }
  /** The mote.models authorization table. It is mounted once by the host
   * feature bridge; every handler dispatches against this activation, so a
   * stopped or not-yet-started platform reports 503 instead of stale state.
   * `context.credential` is the same non-owner request identity the retired
   * feature adapter supplied. */
  function modelAuthorizationRoutes(app:FastifyInstance,context:{credential:(request:FastifyRequest)=>unknown}){
    if(modelRoutesInstalled)throw denied('model_authorization_routes_installed',409);
    if(phase!=='bound'&&phase!=='prepared'&&phase!=='active'&&phase!=='quiescing')throw denied('authorization_unavailable',503);
    modelRoutesInstalled=true;
    const controlGate:Pick<BackgroundModelAuthorization,'view'|'command'>={
      view:()=>{if(phase!=='active'&&phase!=='quiescing')throw denied('authorization_unavailable',503);return control!.view();},
      command:body=>{if(phase!=='active')throw denied('authorization_unavailable',503);return control!.command(body);},
    };
    registerModelAuthorizationRoutes(app,controlGate,context.credential);
  }
  /** OAuth uses this platform's credential owner and live connector policy. */
  function mcpOAuthRoutes(app:FastifyInstance,context:{directory:string;publicUrl?:string}){
    if(oauthRoutesInstalled)throw denied('oauth_routes_installed',409);
    running();
    const oauth=new McpOAuthServer({connections:connections!,directory:context.directory,clock:now,policy:()=>{
      const local=configuration();return {enabled:Boolean(local?.mcpEnabled),writeEnabled:Boolean(local?.mcpEnabled&&local.mcpWriteEnabled&&local.mcpWriteSourceIds?.length),writeSourceIds:local?.mcpWriteSourceIds??[]};
    }});
    registerMcpOAuthRoutes(app,{oauth,configuration,publicUrl:context.publicUrl,allowedOrigins:origins,ownerAuthorization:header=>{
      running();if(equalBearer(header,ownerToken))return true;const credential=connections!.authenticate(header);return !!credential&&connections!.isOwner(credential);
    }});
    oauthRoutesInstalled=true;
  }
  async function refreshFences(){
    for(const [request,value] of liveRequests)try{
      assertRequest(request);
    }catch(error){value.controller.abort(error);}
    for(const accepted of liveAdmissions)try{await policy(accepted.request,accepted.target);}catch(error){requestRegistry.get(accepted.request)?.controller.abort(error);}
    for(const run of memoryRuns)try{await run.assert();}catch(error){run.controller.abort(error);}
    await control?.revalidateActive();
  }
  async function withMemoryGrant<T>(raw:unknown,jobId:string,work:(signal:AbortSignal,assertCurrent:()=>Promise<void>)=>Promise<T>):Promise<T>{
    if(phase!=='active')throw denied('authorization_unavailable',503);
    const pin=automaticMemoryGrantSchema.parse(raw),inputs=repositories?.memoryInputs,memoryWork=repositories?.memoryWork;
    if(!inputs||!memoryWork||memoryWork.inputs!==inputs||!host||!control)throw denied('authorization_unavailable',503);
    const controller=new AbortController();
    const assert=async()=>{running();controller.signal.throwIfAborted();await inputs.assertClaimed(pin,jobId);if(!await memoryWork.authorized({id:jobId,automaticGrant:pin}))throw denied('memory_authorization_revoked',409);controller.signal.throwIfAborted();};await assert();
    const run={controller,assert};memoryRuns.add(run);
    // Each owner-selected recipe owns its trigger; retries retain that exact scope.
    return track(host.automatic(jobId,`memory:${pin.scope}`,[sourceModelIdentity(pin.sourceId,pin.inputKey)],async modelSignal=>{
      const signal=AbortSignal.any([controller.signal,modelSignal]);await assert();await control!.assertDisclosure([{sourceId:pin.sourceId}]);
      const result=await work(signal,assert);signal.throwIfAborted();await assert();return result;
    },controller.signal).finally(()=>{memoryRuns.delete(run);}));
  }
  function stopNow(){
    if(phase==='disposed')return;phase='stopped';
    for(const limits of [loginAdmissions,loginFailures]){for(const limit of limits.values())limit.close();limits.clear();}
    for(const value of liveRequests.values()){value.active=false;if(value.timer)clearTimeout(value.timer);value.controller.abort(denied('authorization_unavailable',503));}
    liveRequests.clear();for(const run of memoryRuns)run.controller.abort(denied('authorization_unavailable',503));control?.close();
  }
  function close(){
    if(closing)return closing;stopNow();
    closing=(async()=>{
      const errors:unknown[]=[];for(const dispose of disposers.splice(0).reverse())try{dispose();}catch(error){errors.push(error);}
      try{await handoffs?.close();}catch(error){errors.push(error);}
      await Promise.allSettled([...pending]);
      try{await connections?.close();}catch(error){errors.push(error);}
      context.disable();phase='disposed';if(errors.length)throw new AggregateError(errors,'Authorization platform disposal failed');
    })();return closing;
  }
  return Object.freeze({
    async prepare(){if(phase!=='created')throw denied('authorization_unavailable',503);try{control=dependencies.vault.authorizationControlForAssembly(dependencies.availableModelConnections);await control.view();controlPort=authorizationControlPort(control);phase='prepared';}catch(error){try{await close();}catch(cleanup){throw new AggregateError([error,cleanup],'Authorization preparation and cleanup failed',{cause:error});}throw error;}},
    bindRepositories(value:AuthorizationRepositories){
      if(phase!=='prepared')throw denied('authorization_unavailable',503);
      repositories=value;
      let bound:{host:ModelAuthorizationHost;connections:Connections;handoffs:LoginHandoffs;ingress?:IngressService};
      try{bound=dependencies.vault.authorizationRepositoriesForAssembly({control:control!,sources:value.sources,files:value.files,materials:value.materials,...(value.ingress?{ingress:value.ingress}:{}),...(dependencies.connections?{connections:dependencies.connections}:{}),clock:now});}
      catch(error){if((error as {code?:string}).code==='authorization_repository_mismatch')throw denied('authorization_repository_mismatch',503);throw error;}
      ingress=bound.ingress;host=bound.host;connections=bound.connections;handoffs=bound.handoffs;
      hostPort=authorizationHostPort(host,controlPort!);connectionsPortValue=connectionsPort(connections);handoffsPortValue=handoffsPort(handoffs);
      connections.bindRoutes(connectionRoutes);
      const refresh=()=>{void refreshFences().catch(error=>{
        for(const run of memoryRuns)run.controller.abort(error);
        if(phase==='active')process.emitWarning(error);
      });};
      disposers.push(connections.onChange(refresh));
      if(value.memoryInputs){
        const inputs=value.memoryInputs,previous=inputs.onOriginalInput,observer:NonNullable<MemoryInputAuthorization['onOriginalInput']>=async(input,automatic)=>{await previous?.(input,automatic);await host!.source(input,automatic);};
        inputs.onOriginalInput=observer;disposers.push(()=>{if(inputs.onOriginalInput===observer)inputs.onOriginalInput=previous;});disposers.push(inputs.onInvalidated(refresh));
      }
      phase='bound';
    },
    async start(){if(phase!=='bound')throw denied('authorization_unavailable',503);try{await connections!.init();if(phase!=='bound')throw denied('authorization_unavailable',503);phase='active';}catch(error){try{await close();}catch(cleanup){throw new AggregateError([error,cleanup],'Authorization start and cleanup failed',{cause:error});}throw error;}},
    quiesce(_reason?:StopReason){if(phase==='active')phase='quiescing';},stop:async(_reason?:StopReason)=>{await close();},dispose:close,close,
    /** Public plugin/port consumers receive frozen closure facades, never the
     * Connections/control/host classes or their Store. */
    get assembly(){ready();return Object.freeze({connections:connectionsPortValue,handoffs:handoffsPortValue,modelAuthorization:controlPort!,modelAuthorizationHost:hostPort});},
    /** Trusted host assembly only. The real instances stay in this closed-over
     * host plugin; they are not a plugin service, port or native capability. */
    trusted(){ready();return Object.freeze({connections,handoffs,modelAuthorization:control!,modelAuthorizationHost:host});},
    validOwnerBearer(header:string|undefined){return phase!=='stopped'&&phase!=='disposed'&&equalBearer(header,ownerToken);},
    validStaticMcpBearer(header:string|undefined){
      const config=configuration();
      return !!config?.mcpEnabled&&(equalBearer(header,config.mcpReadToken)||!!config.mcpWriteEnabled&&equalBearer(header,config.mcpWriteToken));
    },
    requests:Object.freeze(requestChecks),commits:Object.freeze(commits),captureIntake:Object.freeze(captures),captureSyncBatch,sourceIntake:Object.freeze(sources),fileRevisions:Object.freeze(fileRevisions),
    bindRequest,releaseRequest,requestSignal:(request:RequestAuthority)=>assertRequest(request).signal,
    withCapture:<T>(request:RequestAuthority,input:CaptureInput|CaptureInput[],work:()=>Promise<T>)=>withTarget(request,Array.isArray(input)?{kind:'captures',input:input.map(value=>captureSchema.parse(value))}:{kind:'capture',input:captureSchema.parse(input)},work),
    withSource:<T>(request:RequestAuthority,sourceId:string,input:unknown,work:()=>Promise<T>)=>withTarget(request,Array.isArray(input)?{kind:'sources',sourceId,input:input.map(value=>sourceItemSchema.parse(value))}:{kind:'source',sourceId,input:sourceItemSchema.parse(input)},work),
    withFileRevision:<T>(request:RequestAuthority,input:unknown,work:()=>Promise<T>)=>{
      const actual=fileRevisionSchema.parse(input);
      return withTarget(request,{kind:'source',sourceId:actual.sourceId,input:actual},work);
    },
    withMemoryGrant,refreshFences,modelAuthorizationRoutes,mcpOAuthRoutes,
  });
}
export type AuthorizationPlatform=ReturnType<typeof createAuthorizationPlatform>;
