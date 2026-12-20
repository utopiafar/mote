import type {DatabaseSync} from 'node:sqlite';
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
 * `authorityEpoch` wiring, and implicit dynamic SQLite projection triggers. */
export class InvalidationCoordinator {
  private readonly listeners=new Map<InvalidationEventName,Set<Listener<InvalidationEventName>>>();
  private readonly wildcard=new Set<AnyListener>();
  private authority=0;

  constructor(private db?:DatabaseSync){}

  attachDatabase(db:DatabaseSync):void{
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

  bumpProjection(...scopes:readonly ProjectionScope[]):void{
    if(this.db&&scopes.length)bumpProjectionRevision(this.db,...scopes);
  }

  bumpAuthority(domain:string,...scopes:readonly ProjectionScope[]):number{
    this.authority++;
    if(this.db&&scopes.length)bumpProjectionRevision(this.db,...scopes);
    this.emit('authorityChanged',{domain,version:this.authority});
    return this.authority;
  }

  onContentChanged(event:ContentChangedEvent):void{
    this.bumpProjection(ASSISTANT_REVISION);
    this.emit('contentChanged',event);
  }

  onItemUpdated(event:ItemUpdatedEvent):void{
    this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION);
    this.emit('itemUpdated',event);
  }

  onItemAnnotated(event:ItemAnnotatedEvent):void{
    this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION);
    this.emit('itemAnnotated',event);
  }

  onSourceAnnotated(event:SourceAnnotatedEvent):void{
    this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION);
    this.emit('sourceAnnotated',event);
  }

  onIdentityUpdated(event:IdentityUpdatedEvent):void{
    this.authority++;
    this.bumpProjection(IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    this.emit('identityUpdated',event);
  }

  onQuestionResolved(event:QuestionResolvedEvent):void{
    this.bumpProjection(IDEAS_BASE_REVISION,ASSISTANT_REVISION);
    this.emit('questionResolved',event);
  }

  onItemsDeleted(event:ItemsDeletedEvent):void{
    this.authority++;
    this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION,ASSISTANT_REVISION);
    this.emit('itemsDeleted',event);
  }

  onItemsForgotten(event:ItemsForgottenEvent):void{
    this.authority++;
    this.bumpProjection(IDEAS_BASE_REVISION,LIBRARY_REVISION,ASSISTANT_REVISION);
    this.emit('itemsForgotten',event);
  }

  onStartedTaskChanged():void{
    this.bumpProjection(IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
  }

  private emit<K extends InvalidationEventName>(kind:K,payload:InvalidationEventMap[K]):void{
    const set=this.listeners.get(kind);
    if(set){
      for(const listener of [...set])listener(payload);
    }
    if(this.wildcard.size){
      const envelope={kind,payload} as AnyInvalidationEvent;
      for(const listener of [...this.wildcard])listener(envelope);
    }
  }
}
