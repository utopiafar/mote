import {dirname} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {threadId} from 'node:worker_threads';
import {AssistantCards} from './assistant-cards.js';
import {countIdeaCards,visibleQuestionIndexes} from './assistant-ideas.js';
import {readFollowupStatus} from './assistant-followup-status.js';
import type {BackgroundWorkerRequest,BackgroundWorkerResponseMap} from './background-worker-protocol.js';
import {createEvidenceReaderForAssembly,type ReadExposureSnapshot} from './evidence-reader.js';
import {EvidenceStore} from './evidence-store.js';
import {FileStore} from './files.js';
import {computeJsonEtag} from './http-etag.js';
import {requestLocale} from './i18n.js';
import {MaterialStore} from './materials.js';
import {readNavAggregates} from './nav-state.js';
import {isQueryOnly} from './schema-installation.js';
import {StorageLedger} from './storage-ledger.js';
import {SourceStore} from './sources.js';

/** Borrow the storage owner's read methods without opening a second vault
 * (constructor runs migrations, recovery and GC). No writer, plugin, host
 * callback or live SQLite handle is transferred between threads. */
function readStore(db:DatabaseSync,dbPath:string):EvidenceStore{
  if(!threadId||!isQueryOnly(db))throw new Error('Expected a read-only worker connection');
  return Object.create(EvidenceStore.prototype,{db:{value:db},directory:{value:dirname(dbPath)}});
}

function readEvidence(db:DatabaseSync,dbPath:string,exposure:ReadExposureSnapshot){
  const store=readStore(db,dbPath);
  const sources=new SourceStore(store),materials=new MaterialStore(store),files=new FileStore(store,sources);
  const reader=createEvidenceReaderForAssembly({store,sources,materials,files});
  reader.bindReadExposure(exposure);
  return {store,reader};
}
function readCards(db:DatabaseSync,dbPath:string,exposure:ReadExposureSnapshot){
  const {store,reader}=readEvidence(db,dbPath,exposure);
  return new AssistantCards(store,reader);
}

type Request=Extract<BackgroundWorkerRequest,{type:'index.pending'|'index.counts'|'storage.meters'|'storage.breakdown'|'storage.summary'|'assistant.feed'|'assistant.followupStatus'|'nav.questions'|'nav.read'}>;
export function workerRead(db:DatabaseSync,request:Request):BackgroundWorkerResponseMap[Request['type']]{
  switch(request.type){
    case 'index.pending':{
      const store=readStore(db,request.dbPath);
      const files=request.model===undefined?[]:new FileStore(store,new SourceStore(store)).pendingIndex(request.model).map(item=>item.id);
      return {threadId,files,captures:store.pending(8).map(item=>item.id)};
    }
    case 'index.counts':return {threadId,counts:readStore(db,request.dbPath).indexCounts()};
    case 'storage.meters':
    case 'storage.breakdown':
    case 'storage.summary':{
      const ledger=new StorageLedger(db,['assets']);
      ledger.registerAll(request.meters);
      if(request.type==='storage.meters')return {threadId,totals:ledger.totals()};
      if(request.type==='storage.breakdown')return {threadId,breakdown:ledger.breakdown()};
      const store=readStore(db,request.dbPath);
      Object.defineProperty(store,'ledger',{value:ledger});
      return {threadId,storage:store.stats({maxAgeMs:60000})};
    }
    case 'assistant.followupStatus':
      return {threadId,status:readFollowupStatus(db,request.policy)};
    case 'assistant.feed':
      return requestLocale.run(request.locale,()=>{
        const cards=readCards(db,request.dbPath,request.exposure);
        const feed=cards.feed(request.query),status=request.status;
        return {threadId,snapshot:computeJsonEtag(status&&(status.pendingCount||status.blockedCount)?{...feed,followupStatus:status}:feed)};
      });
    case 'nav.questions':{
      const {store,reader}=readEvidence(db,request.dbPath,request.exposure);
      return {threadId,visible:reader.withReadMetadata(()=>visibleQuestionIndexes(store,reader,request.filter))};
    }
    case 'nav.read':
      return {threadId,...readNavAggregates(db),
        ideas:request.exposure?countIdeaCards(readCards(db,request.dbPath,request.exposure),request.now):undefined};
  }
}
