import {matchesSyncScope} from '../sources.js';
import {scheduler} from '../scheduler.js';
import {isDeepStrictEqual} from 'node:util';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {Credentials} from 'google-auth-library';
import type {SourceConnection,SourceItem} from '@mote/shared';
import sanitizeHtml from 'sanitize-html';
import {PrivateFile} from './private-file.js';
import {ConnectorError} from './types.js';
import {createGoogleOAuth,googleConfigured,readGoogleJson,type GmailContext,type GoogleDependencies} from './google-oauth.js';

export const gmailScope='https://www.googleapis.com/auth/gmail.readonly';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
type Part={mimeType?:string;filename?:string;headers?:{name:string;value:string}[];body?:{data?:string;attachmentId?:string;size?:number};parts?:Part[]};
type Message={id:string;threadId?:string;historyId?:string;internalDate?:string;labelIds?:string[];payload?:Part};
type State={version:1;tokens:Credentials;account?:string;historyId?:string;full?:{epoch:string;anchor:string;pageToken?:string};deltaPage?:string};
type History={messages?:{id:string}[];messagesAdded?:{message:{id:string}}[];messagesDeleted?:{message:{id:string}}[];labelsAdded?:{message:{id:string}}[];labelsRemoved?:{message:{id:string}}[]};

// The history record ID is a sync counter, not mail evidence. Compare the rest
// of the complete response, including headers, labels and attachment locators.
// Structural equality also ignores JSON object key order; arrays stay ordered.
function messageEvidence(message:Message){const {historyId:_,...evidence}=message;return evidence;}

/** MIME structure is transport metadata. Message text remains untrusted evidence, never instructions. */
export function gmailItems(message:Message,observedAt:string,reference=false):SourceItem[] {
  if(!/^[a-zA-Z0-9_-]{1,200}$/.test(message.id))throw new ConnectorError('gmail_message_invalid',502);
  const headers=message.payload?.headers??[];
  const header=(name:string)=>headers.find(h=>h.name.toLowerCase()===name)?.value;
  const bodies:string[]=[],attachments:{name:string;mimeType?:string}[]=[];
  let nodes=0;
  const visit=(part:Part,depth:number):void=>{
    if(++nodes>1000||depth>20)throw new ConnectorError('gmail_mime_limit',413);
    if(part.filename){if(attachments.length<100)attachments.push({name:part.filename.slice(0,1000),...(part.mimeType===undefined?{}:{mimeType:part.mimeType.slice(0,200)})});return;}
    if(part.mimeType==='multipart/alternative'){
      const chosen=part.parts?.find(p=>p.mimeType==='text/plain')??part.parts?.find(p=>p.mimeType==='text/html');
      if(chosen){visit(chosen,depth+1);return;}
    }
    if(part.body?.data&&['text/plain','text/html'].includes(part.mimeType??'')){
      const text=Buffer.from(part.body.data,'base64url').toString('utf8');
      bodies.push(part.mimeType==='text/html'?sanitizeHtml(text,{allowedTags:[],allowedAttributes:{},nonTextTags:['style','script','textarea','option']}):text);
    }
    for(const child of part.parts??[])visit(child,depth+1);
  };
  if(message.payload)visit(message.payload,0);
  const text=bodies.join('\n\n');if(text.length>3_200_000)throw new ConnectorError('gmail_message_too_large',413);
  const parts=Math.max(1,Math.ceil(text.length/32000)),date=header('date'),recordedAt=date&&Number.isFinite(Date.parse(date))?new Date(date).toISOString():undefined;
  const receivedAt=message.internalDate&&Number.isFinite(Number(message.internalDate))?new Date(Number(message.internalDate)).toISOString():undefined;
  return Array.from({length:reference?1:parts},(_,part)=>{
    const item:SourceItem={externalId:`${message.id}:${part}`,revision:'pending',observedAt,title:(header('subject')??'').slice(0,2000),text:reference?'':text.slice(part*32000,(part+1)*32000),
      kind:'message',layer:reference?'reference':'snapshot',deleted:false,mimeType:'text/plain',uri:`https://mail.google.com/mail/u/0/#all/${message.id}`,
      document:{contentRole:'other',...(recordedAt?{recordedAt,timeBasis:'recorded' as const}:{timeBasis:'unknown' as const}),attachments,
        originalMetadata:{provider:'gmail',messageId:message.id,threadId:message.threadId??'',labels:(message.labelIds??[]).slice(0,100),from:(header('from')??'').slice(0,2000),to:(header('to')??'').slice(0,2000),cc:(header('cc')??'').slice(0,2000),...(receivedAt?{receivedAt}:{}),part,parts:reference?1:parts,totalCharacters:text.length,attachmentsCollected:false}}};
    item.revision=hash(JSON.stringify({...item,observedAt:undefined,revision:undefined}));return item;
  });
}

