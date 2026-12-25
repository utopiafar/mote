import {createHash} from 'node:crypto';
import type {Context} from '@deepseek-ai/cordis';
import type {FastifyInstance} from 'fastify';
import type {PgDatabase} from './pg-database.js';
import type {NavRevisionKey,NavState} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import {StoreError} from './evidence-store.js';
import {ALL_SCOPES,OPERATIONS_REVISION,QUERY_REVISION,projectionFence,projectionRevisionSource} from './projection-revisions.js';
import {registerEventsSseRoute} from './events-sse.js';

type NavBadgeRead=()=>number|boolean|Promise<number|boolean>;

/** Live badge readers owned by the features that can answer them. A stopped
 * feature removes its reader; a stale reader must never answer a newer app. */
const navBadges=new Map<string,NavBadgeRead>();

export function registerNavBadge(id:string,read:NavBadgeRead):()=>void{
  if(!id||typeof read!=='function')throw new TypeError('Invalid navigation badge');
  navBadges.set(id,read);
  let active=true;
  return ()=>{if(!active)return;active=false;if(navBadges.get(id)===read)navBadges.delete(id);};
}

export interface NavStateDependencies {
  readonly store:Pick<Store,'db'>;
  readonly onError?:(error:unknown)=>void;
}

type IdeasBadge={
  authority:()=>unknown;
  cards:(now:number)=>Promise<{count:number;nextSnoozeAt:number}>;
  cached:(now:number)=>Promise<{count:number;nextSnoozeAt:number}|undefined>;
  questions:()=>Promise<number>;
};
const ideasBadges=new WeakMap<PgDatabase,IdeasBadge>();
export function registerNavIdeas(db:PgDatabase,badge:IdeasBadge){
  ideasBadges.set(db,badge);
  return ()=>{if(ideasBadges.get(db)===badge)ideasBadges.delete(db);};
}

export async function readNavAggregates(db:PgDatabase){
  const row=await db.get<Record<NavRevisionKey,string>&{connections:boolean}>(`
    -- A folder grant can change visible originals and materials without a capture change.
    SELECT ((SELECT coalesce(max(seq),0) FROM changes)
        +coalesce((SELECT value FROM projection_revisions WHERE name='library'),0))::text AS library,
      (SELECT count(*)||':'||coalesce(sum(revision),0) FROM assistant_cards) AS cards,
      (SELECT count(*)||':'||coalesce(sum(revision),0) FROM assistant_commitments) AS commitments,
      (SELECT count(*)||':'||coalesce(sum(revision),0) FROM assistant_matters) AS matters,
      (SELECT count(*)||':'||coalesce(sum(nav_version),0) FROM memories) AS memory,
      (SELECT count(*)||':'||coalesce(max(config_json->>'updatedAt'),'') FROM sources WHERE config_json->>'id' IS NOT NULL) AS sources,
      (coalesce((SELECT value::bigint FROM runtime_state WHERE key='plugin-center-revision'),0)
        +coalesce((SELECT value FROM projection_revisions WHERE name='plugin-builds'),0))::text AS plugins,
      EXISTS(SELECT 1 FROM sources WHERE config_json->>'id' IS NOT NULL AND enabled
        AND config_json#>>'{status,state}' IN ('permission_required','error')) AS connections`);
  if(!row)throw new StoreError('Navigation revisions unavailable',503);
  const {connections,...revisions}=row;
  return {revisions,connections};
}

