import type {InternalJob} from './imports.js';

/** An offline snapshot retains original identities and receipts. Analysis
 * workspaces and approval of their generated previews cannot travel. */
export function discardImportPreview(job:InternalJob){
  delete job.resourceWait;job.status=job.status==='cancelled'?'cancelled':job.blockedArchive?'failed':'queued';job.processingStatus=job.blockedArchive?'blocked':'archived';job.failurePhase='prepare';job.preview=undefined;job.dispositions=undefined;job.reviewDecision=undefined;job.reviewGate=undefined;job.manifestHash=undefined;
  job.progress={total:0,processed:0,imported:0,duplicates:0};
  job.recordsProcessed=0;if(job.media)job.media=job.media.map(({captureId,processing,searchable,memory,...item})=>item);
}
