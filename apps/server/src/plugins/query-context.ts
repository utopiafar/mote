import {ContextQuery} from '../context-query.js';
import {formatEvidenceRef} from '@mote/shared';
import type {EvidenceReader} from '../evidence-reader.js';
import type {SourceStore} from '../sources.js';
import type {ContextInventoryRead} from './central-contracts.js';

type ContextQueryReader=Pick<EvidenceReader,'records'|'search'|'evidence'|'archivedEvidence'|'artifact'|'memories'|'memoryAsync'|
  'contextMemoryPage'|'contextMemoryRevision'|'contextMemoriesCurrent'>;

/** Composition binds read-only inventory and reader ports without giving
 * ContextQuery a database, Memory writer or provider binding. */
export function createContextQuery(store:ContextInventoryRead['archive'],sources:Pick<SourceStore,'listSources'>,reader:ContextQueryReader){
  return new ContextQuery({
    records:reader.records.bind(reader),search:reader.search.bind(reader),
    evidence:async (refs,scope)=>{
      const archived=await reader.archivedEvidence(refs,scope);
      // A navigation link isn't a history grant for superseded Browser turns.
      // Explicit source history stays independent of the Context reader.
      const restricted=new Set(archived.filter(record=>record.source==='file'||record.browserOrigin||record.provenance?.providerMeta?.browser).map(record=>record.id));
      const current=new Set(restricted.size?(await reader.evidence([...restricted].map(id=>formatEvidenceRef('capture',id)),scope)).map(record=>record.id):[]);
      return archived.filter(record=>!restricted.has(record.id)||current.has(record.id));
    },artifact:reader.artifact.bind(reader),
  },{
    memoryAsync:reader.memoryAsync.bind(reader),page:reader.contextMemoryPage.bind(reader),
    cursorFor:reader.memories.cursorFor.bind(reader.memories),revision:reader.contextMemoryRevision.bind(reader),
    stillCurrent:reader.contextMemoriesCurrent.bind(reader),
  },{
    archive:{stats:store.stats.bind(store),latestCaptureAt:store.latestCaptureAt.bind(store)},sources:{listSources:sources.listSources.bind(sources)},
    latestMemoryCreatedAt:async ()=>{
      const latest=(await reader.memories.page({level:'overview',limit:1,includeStale:true})).items[0] as {createdAt?:string}|undefined;
      return latest?.createdAt??null;
    },
  });
}