type Snapshot={body:string;etag:string};
// Progress notifications can continue throughout a read. They update neither
// the navigation aggregates nor Ideas. Live plugin badges supply their own value.
const navScopes=ALL_SCOPES.filter(scope=>scope!==OPERATIONS_REVISION&&scope!==QUERY_REVISION);
export class NavStateReader {
  readonly projections;
  private cached?:{key:string;expires:number;snapshot:Snapshot};
  constructor(private readonly dependencies:NavStateDependencies){
    this.projections=projectionRevisionSource(dependencies.store.db);
  }
  private report(error:unknown){try{this.dependencies.onError?.(error);}catch{/* A diagnostic observer cannot suppress the remaining badges. */}}
  private assign(badges:NavState['badges'],id:string,value:number|boolean){
    if(id==='ideas'&&typeof value!=='number')throw new TypeError('Ideas badge must be a count');
    if(id==='connections'&&typeof value!=='boolean')throw new TypeError('Connections badge must be a flag');
    if(typeof value==='boolean'||typeof value==='number'&&Number.isSafeInteger(value)&&value>=0){badges[id]=value;return;}
    throw new TypeError(`Invalid navigation badge value: ${id}`);
  }
  async read():Promise<Snapshot>{
    const db=this.dependencies.store.db;
    for(let attempt=0;attempt<4;attempt++){
      const ideas=ideasBadges.get(db);
      const badges=Object.create(null) as NavState['badges'];
      // Third-party badges are live callbacks with no revision contract.
      for(const [id,read] of [...navBadges].sort(([a],[b])=>a.localeCompare(b))){
        if(id==='connections')continue;
        try{this.assign(badges,id,await read());}catch(error){this.report(error);}
      }
      const key=async()=>{
        const revisions=await projectionFence(db,navScopes);
        if(revisions.some(value=>value===undefined))throw new StoreError('Navigation revisions unavailable',503);
        return JSON.stringify([revisions,await ideas?.authority(),badges]);
      };
      const before=await key(),now=Date.now();
      if(!db.inTransaction&&this.cached?.key===before&&now<this.cached.expires&&before===await key()&&ideasBadges.get(db)===ideas)return this.cached.snapshot;
      const cachedCount=await ideas?.cached(now);
      const value={...await readNavAggregates(db),ideas:cachedCount?undefined:await ideas?.cards(now)};
      const expires=cachedCount?.nextSnoozeAt??value.ideas?.nextSnoozeAt??Infinity;
      if(before!==await key()||Date.now()>=expires||ideasBadges.get(db)!==ideas)continue;
      let count=cachedCount?.count;
      if(ideas&&value.ideas){
        count=await ideas.questions()+value.ideas.count;
        if(before!==await key()||Date.now()>=expires||ideasBadges.get(db)!==ideas)continue;
      }
      badges.connections=value.connections;
      if(count!==undefined)badges.ideas=count;
      const body=JSON.stringify({revisions:value.revisions,badges,...(Number.isFinite(expires)?{nextRefreshAt:expires}:{})});
      const snapshot={body,etag:`"${createHash('sha256').update(body).digest('base64url')}"`};
      if(!db.inTransaction)this.cached={key:before,expires,snapshot};
      return snapshot;
    }
    throw new StoreError('Navigation changed during read',503);
  }
}

export function createNavState(dependencies:NavStateDependencies){return new NavStateReader(dependencies);}

/** `features/index.ts` receives only the Cordis root, not host locals. Resolve
 * the selected storage foundation's published port instead of constructing a
 * second store; the contribution id is fixed for this build. */
function storagePortName(root:Context){
  for(const name of Object.keys(root.reflect.props)){
    if(!name.startsWith('motePluginPort:'))continue;
    try{
      const [provider]=JSON.parse(name.slice('motePluginPort:'.length)) as [{contributionId?:string;scope?:{packageId?:string}}|undefined];
      if(provider?.contributionId==='mote.platform.storage'&&provider.scope?.packageId==='mote.vault-platform')return name;
    }catch{
      // A declared non-port property may share the prefix; it is not a storage port.
    }
  }
}

export function navStateFromContext(root:Context,onError?:(error:unknown)=>void){
  const name=storagePortName(root);
  if(!name)return;
  const storage=root.get(name) as {store?:Pick<Store,'db'>}|undefined;
  if(!storage?.store?.db)return;
  return createNavState({store:storage.store,...(onError?{onError}:{})});
}

function ifNoneMatch(header:string|string[]|undefined,etag:string){
  const values=Array.isArray(header)?header:header===undefined?[]:[header];
  for(const value of values)for(const candidate of value.split(',')){
    const tag=candidate.trim();
    if(tag==='*'||tag===etag||tag===`W/${etag}`)return true;
  }
  return false;
}

/** Owner-only by construction: the Central owner hook authenticates every
 * `/api` route and rejects scoped Agent credentials before this handler. */
export function registerNavStateRoutes(app:FastifyInstance,navState:{read:()=>Snapshot|Promise<Snapshot>}&Partial<Pick<NavStateReader,'projections'>>){
  app.get('/api/nav-state',async(request,reply)=>{
    const value=await navState.read();
    reply.header('Cache-Control','no-store').header('ETag',value.etag);
    if(ifNoneMatch(request.headers['if-none-match'],value.etag))return reply.code(304).send();
    return reply.type('application/json; charset=utf-8').send(value.body);
  });
  return registerEventsSseRoute(app,{projections:navState.projections});
}
