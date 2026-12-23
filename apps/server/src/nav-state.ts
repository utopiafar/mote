import {createHash} from 'node:crypto';
import type {Context} from '@deepseek-ai/cordis';
import type {FastifyInstance} from 'fastify';
import type {DatabaseSync,StatementSync} from 'node:sqlite';
import type {NavRevisionKey,NavState} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import {readLanes} from './read-lanes.js';
import {StoreError} from './evidence-store.js';
import type {ReadExposureSnapshot} from './evidence-reader.js';
import {NAV_REVISION,projectionFence,readProjectionRevision,projectionRevisionSource} from './projection-revisions.js';
import {registerEventsSseRoute} from './events-sse.js';

type NavBadgeRead=()=>number|boolean;
type RevisionReader=()=>string;

/** Live badge readers owned by the features that can answer them. A stopped
 * feature removes its reader; a stale reader must never answer a newer app. */
const navBadges=new Map<string,NavBadgeRead>();

export function registerNavBadge(id:string,read:NavBadgeRead):()=>void{
  if(!id||typeof read!=='function')throw new TypeError('Invalid navigation badge');
  navBadges.set(id,read);
  let active=true;
  return ()=>{if(!active)return;active=false;if(navBadges.get(id)===read)navBadges.delete(id);};
}

const scalar=(statement:StatementSync):RevisionReader=>()=>String(Number((statement.get() as {value:number|bigint}).value));
const composite=(statement:StatementSync):RevisionReader=>()=>{
  const row=statement.get() as {count:number|bigint;total:number|bigint|null};
  return `${Number(row.count)}:${Number(row.total??0)}`;
};
const sourced=(statement:StatementSync):RevisionReader=>()=>{
  const row=statement.get() as {count:number|bigint;latest:string|null};
  return `${Number(row.count)}:${row.latest??''}`;
};

export interface NavStateDependencies {
  readonly store:Pick<Store,'db'>;
  readonly onError?:(error:unknown)=>void;
}

type IdeasBadge={
  authority:()=>unknown;
  exposure:()=>ReadExposureSnapshot;
  cards:(now:number)=>{count:number;nextSnoozeAt:number};
  cached:(now:number)=>{count:number;nextSnoozeAt:number}|undefined;
  questions:()=>Promise<number>;
};
const ideasBadges=new WeakMap<DatabaseSync,IdeasBadge>();
export function registerNavIdeas(db:DatabaseSync,badge:IdeasBadge){
  ideasBadges.set(db,badge);
  return ()=>{if(ideasBadges.get(db)===badge)ideasBadges.delete(db);};
}

export function readNavAggregates(db:DatabaseSync){
    const statements:readonly (readonly [NavRevisionKey,RevisionReader])[]=[
      ['library',scalar(db.prepare('SELECT COALESCE(MAX(seq),0) AS value FROM changes'))],
      ['cards',composite(db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(revision),0) AS total FROM assistant_cards'))],
      ['commitments',composite(db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(revision),0) AS total FROM assistant_commitments'))],
      ['matters',composite(db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(revision),0) AS total FROM assistant_matters'))],
      ['memory',composite(db.prepare("SELECT COUNT(*) AS count,COALESCE(SUM(json_extract(json,'$.version')),0) AS total FROM memories"))],
      ['sources',sourced(db.prepare("SELECT COUNT(*) AS count,MAX(json_extract(config_json,'$.updatedAt')) AS latest FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL"))],
      ['plugins',scalar(db.prepare("SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM runtime_state WHERE key='plugin-center-revision'),0)+COALESCE((SELECT value FROM projection_revisions WHERE name='plugin-builds'),0) AS value"))],
    ];
    const connections=db.prepare("SELECT EXISTS(SELECT 1 FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL AND COALESCE(json_extract(config_json,'$.enabled'),1)=1 AND json_extract(config_json,'$.status.state') IN ('permission_required','error')) AS value");
    const revisions={} as Record<NavRevisionKey,string>;
    for(const [key,read] of statements)revisions[key]=read();
    return {revisions,connections:Boolean(Number(connections.get()!.value))};
}

type Snapshot={body:string;etag:string};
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
    const db=this.dependencies.store.db,pool=readLanes(db);
    for(let attempt=0;attempt<4;attempt++){
      const ideas=ideasBadges.get(db);
      const badges=Object.create(null) as NavState['badges'];
      // Third-party badges are live callbacks with no revision contract.
      for(const [id,read] of [...navBadges].sort(([a],[b])=>a.localeCompare(b))){
        if(id==='connections')continue;
        try{this.assign(badges,id,read());}catch(error){this.report(error);}
      }
      const key=()=>JSON.stringify([readProjectionRevision(db,NAV_REVISION),projectionFence(db),ideas?.authority(),badges]);
      const before=key(),now=Date.now();
      if(this.cached?.key===before&&now<this.cached.expires)return this.cached.snapshot;
      const cachedCount=ideas?.cached(now);
      const value=pool?await pool.interactive.run({type:'nav.read',dbPath:pool.dbPath,now,exposure:cachedCount?undefined:ideas?.exposure()}):
        {...readNavAggregates(db),ideas:cachedCount?undefined:ideas?.cards(now)};
      const expires=cachedCount?.nextSnoozeAt??value.ideas?.nextSnoozeAt??Infinity;
      if(before!==key()||Date.now()>=expires||ideasBadges.get(db)!==ideas)continue;
      let count=cachedCount?.count;
      if(ideas&&value.ideas){
        count=await ideas.questions()+value.ideas.count;
        if(before!==key()||Date.now()>=expires||ideasBadges.get(db)!==ideas)continue;
      }
      badges.connections=value.connections;
      if(count!==undefined)badges.ideas=count;
      const body=JSON.stringify({revisions:value.revisions,badges,...(Number.isFinite(expires)?{nextRefreshAt:expires}:{})});
      const snapshot={body,etag:`"${createHash('sha256').update(body).digest('base64url')}"`};
      this.cached={key:before,expires,snapshot};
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