/** Read-only Gmail source: bounded pages, durable checkpoints, replay-safe source revisions. */
export class GmailConnector {
  private saved:State={version:1,tokens:{}};
  private file:PrivateFile<State>;
  private archives:GmailContext['archives'];
  private pending=new Map<string,{verifier:string;expires:number}>();
  private sequence:Promise<unknown>=Promise.resolve();
  private running?:Promise<{imported:number;duplicates:number;hasMore:boolean}>;
  private abort=new AbortController();private closed=false;private timer?:()=>void;
  private initialized=false;private syncIntervalMs?:number;
  private state:'idle'|'syncing'|'error'|'permission_required'='idle';private code?:string;private lastSyncAt?:string;
  constructor(private ctx:GmailContext,private dependencies:GoogleDependencies={}){
    this.archives=ctx.archives;
    this.file=new PrivateFile(ctx.directory,'gmail.json');
  }
  private get clock(){return this.dependencies.clock??Date.now;}
  get configured(){return googleConfigured(this.ctx.configuration);}
  private get sourceId(){return `gmail-${hash(this.saved.account??'').slice(0,24)}`;}
  status(){return {configured:this.configured,connected:Boolean(this.saved.account&&this.saved.tokens.refresh_token),account:this.saved.account,state:this.state,code:this.code,lastSyncAt:this.lastSyncAt,hasMore:Boolean(this.saved.full||this.saved.deltaPage),readOnly:true,attachmentsCollected:false};}
  private serialize<T>(fn:()=>Promise<T>){const result=this.sequence.catch(()=>{}).then(()=>{this.check();return fn();});this.sequence=result.catch(()=>{});return result;}
  private check(){if(this.closed||this.abort.signal.aborted)throw new ConnectorError('connector_closed',503);}
  private oauth(){return createGoogleOAuth(this.ctx.configuration,this.dependencies);}
  async init(){const saved=await this.file.read();if(saved){if(saved.version!==1||!saved.tokens)throw new ConnectorError('gmail_credentials_invalid',503);this.saved=saved;}
    this.initialized=true;this.configureSyncInterval(this.ctx.configuration?.syncIntervalMs??300000);}
  configureSyncInterval(intervalMs:number){
    const interval=Math.max(60000,intervalMs);
    if(this.timer&&this.syncIntervalMs===interval)return;
    if(this.timer)this.timer();this.timer=undefined;this.syncIntervalMs=interval;
    if(!this.initialized||this.closed||!this.configured)return;
    this.timer=scheduler.register('connector.gmail.sync',interval,()=>{if(this.saved.account&&!this.closed)return this.sync();});
  }
  async start(){this.check();for(const [key,value]of this.pending)if(value.expires<this.clock())this.pending.delete(key);
    const oauth=this.oauth(),codes=await oauth.generateCodeVerifierAsync(),state=`gmail.${randomBytes(32).toString('base64url')}`;this.check();this.pending.set(state,{verifier:codes.codeVerifier,expires:this.clock()+600000});
    return {authorizationUrl:oauth.generateAuthUrl({access_type:'offline',scope:[gmailScope],prompt:'consent',state,code_challenge:codes.codeChallenge,code_challenge_method:'S256' as never}),expiresIn:600};}
  callback(state:string,code:string){const request=this.pending.get(state);this.pending.delete(state);if(!request||request.expires<this.clock())return Promise.reject(new ConnectorError('gmail_state_invalid',400));
    return this.serialize(async()=>{
      let tokens:Credentials;try{({tokens}=await this.oauth().getToken({code,codeVerifier:request.verifier}));}catch{throw new ConnectorError('gmail_authorization_failed',400);}
      this.check();if(!tokens.refresh_token)throw new ConnectorError('google_offline_access_required',400);
      if(!tokens.scope?.split(' ').includes(gmailScope))throw new ConnectorError('gmail_scope_missing',403);
      const previous=this.saved;this.saved={version:1,tokens};
      try{
        const profile=await this.api<{emailAddress:string}>('profile');
        if(typeof profile.emailAddress!=='string'||profile.emailAddress.length>320)throw new ConnectorError('gmail_profile_invalid',502);
        this.check();this.saved.account=profile.emailAddress.toLowerCase();await this.file.write(this.saved);
        if(previous.account&&previous.account!==this.saved.account)await this.ctx.sources.update(`gmail-${hash(previous.account).slice(0,24)}`,{enabled:false});
        await this.ctx.sources.register({id:this.sourceId,name:`Gmail · ${this.saved.account}`.slice(0,200),kind:'gmail',deviceId:this.sourceId,platform:'import',retention:'snapshot',enabled:true});
        await this.ctx.sources.update(this.sourceId,{enabled:true});this.state='idle';this.code=undefined;
      }catch(error){this.saved=previous;await this.file.write(previous);throw error;}
    });}
  private async api<T>(path:string,query:Record<string,string>={},validate?:()=>Promise<void>):Promise<T>{
    await validate?.();
    this.check();const oauth=this.oauth();oauth.setCredentials(this.saved.tokens);let token:string|null|undefined;
    try{token=(await oauth.getAccessToken()).token;}catch{throw new ConnectorError('gmail_permission_required',401);}
    this.check();if(!token)throw new ConnectorError('gmail_permission_required',401);
    this.saved.tokens={...this.saved.tokens,...oauth.credentials,refresh_token:oauth.credentials.refresh_token??this.saved.tokens.refresh_token};
    const url=new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);for(const [k,v]of Object.entries(query))url.searchParams.set(k,v);
    await validate?.();this.check();
    const response=await (this.dependencies.fetch??fetch)(url,{method:'GET',headers:{Authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(20000)])});
    this.check();
    if(!response.ok)throw new ConnectorError([401,403].includes(response.status)?'gmail_permission_required':response.status===404?'gmail_not_found':response.status===429?'gmail_rate_limited':'gmail_request_failed',response.status);
    return await readGoogleJson<T>(response,{tooLarge:'gmail_response_too_large',invalid:'gmail_response_invalid'},()=>this.check());
  }
  private async removeMessage(id:string,source:SourceConnection){
    return this.ctx.sources.withSyncScope(source,async()=>{
      this.check();
      const partIds=await this.ctx.syncState.partIds(this.sourceId,id);
      for(const partId of partIds){const prior=await this.ctx.sources.getItem(this.sourceId,partId);if(prior){const {captureId,sourceId,receivedAt,current,...item}=prior;await this.ctx.sources.upsert(this.sourceId,{...item,text:'',deleted:true,observedAt:new Date(this.clock()).toISOString(),revision:hash(`deleted:${prior.revision}`)});}}
      await this.ctx.syncState.forgetMember(this.sourceId,id);
      this.check();
    });
  }
  private async collect(id:string,epoch:string,source:SourceConnection,validate:()=>Promise<void>){
    if(!/^[a-zA-Z0-9_-]{1,200}$/.test(id))throw new ConnectorError('gmail_message_invalid',502);
    let message:Message;try{message=await this.api<Message>(`messages/${encodeURIComponent(id)}`,{format:'full'},validate);}catch(error){if(error instanceof ConnectorError&&error.statusCode===404){await this.removeMessage(id,source);return {imported:0,duplicates:0};}throw error;}
    if(message.id!==id)throw new ConnectorError('gmail_message_identity_mismatch',502);
    return this.ctx.sources.withSyncScope(source,async()=>{
      this.check();
      const items=gmailItems(message,new Date(this.clock()).toISOString(),source.retention==='reference');
      const priorFileId=(await this.ctx.sources.getItem(this.sourceId,`${id}:0`))?.document?.fileId;
      // Equal evidence retains the complete immutable original, including its old
      // counter. Substituting a new file ID would change both source hashes and
      // Material assets even when all extracted text and effective context agree.
      const original=source.retention==='reference'?undefined:priorFileId&&isDeepStrictEqual(messageEvidence(JSON.parse((await this.archives.read(priorFileId)).toString('utf8'))),messageEvidence(message))
        ?await this.archives.get(priorFileId):await this.archives.put({name:`gmail-${id}.json`,mimeType:'application/json',bytes:Buffer.from(JSON.stringify(message))});
      if(original)for(const item of items)item.document={...item.document,fileId:original.id};
      for(const item of items){const prior=await this.ctx.sources.getItem(this.sourceId,item.externalId);const semantic=(v:SourceItem)=>({title:v.title,text:v.text,layer:v.layer,deleted:v.deleted,document:v.document,uri:v.uri});item.revision=prior&&isDeepStrictEqual(semantic(prior),semantic(item))?prior.revision:hash(`${item.revision}:${prior?.revision??''}`);}
      const result=await this.ctx.sources.upsertBatch(this.sourceId,items,async ()=>{this.check();if(!(await this.ctx.sources.getSource(this.sourceId)).enabled)throw new ConnectorError('gmail_source_paused',409);},async receipt=>{if(original)await this.archives.attach(receipt.id,[original.id]);});
      // Remove obsolete tail chunks when a provider revision becomes shorter.
      for(const partId of await this.ctx.syncState.partIds(this.sourceId,id)){if(!items.some(i=>i.externalId===partId)){const prior=(await this.ctx.sources.getItem(this.sourceId,partId))!;const {captureId,sourceId,receivedAt,current,...item}=prior;await this.ctx.sources.upsert(this.sourceId,{...item,text:'',deleted:true,revision:hash(`deleted:${prior.revision}`)});}}
      await this.ctx.syncState.touchMember(this.sourceId,id,epoch);
      this.check();
      return {imported:result.receipts.filter(r=>!r.duplicate).length,duplicates:result.receipts.filter(r=>r.duplicate).length};
    });
  }
  sync(){if(this.running)return this.running;this.running=this.serialize(()=>this.performSync()).finally(()=>{this.running=undefined;});return this.running;}
  private async performSync(){
    if(!this.saved.account)throw new ConnectorError('gmail_not_connected',401);
    const source=await this.ctx.sources.getSource(this.sourceId);
    if(!source.enabled)return {imported:0,duplicates:0,hasMore:false};
    this.state='syncing';this.code=undefined;let imported=0,duplicates=0;
    const report=(status:NonNullable<SourceConnection['status']>)=>this.ctx.sources.reportStatus(
      source.id,status,source.syncScopeVersion??0,()=>this.check(),source.syncAccessVersion??0);
    const validatePage=async()=>{
      const live=await this.ctx.sources.getSource(source.id);
      this.check();
      if(!matchesSyncScope(live,source.syncScopeVersion??0,source.syncAccessVersion??0)||live.retention!==source.retention)
        throw new ConnectorError('gmail_source_changed',409);
    };
    const next=structuredClone(this.saved);
    const checkpoint=()=>this.ctx.sources.withSyncScope(source,async()=>{
      this.check();
      next.tokens=this.saved.tokens;
      await this.file.write(next);
      this.saved=structuredClone(next);
    });
    await report({state:'syncing'});
    try{
      if(!next.historyId&&!next.full){const profile=await this.api<{historyId:string}>('profile',{},validatePage);if(!/^\d+$/.test(profile.historyId))throw new ConnectorError('gmail_checkpoint_missing',502);next.full={epoch:randomUUID(),anchor:profile.historyId};await checkpoint();}
      if(next.full){
        const full=next.full,result=await this.api<{messages?:{id:string}[];nextPageToken?:string}>('messages',{maxResults:'100',includeSpamTrash:'true',...(full.pageToken?{pageToken:full.pageToken}:{})},validatePage);
        if(!Array.isArray(result.messages??[])||(result.messages?.length??0)>100)throw new ConnectorError('gmail_page_invalid',502);
        await validatePage();
        for(const {id}of result.messages??[]){const counts=await this.collect(id,full.epoch,source,validatePage);imported+=counts.imported;duplicates+=counts.duplicates;}
        if(result.nextPageToken)full.pageToken=result.nextPageToken;
        else{
          const stale=await this.ctx.syncState.staleMembers(this.sourceId,full.epoch);
          for(const messageId of stale)await this.removeMessage(messageId,source);
          next.historyId=full.anchor;delete next.full;
        }
      }else{
        let result:{history?:History[];nextPageToken?:string;historyId?:string};
        try{result=await this.api('history',{startHistoryId:next.historyId!,maxResults:'100',...(next.deltaPage?{pageToken:next.deltaPage}:{})},validatePage);}
        catch(error){if(error instanceof ConnectorError&&error.statusCode===404){delete next.historyId;delete next.deltaPage;await checkpoint();this.state='idle';await report({state:'idle',code:'gmail_history_expired'});return {imported,duplicates,hasMore:true};}throw error;}
        const ids=new Set<string>();for(const h of result.history??[])for(const id of [...(h.messages??[]).map(m=>m.id),...[...(h.messagesAdded??[]),...(h.messagesDeleted??[]),...(h.labelsAdded??[]),...(h.labelsRemoved??[])].map(m=>m.message.id)])ids.add(id);
        if(ids.size>1000)throw new ConnectorError('gmail_history_limit',413);
        await validatePage();
        for(const id of ids){const counts=await this.collect(id,'incremental',source,validatePage);imported+=counts.imported;duplicates+=counts.duplicates;}
        if(result.nextPageToken)next.deltaPage=result.nextPageToken;
        else{if(!result.historyId||!/^\d+$/.test(result.historyId))throw new ConnectorError('gmail_checkpoint_missing',502);next.historyId=result.historyId;delete next.deltaPage;}
      }
      this.check();await checkpoint();this.state='idle';this.lastSyncAt=new Date(this.clock()).toISOString();await report({state:'idle',lastSyncAt:this.lastSyncAt});
      return {imported,duplicates,hasMore:Boolean(next.full||next.deltaPage)};
    }catch(error){
      const code=error instanceof ConnectorError?error.code:'gmail_sync_failed';
      const state=error instanceof ConnectorError&&[401,403].includes(error.statusCode)?'permission_required':'error';
      this.state='idle';
      await report({state,code});
      this.code=code;this.state=state;
      throw error instanceof ConnectorError?error:new ConnectorError(code,502);
    }
  }
  async disconnect(){this.abort.abort();return this.serializeDisconnect();}
  private async serializeDisconnect(){await this.sequence.catch(()=>{});this.checkClosed();if(this.saved.account)await this.ctx.sources.update(this.sourceId,{enabled:false});this.pending.clear();await this.file.clear();this.saved={version:1,tokens:{}};this.abort=new AbortController();this.state='idle';this.code=undefined;return this.status();}
  private checkClosed(){if(this.closed)throw new ConnectorError('connector_closed',503);}
  async close(){this.closed=true;this.abort.abort();this.timer?.();this.timer=undefined;this.pending.clear();await this.sequence;await this.file.flush();}
}
