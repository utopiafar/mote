import type {PgDatabase} from './pg-database.js';
import type {OwnerIdentityProfile,OwnerQuestion,OwnerQuestionResolution} from '@mote/shared';
import {
  ASSISTANT_REVISION,
  IDEAS_BASE_REVISION,
  IDEAS_STARTED_REVISION,
  LIBRARY_REVISION,
  bumpProjectionRevision,
  type ProjectionScope,
} from './projection-revisions.js';

export interface ContentChangedEvent {
  readonly occurredAt?:readonly string[];
  readonly materialIds?:readonly string[];
}

export interface ItemUpdatedEvent {
  readonly materialId?:string;
  readonly captureId?:string;
  readonly sourceId?:string;
  readonly revision?:string;
  readonly cause?:'attribution'|'derived'|'content';
}

export interface ItemAnnotatedEvent {
  readonly targetType?:'item'|'capture';
  readonly targetId:string;
  readonly materialId?:string;
  readonly changed?:boolean;
}

export interface SourceAnnotatedEvent {
  readonly sourceId:string;
  readonly materialIds?:readonly string[];
  readonly reprocessExisting?:boolean;
}

export interface IdentityUpdatedEvent {
  readonly profile:OwnerIdentityProfile;
}

export interface QuestionResolvedEvent {
  readonly question:OwnerQuestion;
  readonly resolution:OwnerQuestionResolution;
  readonly continuationId?:string;
  readonly providerContext?:unknown;
}

export interface ItemsDeletedEvent {
  readonly captureIds?:readonly string[];
  readonly materialIds?:readonly string[];
  readonly memoryIds?:readonly string[];
  readonly sourceId?:string;
}

export interface ItemsForgottenEvent {
  readonly captureIds?:readonly string[];
  readonly materialIds?:readonly string[];
  readonly sourceId?:string;
}

export interface AuthorityChangedEvent {
  readonly domain:string;
  readonly version:number;
}

export type InvalidationEventMap={
  contentChanged:ContentChangedEvent;
  itemUpdated:ItemUpdatedEvent;
  itemAnnotated:ItemAnnotatedEvent;
  sourceAnnotated:SourceAnnotatedEvent;
  identityUpdated:IdentityUpdatedEvent;
  questionResolved:QuestionResolvedEvent;
  itemsDeleted:ItemsDeletedEvent;
  itemsForgotten:ItemsForgottenEvent;
  authorityChanged:AuthorityChangedEvent;
};

export type InvalidationEventName=keyof InvalidationEventMap;
export type AnyInvalidationEvent={[K in InvalidationEventName]:{readonly kind:K;readonly payload:InvalidationEventMap[K]}}[InvalidationEventName];

type Listener<K extends InvalidationEventName>=(payload:InvalidationEventMap[K])=>void;
type AnyListener=(event:AnyInvalidationEvent)=>void;

/** Single explicit application-layer invalidation and projection-version bus.
 * Replaces single-slot `materials.onContextChanged` callback chaining, scattered
 * `authorityEpoch` wiring, and implicit projection triggers. */
export class InvalidationCoordinator {
  private readonly listeners=new Map<InvalidationEventName,Set<Listener<InvalidationEventName>>>();
  private readonly wildcard=new Set<AnyListener>();
  private authority=0;

  constructor(private db?:PgDatabase){}

  attachDatabase(db:PgDatabase):void{
    this.db=db;
  }

  /** Monotonic in-process authority version covering config, strategy, provider,
   * source, identity, and deletion/forget invalidations. */
  authorityVersion():number{
    return this.authority;
  }

  subscribe<K extends InvalidationEventName>(event:K,listener:Listener<K>):()=>void{
    let set=this.listeners.get(event);
    if(!set){
      set=new Set();
      this.listeners.set(event,set);
    }
    const typed=listener as Listener<InvalidationEventName>;
    set.add(typed);
    return ()=>{
      const current=this.listeners.get(event);
      if(!current)return;
      current.delete(typed);
      if(!current.size)this.listeners.delete(event);
    };
  }

  subscribeAll(listener:AnyListener):()=>void{
    this.wildcard.add(listener);
    return ()=>{this.wildcard.delete(listener);};
  }

  async bumpProjection(...scopes:readonly ProjectionScope[]){
    if(this.db&&scopes.length)await bumpProjectionRevision(this.db,...scopes);
  }

  async bumpAuthority(domain:string,...scopes:readonly ProjectionScope[]){
    if(this.db&&scopes.length)await bumpProjectionRevision(this.db,...scopes);
    await this.committed(()=>this.emit('authorityChanged',{domain,version:++this.authority}));
    return this.authority;
  }

  private async committed(action:()=>Promise<void>){
    if(this.db?.inTransaction)this.db.afterCommit(action);
    else await action();
  }

  async onContentChanged(event:ContentChangedEvent){
    await this.bumpProjection(ASSISTANT_REVISION);
    await this.committed(()=>{return this.emit('contentChanged',event);});
  }

  async onItemUpdated(event:ItemUpdatedEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION);
    await this.committed(()=>{return this.emit('itemUpdated',event);});
  }

  async onItemAnnotated(event:ItemAnnotatedEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION);
    await this.committed(()=>{return this.emit('itemAnnotated',event);});
  }

  async onSourceAnnotated(event:SourceAnnotatedEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION);
    await this.committed(()=>{return this.emit('sourceAnnotated',event);});
  }

  async onIdentityUpdated(event:IdentityUpdatedEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    await this.committed(()=>{this.authority++;return this.emit('identityUpdated',event);});
  }

  async onQuestionResolved(event:QuestionResolvedEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    await this.committed(()=>{return this.emit('questionResolved',event);});
  }

  async onItemsDeleted(event:ItemsDeletedEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION,ASSISTANT_REVISION);
    await this.committed(()=>{this.authority++;return this.emit('itemsDeleted',event);});
  }

  async onItemsForgotten(event:ItemsForgottenEvent){
    await this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION,ASSISTANT_REVISION);
    await this.committed(()=>{this.authority++;return this.emit('itemsForgotten',event);});
  }

  async onStartedTaskChanged(){
    await this.bumpProjection(IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
  }

  private async emit<K extends InvalidationEventName>(kind:K,payload:InvalidationEventMap[K]){
    const set=this.listeners.get(kind);
    if(set){
      for(const listener of [...set])await listener(payload);
    }
    if(this.wildcard.size){
      const envelope={kind,payload} as AnyInvalidationEvent;
      for(const listener of [...this.wildcard])await listener(envelope);
    }
  }
}
