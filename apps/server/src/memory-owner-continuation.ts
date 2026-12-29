import type {EvidenceRange} from './memory.js';
import type {MemoryStrategyRef,MemoryRecipeBinding} from './memory-strategy-contract.js';
import type {MemoryWorkMember,MemoryOwnerQuestion} from './memory-work-contract.js';
import {StoreError} from './store-error.js';

export type MemoryOwnerContinuationView={id:string;batches:{id:string;evidenceRanges:EvidenceRange[]}[]};
export type MemoryOwnerWorkView=MemoryOwnerContinuationView&{status:string};
export type MemoryOwnerWorkScope={job:{id:string;modelProfileId?:string;modelOverride?:string;recipes?:MemoryStrategyRef[];contextTime:string;timeZone?:string;batchCharacters?:number};member:MemoryWorkMember;strategy?:MemoryRecipeBinding};
export type MemoryOwnerContinuationRequest={evidenceIds:string[];evidenceRanges:EvidenceRange[];recipes?:MemoryStrategyRef[];contextTime:string;timeZone?:string;modelProfileId?:string;modelOverride?:string;originKey:string;batchCharacters?:number};
export type AttributionProposal={jobId:string;questionId:string;expectedRevision:number};
export type MemoryOwnerQuestionHandler={
  proposal?:(scope:AttributionProposal)=>Promise<Pick<MemoryOwnerQuestion,'prompt'|'choices'|'reason'|'purpose'>&{
    materialRef?:string;evidence?:import('@mote/shared').OwnerQuestion['evidence'];
    origin?:{batchId:string;anchorKey:string;question?:MemoryOwnerQuestion;reason?:string};
  }>;
  retireProposal?:(scope:AttributionProposal)=>Promise<void>;
  create:(input:{job:{id:string};batchId:string;member:MemoryWorkMember;question:MemoryOwnerQuestion})=>string|Promise<string>;pending:(jobId:string)=>boolean|Promise<boolean>};

export type MemoryOwnerScopeValidationRequest={jobId:string;batchId:string;key:string;fingerprint:string;materialRef?:string;openQuestionId?:string};
export class MemoryOwnerQuestionPaused extends StoreError {
  constructor(){super('Memory owner question work is paused',409);}
}

/** The question provider can inspect and replace its own reviewed gap. It has
 * no automatic admission, retry, executor or provider-publication capability. */
export interface MemoryOwnerContinuationPort {
  read(jobId:string):Promise<MemoryOwnerWorkView>;
  scope(jobId:string,batchId:string,key:string,replay?:AttributionProposal):Promise<MemoryOwnerWorkScope>;
  validateScopes?:(requests:readonly MemoryOwnerScopeValidationRequest[])=>Promise<readonly boolean[]>;
  assertCurrent(jobId:string,ref:string,ids:readonly string[]):Promise<void>;
  create(input:MemoryOwnerContinuationRequest):Promise<MemoryOwnerContinuationView>;
  link(jobId:string,batchId:string,continuation:MemoryOwnerContinuationView,memberKey:string):Promise<void>;
  closeGap(jobId:string,batchId:string,key:string,reason?:string):Promise<void>;
  wakeResolved(jobId:string,continuationJobId?:string):Promise<void>;
  dependencies(ids:readonly string[]):Promise<string[]>;
  setQuestions(handler?:MemoryOwnerQuestionHandler):void;
}
