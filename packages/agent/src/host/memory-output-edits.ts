import {isDeepStrictEqual} from 'node:util';
import {memoryProofReader} from './memory-proof.js';
import type {HostEvidenceSnapshot} from './run-contracts.js';
import {anchorQuoteOffset, evidenceSpanIds, expandEvidenceAnchors, rejectedAnchorDraft, type EvidenceAnchor} from '../evidence-anchors.js';
import {readAnswerEnvelope} from '../answer-parser.js';
import {restoreMemoryCoverageKeys} from '../tasks/memory-context.js';

/** Only the host can choose the part of a rejected answer that may change. */
export type MemoryRepairScope = {
  readonly section: 'memories' | 'coverage';
  readonly index: number;
  readonly spanIndex?: number;
  readonly feedback: string;
} | {
  readonly section: 'evidence';
  readonly maxItems: number;
  readonly feedback: string;
  readonly index?: never;
  readonly spanIndex?: never;
} | {
  readonly section: 'conversation_claims';
  readonly targets: readonly string[];
  readonly feedback: string;
  readonly index?: never;
  readonly spanIndex?: never;
} | {
  readonly section: 'fields';
  readonly targets: readonly string[];
  /** Host-only constraints. Only the bounded public targets enter prompts. */
  readonly fullTargets?: readonly string[];
  readonly semantic?: readonly {path:string;problem:string}[];
  readonly missingCoverageKeys?: readonly string[];
  readonly questionSpans?: Readonly<Record<string,readonly number[]>>;
  readonly coverageLinks?: boolean;
  readonly feedback: string;
  readonly index?: never;
  readonly spanIndex?: never;
};

export interface MemoryReviewDraft {
  readonly answer: string;
  readonly citationIds: readonly string[];
}

type MemoryOutput = {memories: unknown[]; coverage?: unknown[]} & Record<string, unknown>;
type Reply = {answer: string; citationIds: string[]; bare?: boolean};
type RepairBase = {scope: MemoryRepairScope; reply: Reply; unified?:boolean; fixed?: readonly string[]; anchorBindings?:ReadonlyMap<string,EvidenceAnchor|undefined>};
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const indexIn = (index: unknown, rows: readonly unknown[]): index is number =>
  typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < rows.length;

function readReply(text: string, allowBare = false): Reply | undefined {
  try {
    const value = object(readAnswerEnvelope(text));
    if (!value) return;
    const keys = Object.keys(value);
    const hasEnvelopeKey = keys.some(key => key === 'answer' || key === 'citationIds' || key === 'draft');
    if (!hasEnvelopeKey) {
      if (allowBare) return {answer: JSON.stringify(value), citationIds: [], bare: true};
      return;
    }
    if (keys.some(key => key !== 'answer' && key !== 'citationIds' && key !== 'draft')) return;
    if (Object.hasOwn(value, 'draft') && value.draft !== null) return;
    const rawAnswer = typeof value.answer === 'string'
      ? value.answer
      : value.answer && typeof value.answer === 'object' && !Array.isArray(value.answer)
        ? JSON.stringify(value.answer)
        : undefined;
    if (rawAnswer !== undefined && Array.isArray(value.citationIds) && value.citationIds.every(id => typeof id === 'string')) {
      return {answer: rawAnswer, citationIds: value.citationIds};
    }
    if (allowBare && value.citationIds === undefined && value.answer && typeof value.answer === 'object' && !Array.isArray(value.answer)) {
      return {answer: JSON.stringify(value.answer), citationIds: [], bare: true};
    }
  } catch { /* The regular output validator diagnoses an invalid full reply. */ }
}
function json(text: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}
// Compare both product shapes through the same host-owned slots. Other
// unified products remain in the comparison, including summary supports.
function work(text: string | Record<string,unknown>, unified=false): MemoryOutput | undefined {
  const value = typeof text==='string'?json(text):text;
  if (unified) {
    if (!value||Object.hasOwn(value,'memories')||!Array.isArray(value.memoryCandidates)) return;
    value.memories=value.memoryCandidates;
    delete value.memoryCandidates;
  }
  if (value?.coverage===null) delete value.coverage;
  if (Array.isArray(value?.memories) && (value.coverage === undefined || Array.isArray(value.coverage))) return value as MemoryOutput;
}

// Compare schema defaults on both sides, without changing a stored reply or
// treating a missing proof, question or assessment as an ordinary outcome.
function comparison(answer:string) {
  const value=json(answer);
  if (!value) return;
  const candidates=value.memories??value.memoryCandidates;
  if (Array.isArray(candidates)) for (const item of candidates) {
    const row=object(item);
    if (!row||!Array.isArray(row.evidence)) continue;
    // Keep any conflicting declaration. A partial list is never redundant.
    if (row.evidenceIds===null||Array.isArray(row.evidenceIds)&&
        (!row.evidenceIds.length||isDeepStrictEqual(row.evidenceIds,evidenceSpanIds(row.evidence)))) delete row.evidenceIds;
  }
  if (Array.isArray(value.coverage)) for (const entry of value.coverage) {
    const row=object(entry);
    if (!row) continue;
    for (const key of ['candidateIndexes','reason','contextRefs','question']) if (row[key]===null) delete row[key];
  }
  return value;
}

const CONVERSATION_TARGET_PATTERN = /^(evidence|events|memoryCandidates)\[(\d+)\]$|^workRecords\[(\d+)\]\.(requirements|constraints|decisions|results|validation|openItems|artifactRefs)\[(\d+)\]$/;

type ConversationTargetRef =
  | {readonly kind: 'top'; readonly array: 'evidence' | 'events' | 'memoryCandidates'; readonly index: number; readonly path: string}
  | {readonly kind: 'work'; readonly workIndex: number; readonly field: string; readonly index: number; readonly path: string};

function parseConversationTarget(path: string): ConversationTargetRef | undefined {
  const match = CONVERSATION_TARGET_PATTERN.exec(path);
  if (!match) return undefined;
  if (match[1]) {
    return {kind: 'top', array: match[1] as 'evidence' | 'events' | 'memoryCandidates', index: Number(match[2]), path};
  }
  return {kind: 'work', workIndex: Number(match[3]), field: match[4]!, index: Number(match[5]), path};
}

function resolveConversationArray(value: Record<string, unknown>, target: ConversationTargetRef): unknown[] | undefined {
  if (target.kind === 'top') {
    const arr = value[target.array];
    return Array.isArray(arr) ? arr : undefined;
  }
  const works = value.workRecords;
  if (!Array.isArray(works) || !indexIn(target.workIndex, works)) return undefined;
  const record = object(works[target.workIndex]);
  const arr = record?.[target.field];
  return Array.isArray(arr) ? arr : undefined;
}

// Only these Host-generated locations can be addressed. No property from
// the model is ever interpreted as a general object path.
const fieldPath = /^(memories|coverage)\[(\d+)\](?:\.(title|statement|uncertainty|domain|kind|eventTime|validFrom|validUntil|contextPriority|admission|evidence|key|state|reason|contextRefs|question|candidateIndexes)(?:\.(layer|attribution|scope|reason))?)?$/;
const memoryPath=(path:string)=>path.replace(/^memoryCandidates\[/,'memories[');
function slot(value:MemoryOutput,path:string) {
  if (path==='coverage') return {
    value:value.coverage,set:(rows:unknown)=>{if(Array.isArray(rows))value.coverage=rows;else delete value.coverage;},
  };
  if (path==='attributionAssessments') return {
    value:value.attributionAssessments,set:(votes:unknown)=>{value.attributionAssessments=votes;},
  };
  const proof=/^(?:(.+)\.)?evidence\[(\d+)\]$/.exec(path);
  if (proof) {
    const parent=proof[1],i=Number(proof[2]);
    const question=parent&&/^coverage\[(\d+)\]\.question$/.exec(parent);
    let row:unknown=value;
    if (question) row=object(value.coverage?.[Number(question[1])])?.question;
    else if (parent) {
      const ref=parseConversationTarget(parent.replace(/^memories\[/,'memoryCandidates['));
      if (!ref) return;
      const rows=ref.kind==='top'&&ref.array==='memoryCandidates'?value.memories:resolveConversationArray(value,ref);
      row=rows?.[ref.index];
    }
    const spans=object(row)?.evidence;
    if (!Array.isArray(spans)||!indexIn(i,spans)) return;
    return {value:spans[i],set:(v:unknown)=>{spans[i]=v;}};
  }
  const m=fieldPath.exec(memoryPath(path));
  if (!m) return;
  const [,section,n,field,child]=m;
  const rows=value[section!] as unknown[], index=Number(n);
  if (!Array.isArray(rows) || !indexIn(index,rows)) return;
  if (!field) return {value:rows[index], set:(v:unknown)=>{rows[index]=v;}};
  const row=object(rows[index]);
  if (!row) return;
  const parent=child ? field==='admission' && object(row.admission) : row;
  if (!parent) return;
  const key=child??field;
  return {value:parent[key],set:(v:unknown)=>{parent[key]=v;}};
}

function editTargets(scope:MemoryRepairScope) {
  if (scope.section==='fields') return (scope.fullTargets??scope.targets).map(memoryPath);
  if (scope.section==='memories'||scope.section==='coverage')
    return [scope.section+'['+scope.index+']'+(scope.spanIndex===undefined?'':'.evidence['+scope.spanIndex+']')];
}

function parents(path:string){
  return [...path.matchAll(/[.\[]/g)].map(m=>path.slice(0,m.index));
}

// A later semantic issue can expand from a field to its entire candidate.
// Keep already resolved fields frozen even across that change of scope.
export function advanceMemoryRepair(previous:RepairBase|undefined,next:RepairBase|undefined){
  if (!previous||!next) return next;
  const prior=editTargets(previous.scope),pending=editTargets(next.scope);
  if (!prior||!pending) return next;
  const fixed=new Set<string>();
  const provisional=new Set(next.scope.section==='fields'?next.scope.semantic?.map(s=>s.path+'.admission'):[]);
  const open=new Set(pending);
  for (const path of pending) for (const parent of parents(path)) open.add(parent);
  for (const path of [...(previous.fixed??[]),...prior]) {
    // A syntactically valid admission remains provisional until the claim
    // passes attribution. Independent fields on this candidate stay fixed.
    if (provisional.has(path)||parents(path).some(p=>provisional.has(p))) continue;
    if (!open.has(path)) fixed.add(path);
  }
  return {...next,fixed:[...fixed]};
}

/** Check the entire materialized reply, including full/compact fallbacks.
 * Mask only rejected slots. Target keys, proof identities, previously fixed
 * fields, assessment votes and the order of untouched rows stay frozen. */
export function compatibleMemoryRepair(base:RepairBase,text:string,canonical:(answer:string)=>string,allowBare=false,task?:Record<string,unknown>,ledger?:HostEvidenceSnapshot) {
  const targets=editTargets(base.scope);
  const reply=readReply(text,allowBare);
  if (!reply) return false;
  const prior=comparison(canonical(base.reply.answer)),result=comparison(canonical(reply.answer));
  if (!prior||!result) return false;
  if (!targets) {
    // A summary selection or conversation claim patch can also arrive as
    // a complete product. Neither may withdraw a protected obligation.
    if (!isDeepStrictEqual(prior.attributionAssessments,result.attributionAssessments)) return false;
    const questions=(rows:unknown)=>Array.isArray(rows)?rows.filter(row=>row?.question||row?.state==='needs_owner_input')
      .map(({candidateIndexes,...obligation})=>obligation):[];
    if (!isDeepStrictEqual(questions(prior.coverage),questions(result.coverage))) return false;
    const a=prior.memoryCandidates,b=result.memoryCandidates;
    const mutable=new Set(base.scope.section==='conversation_claims'?base.scope.targets:[]);
    if (!mutable.size||!Array.isArray(a)||!Array.isArray(b)) return isDeepStrictEqual(a,b);
    if (b.length>a.length) return false;
    // Only a listed optional claim may disappear. Preserve every other
    // candidate in order, allowing it to shift only by preceding drops.
    let positions=new Set([0]);
    for (const [i,row] of a.entries()) {
      const editable=mutable.has('memoryCandidates['+i+']'),next=new Set<number>();
      for (const j of positions) {
        if (editable) next.add(j);
        if (j<b.length&&(editable||isDeepStrictEqual(row,b[j]))) next.add(j+1);
      }
      positions=next;
    }
    return positions.has(b.length);
  }
  const before=work(prior,base.unified),after=work(result,base.unified);
  if (!before||!after) return false;
  const reader=ledger&&memoryProofReader(task,ledger);
  const members=reader?.members??[];
  const fields=base.scope.section==='fields'?base.scope:undefined;
  const semantic=new Map<string,string>(fields?.semantic?.map(({path,problem})=>[path,problem]));
  function sameBinding(left:unknown,right:unknown,anchor?:EvidenceAnchor) {
    const a=object(left),b=object(right);
    if (!a||!b||a.id!==b.id) return false;
    if (a.image||b.image) return !anchor&&isDeepStrictEqual(a.image,b.image);
    if (anchor) {
      const end=anchor.offset+anchor.length;
      if (a.id!==anchor.id||typeof b.offset!=='number'||typeof b.quote!=='string'||
          b.offset<anchor.offset||b.offset+b.quote.length>end||
          typeof a.offset==='number'&&(a.offset<anchor.offset||a.offset>=end)) return false;
    }
    // A verified interval freezes both endpoints. A mistyped quote still
    // binds its start. A wrong position can only be corrected to the same
    // uniquely identifiable words in the original turn and target.
    if (reader?.verified(a)) return a.offset===b.offset&&a.quote===b.quote;
    const quote=a.quote===undefined?anchor?.quote:a.quote;
    const bound=anchor&&anchorQuoteOffset(anchor,quote);
    // An empty quote can bind only its explicit start. A different, unique
    // passage cannot disambiguate a repeated nonempty subquote.
    if (anchor&&bound===undefined&&typeof quote==='string') {
      if (!quote.length&&typeof a.offset!=='number') return false;
      if (quote.length&&anchor.quote.includes(quote)) return false;
    }
    const at=bound??(typeof a.id==='string'&&typeof quote==='string'?reader?.locate(a.id,quote):undefined);
    if (at!==undefined) return b.offset===at&&quote===b.quote&&
      (a.offset==null||a.offset===at||typeof a.offset==='number'&&reader?.verified(b,a.offset)===true);
    if (typeof a.offset==='number') return a.offset===b.offset;
    if (typeof b.offset!=='number') return true;
    // Without a prior location a supplied offset cannot disambiguate
    // another speaker's identical words.
    return typeof b.id==='string'&&typeof b.quote==='string'&&reader?.locate(b.id,b.quote)===b.offset;
  }
  function supports(row:Record<string,unknown>,member:{id:string;offset:number;length:number}){
    return Array.isArray(row.evidence)&&row.evidence.some(raw=>{
      const span=object(raw);
      return span&&span.id===member.id&&reader?.verified(span)&&(span.image||typeof span.offset==='number'&&typeof span.quote==='string'&&
        span.offset>=member.offset&&span.offset+span.quote.length<=member.offset+member.length);
    });
  }
  // Sparse coverage has a single meaning for a frozen target. Compute it
  // from the same delivered proofs for both omission and supplementation.
  function derivedCoverage(key:unknown,items:unknown[]) {
    const member=members.find(m=>m.key===key||m.anchorKey!==undefined&&m.anchorKey===key);
    if (!member) return;
    const candidateIndexes=items.flatMap((item,index)=>{
      const candidate=object(item);
      return candidate&&supports(candidate,member)?[index]:[];
    });
    return {key:member.key,state:candidateIndexes.length?'checked':'no_candidates',candidateIndexes};
  }
  function sameLinks(value:unknown,expected:number[],optional:number[]=[]) {
    if (value==null) return true;
    if (!Array.isArray(value)||value.length<expected.length||value.length>expected.length+optional.length) return false;
    const declared=new Set(value);
    if (declared.size!==value.length) return false;
    for (const index of expected) if (!declared.delete(index)) return false;
    for (const index of optional) declared.delete(index);
    return declared.size===0;
  }
  function semanticReplacement(old:Record<string,unknown>,next:Record<string,unknown>,problem:string){
    const admission=object(next.admission);
    if (old.domain!==next.domain||!isDeepStrictEqual(old.coding,next.coding)||
        next.contextPriority||next.relations!=null||next.relatedMemoryIds!=null) return false;
    const neutral=admission?.layer==='observation'&&admission.attribution==='observed';
    if (problem==='missing_target_support') {
      const claim=(row:Record<string,unknown>)=>typeof row.statement==='string'?
        row.statement.replace(/\[[\da-f-]{36}\]/giu,'').trim():undefined;
      return (neutral||isDeepStrictEqual(old.admission,next.admission)&&claim(old)===claim(next))&&
        members.some(m=>supports(next,m));
    }
    if (problem!=='ambiguous_attribution'||!neutral) return false;
    // Only a new neutral observation can replace the rejected inference.
    // Delivered context can change, but independently assessed targets cannot.
    if (members.length) return members.some(m=>supports(old,m))&&members.every(m=>supports(old,m)===supports(next,m));
    const originals=new Set(Array.isArray(old.evidence)?old.evidence.map(e=>object(e)?.id):[]);
    return Array.isArray(next.evidence)&&next.evidence.some(e=>originals.has(object(e)?.id));
  }
  function sameProofs(left:unknown[],right:unknown) {
    return Array.isArray(right)&&left.length===right.length&&left.every((span,i)=>sameBinding(span,right[i]));
  }
  // Align only omissions licensed by a semantic rejection. Never match
  // independent rows by mutable titles or let a shifted index edit a sibling.
  const omitted=new Set<string>();
  if (after.memories.length!==before.memories.length) {
    let missing=before.memories.length-after.memories.length;
    if (missing<0||missing>semantic.size) return false;
    let remaining=semantic.size;
    for (const [i,row] of before.memories.entries()) {
      const path='memories['+i+']',problem=semantic.get(path);
      if (!problem) continue;
      remaining--;
      const old=object(row),next=object(after.memories[i]);
      if (missing&&(missing>remaining||!next||!old||isDeepStrictEqual(before.memories[i+1],next)||
          !semanticReplacement(old,next,problem))) {
        omitted.add(path);
        after.memories.splice(i,0,null);
        missing--;
      }
    }
    if (missing) return false;
  }
  if (semantic.size) {
    const originalIndexes=after.memories.flatMap((_,i)=>omitted.has('memories['+i+']')?[]:[i]);
    const retained=originalIndexes.map(i=>after.memories[i]);
    for (const [i,entry] of (before.coverage??[]).entries()) {
      const row=object(entry),result=object(after.coverage?.[i]);
      if (!row||!result||row.key!==result.key) return false;
      const original=derivedCoverage(row.key,before.memories),current=derivedCoverage(row.key,retained);
      if (!original||!current) continue;
      // Only an ordinary derived state follows the reindexed candidates.
      // Questions, reasons and other dispositions remain frozen.
      if (row.state===original.state) row.state=current.state;
      // Only a candidate rejected for missing support can now justify an
      // extra link to this target. Omissions shift indexes in the final reply.
      const repaired=current.candidateIndexes.map(index=>originalIndexes[index]!)
        .filter(index=>semantic.get('memories['+index+']')==='missing_target_support');
      if (!sameLinks(row.candidateIndexes,original.candidateIndexes,repaired)||
          !sameLinks(result.candidateIndexes,current.candidateIndexes)) return false;
      row.candidateIndexes=current.candidateIndexes;
      result.candidateIndexes=current.candidateIndexes;
    }
  }
  for (const path of base.fixed??[]) {
    if (omitted.has(path.split('.')[0]!)) continue;
    if (!isDeepStrictEqual(slot(before,path)?.value,slot(after,path)?.value)) return false;
  }
  for (const path of targets) {
    const left=slot(before,path),right=slot(after,path);
    if (!left||!right) return false;
    const old=object(left.value), next=object(right.value);
    if (path==='attributionAssessments' && Array.isArray(left.value)) {
      // Missing votes may be added in any order. Existing votes cannot be
      // discarded or changed, including on a complete fallback response.
      const votes=right.value;
      if (!Array.isArray(votes)||left.value.some(v=>!votes.some(w=>isDeepStrictEqual(v,w)))) return false;
    }
    if (path==='coverage') {
      const rows=Array.isArray(right.value)?right.value:[];
      const prior=Array.isArray(left.value)?left.value:[];
      const pending=new Map(prior.map(row=>[object(row)?.key,row] as const));
      if (pending.size!==prior.length) return false;
      const seen=new Set<string>();
      for (const value of rows) {
        const row=object(value),key=row?.key;
        if (!row||typeof key!=='string'||seen.has(key)) return false;
        seen.add(key);
        const previous=object(pending.get(key));
        pending.delete(key);
        if (previous&&isDeepStrictEqual(previous,row)) continue;
        if (!previous&&fields?.missingCoverageKeys?.includes(key)) continue;
        // Full replies may spell out an implicit ordinary row. Supplying
        // a question or changing an exception still requires its own grant.
        const derived=derivedCoverage(key,before.memories);
        if (!derived||!sameLinks(row.candidateIndexes,derived.candidateIndexes)||
            previous&&!sameLinks(previous.candidateIndexes,derived.candidateIndexes)) return false;
        const {candidateIndexes}=derived;
        if (!isDeepStrictEqual({...row,candidateIndexes},previous?{...previous,candidateIndexes}:derived)) return false;
      }
      if (pending.size) return false;
    }
    if (/^coverage\[\d+\]$/.test(path)) {
      if (old?.key!==next?.key) return false;
      if (fields?.coverageLinks) {
        if (!old||!next) return false;
        const ordinary=(state:unknown)=>state==='checked'||state==='no_candidates';
        if (old.state!==next.state&&(!ordinary(old.state)||!ordinary(next.state))) return false;
        if (!isDeepStrictEqual({...old,state:null,candidateIndexes:null},{...next,state:null,candidateIndexes:null})) return false;
      } else if (old?.state==='needs_owner_input'||old?.question) {
        if (!next||next.state!=='needs_owner_input'||!next.question||
            !isDeepStrictEqual({...old,question:next.question},next)) return false;
        if (old.question&&!isDeepStrictEqual(old.question,next.question)) return false;
      }
    }
    if (path.endsWith('.question')&&old) {
      if (!next||!isDeepStrictEqual({...old,evidence:next.evidence},next)) return false;
      const proofs=next.evidence,editable=fields?.questionSpans?.[path];
      if (!Array.isArray(old.evidence)||!Array.isArray(proofs)||old.evidence.length!==proofs.length||
          old.evidence.some((span,i)=>editable?.includes(i)?!sameBinding(span,proofs[i]):!isDeepStrictEqual(span,proofs[i]))) return false;
    }
    if (base.anchorBindings?.has(path)) {
      const anchor=base.anchorBindings.get(path);
      if (!next||typeof next.id!=='string'||typeof next.quote!=='string') return false;
      const id=old?.id??anchor?.id??(members.length===1?members[0]?.id:undefined);
      if (!sameBinding({...old,id},next,anchor)) return false;
      left.set(null);
      right.set(null);
      continue;
    }
    const proof=/^memories\[(\d+)\]\.evidence\[\d+\]$/.exec(path);
    if (proof) {
      if (!sameBinding(old,next)) return false;
      // An observation that consists entirely of the rejected quote and
      // its citation has no independent statement to keep. Only the same
      // verbatim projection of its replacement can change with the proof.
      const i=Number(proof[1]), a=object(before.memories[i]), b=object(after.memories[i]);
      const mirrors=(row:typeof a,span:typeof old)=>row && Array.isArray(row.evidence)&&row.evidence.length===1 &&
        object(row.admission)?.attribution==='observed' && typeof span?.quote==='string' && typeof span.id==='string' &&
        row.statement===span.quote+' ['+span.id+']';
      if (a&&b&&mirrors(a,old)&&mirrors(b,next)) b.statement=a.statement;
    }
    if (path.endsWith('.evidence') && Array.isArray(left.value)) {
      if (left.value.length && !sameProofs(left.value,right.value)) return false;
    }
    const problem=semantic.get(path);
    if (problem) {
      if (!omitted.has(path)&&!isDeepStrictEqual(old,next)&&(!old||!next||!semanticReplacement(old,next,problem))) return false;
    } else if (/^memories\[\d+\]$/.test(path) && Array.isArray(old?.evidence)) {
      if (!isDeepStrictEqual(old.relations,next?.relations)||!isDeepStrictEqual(old.relatedMemoryIds,next?.relatedMemoryIds)) return false;
      if (!sameProofs(old.evidence,next?.evidence)) return false;
    }
    left.set(null);
    right.set(null);
  }
  return isDeepStrictEqual(before,after);
}

/** A rejected anchor precedes domain validation. Preserve all other rows
 * (including owner questions) through patches and full-answer fallbacks. */
export function prepareAnchorRepair(text:string,anchors:readonly EvidenceAnchor[],allowBare:boolean):RepairBase|undefined {
  const reply=readReply(text,allowBare);
  if (!reply) return;
  const draft=rejectedAnchorDraft(reply.answer,anchors),value=object(draft.value);
  if (!value) return;
  const unified=!Object.hasOwn(value,'memories')&&Array.isArray(value.memoryCandidates);
  const section=unified?'memoryCandidates':'memories',rows=value[section];
  if (!Array.isArray(rows)) return;
  const anchorBindings=new Map<string,EvidenceAnchor|undefined>();
  function inspect(row:unknown,path:string) {
    const evidence=object(row)?.evidence;
    if (Array.isArray(evidence)) evidence.forEach((span,i)=>{
      if (draft.spans.has(span)) anchorBindings.set((path?path+'.':'')+'evidence['+i+']',draft.spans.get(span));
    });
  }
  if (unified) {
    inspect(value,'');
    if (Array.isArray(value.events)) value.events.forEach((row,i)=>inspect(row,'events['+i+']'));
    if (Array.isArray(value.workRecords)) value.workRecords.forEach((work,i)=>{
      for (const [field,claims] of Object.entries(object(work)??{})) {
        const prefix='workRecords['+i+'].'+field;
        if (Array.isArray(claims)&&parseConversationTarget(prefix+'[0]'))
          claims.forEach((row,j)=>inspect(row,prefix+'['+j+']'));
      }
    });
  }
  rows.forEach((row,i)=>inspect(row,'memories['+i+']'));
  if (Array.isArray(value.coverage)) value.coverage.forEach((row,i)=>inspect(object(row)?.question,'coverage['+i+'].question'));
  const fullTargets=[...anchorBindings.keys()];
  if (!fullTargets.length) return;
  reply.answer=JSON.stringify(value);
  return {reply,unified,anchorBindings,scope:{section:'fields',targets:fullTargets.slice(0,32).map(path=>path.replace(/^memories\[/,section+'[')),fullTargets,
    feedback:'Correct each invalid anchor with an exact authorized quote from its original segment. Preserve the other claims and owner questions.'}};
}

/** Reference existing rows only. */
export function prepareMemoryRepair(text: string, scope: MemoryRepairScope, allowBare = false, anchors?:readonly EvidenceAnchor[]): RepairBase | undefined {
  const reply = readReply(text, allowBare);
  if (!reply) return;
  // Anchor expansion belongs after the raw response budget check. Freeze
  // the same IDs as the parser, without changing the original runtime reply.
  if (anchors?.length) {
    const expanded=expandEvidenceAnchors(reply.answer,anchors,true);
    if (!expanded.ok) return;
    if (expanded.changed) {
      reply.answer=expanded.text;
      reply.citationIds=[...new Set([...reply.citationIds,...expanded.expandedIds])];
    }
  }
  if (scope.section === 'evidence') {
    const value = json(reply.answer);
    if (Number.isSafeInteger(scope.maxItems) && scope.maxItems > 0 && Array.isArray(value?.evidence) &&
        value.evidence.length > scope.maxItems && Array.isArray(value.workRecords) && Array.isArray(value.memoryCandidates)) return {scope, reply};
    return;
  }
  if (scope.section === 'conversation_claims') {
    const value = json(reply.answer);
    if (!value || !scope.targets.length || scope.targets.length > 8 || typeof value.summary !== 'string' || !Array.isArray(value.evidence)) return;
    const seen = new Set<string>();
    for (const raw of scope.targets) {
      if (seen.has(raw)) return;
      seen.add(raw);
      const parsed = parseConversationTarget(raw);
      if (!parsed) return;
      const arr = resolveConversationArray(value, parsed);
      if (!arr || !indexIn(parsed.index, arr)) return;
    }
    return {scope, reply};
  }
  const unified=scope.section==='fields'&&Array.isArray(json(reply.answer)?.memoryCandidates);
  const value = work(reply.answer,unified);
  if (scope.section==='fields') {
    const paths=scope.fullTargets??scope.targets;
    const allowed=new Set(paths);
    if (!value||!scope.targets.length||scope.targets.length>32||allowed.size!==paths.length||
        scope.targets.some(p=>!allowed.has(p))||paths.some(p=>!slot(value,p)||
          parents(p).some(parent=>allowed.has(parent)))) return;
    if (unified) return {scope:{...scope,targets:scope.targets.map(path=>path.replace(/^memories\[/,'memoryCandidates['))},reply,unified};
    return {scope,reply};
  }
  const rows = value?.[scope.section];
  if (!value || !Array.isArray(rows) || !indexIn(scope.index, rows)) return;
  const row = object(rows[scope.index]);
  if (!row) return;
  if (scope.spanIndex !== undefined && (scope.section !== 'memories' || !Array.isArray(row.evidence) || !indexIn(scope.spanIndex,row.evidence) || typeof object(row.evidence[scope.spanIndex])?.id !== 'string')) return;
  return {scope, reply};
}

function referencedIds(value: MemoryOutput) {
  const ids = new Set<string>();
  for (const row of value.memories) {
    const proof=object(row)?.evidence;
    if (Array.isArray(proof)) for (const span of proof) {
      const id=object(span)?.id;
      if (typeof id==='string') ids.add(id);
    }
    const evidenceIds = object(row)?.evidenceIds;
    if (Array.isArray(evidenceIds)) for (const id of evidenceIds) if (typeof id === 'string') ids.add(id);
  }
  for (const row of value.coverage ?? []) {
    const evidence = object(object(row)?.question)?.evidence;
    if (Array.isArray(evidence)) for (const proof of evidence) {
      const id = object(proof)?.id;
      if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}
function envelope(value: MemoryOutput, baseCitationIds: readonly string[], suppliedCitationIds: readonly string[], includeReferenced = false) {
  const referenced = referencedIds(value);
  const citationIds = [...new Set([...baseCitationIds.filter(id => referenced.has(id)), ...suppliedCitationIds, ...(includeReferenced ? referenced : [])])];
  return JSON.stringify({answer: JSON.stringify(value), citationIds});
}

/** Patch only the Host's requested row. A normal complete response may still
 * pass through. The model cannot select another row via a path in its JSON. */
export function applyMemoryRepair(text: string, base: RepairBase, task?: Record<string, unknown>, allowBare = false): string {
  const effectiveBare = allowBare || base.reply.bare === true;
  const reply = readReply(text, effectiveBare);
  const patch = reply && json(reply.answer);
  if (!reply || !patch || Object.keys(patch).length !== 1) return text;
  if (base.scope.section === 'evidence') {
    const keep = patch.keepEvidence;
    const value = json(base.reply.answer)!;
    const evidence = value.evidence as unknown[];
    if (!Array.isArray(keep) || !keep.length || keep.length > base.scope.maxItems ||
        !keep.every(index => indexIn(index,evidence)) || new Set(keep).size !== keep.length ||
        (!effectiveBare && reply.citationIds.some(id => !base.reply.citationIds.includes(id)))) return text;
    const selected = new Set(keep);
    value.evidence = evidence.filter((_,index) => selected.has(index));
    if (effectiveBare) return JSON.stringify(value);
    return JSON.stringify({answer: JSON.stringify(value), citationIds: reply.citationIds});
  }
  if (base.scope.section === 'conversation_claims') {
    const patches = patch.patches;
    if (!Array.isArray(patches) || !patches.length) return text;
    const allowed = new Set(base.scope.targets);
    const seen = new Set<string>();
    const parsedOps: {ref: ConversationTargetRef; drop: boolean; value?: unknown}[] = [];
    for (const rawOp of patches) {
      const op = object(rawOp);
      if (!op || typeof op.path !== 'string' || !allowed.has(op.path) || seen.has(op.path)) return text;
      const keys = Object.keys(op);
      const isDrop = op.drop === true && keys.every(k => k === 'path' || k === 'drop');
      const isReplace = Object.hasOwn(op, 'value') && keys.every(k => k === 'path' || k === 'value') && object(op.value) !== undefined;
      if (!isDrop && !isReplace) return text;
      const ref = parseConversationTarget(op.path);
      if (!ref) return text;
      seen.add(op.path);
      parsedOps.push({ref, drop: isDrop, value: op.value});
    }
    const value = json(base.reply.answer)!;
    // Apply replacements first (indices unchanged), then drops in descending index order per array.
    const drops: ConversationTargetRef[] = [];
    for (const op of parsedOps) {
      const arr = resolveConversationArray(value, op.ref);
      if (!arr || !indexIn(op.ref.index, arr)) return text;
      if (op.drop) drops.push(op.ref);
      else arr[op.ref.index] = op.value;
    }
    drops.sort((a, b) => b.index - a.index);
    for (const ref of drops) {
      const arr = resolveConversationArray(value, ref);
      if (!arr || !indexIn(ref.index, arr)) return text;
      if (ref.kind === 'top' && ref.array === 'evidence' && arr.length <= 1) return text;
      arr.splice(ref.index, 1);
    }
    if (effectiveBare) return JSON.stringify(value);
    const citationIds = [...new Set([...base.reply.citationIds, ...reply.citationIds])];
    return JSON.stringify({answer: JSON.stringify(value), citationIds});
  }
  const value=work(base.reply.answer,base.unified);
  if (!value) return text;
  const materialize=()=>{
    if (!base.unified) return effectiveBare ? JSON.stringify(value) : envelope(value,base.reply.citationIds,reply.citationIds);
    const {memories,...products}=value;
    const answer=JSON.stringify({...products,memoryCandidates:memories});
    return effectiveBare ? answer : JSON.stringify({answer,citationIds:[...new Set([...base.reply.citationIds,...reply.citationIds])]});
  };
  if (Array.isArray(patch.patches)) {
    const targets=base.scope.section==='fields'?base.scope.targets:editTargets(base.scope)!;
    const seen=new Set<string>();
    if (!patch.patches.length||patch.patches.length>targets.length) return text;
    for (const raw of patch.patches) {
      const op=object(raw);
      if (!op||Object.keys(op).length!==2||!Object.hasOwn(op,'value')||
          typeof op.path!=='string'||seen.has(op.path)||!targets.includes(op.path)) return text;
      const entry=slot(value,op.path);
      if (!entry) return text;
      seen.add(op.path);
      entry.set(op.value);
    }
    return materialize();
  }
  if (base.scope.section==='fields') {
    // A legacy single-row replacement must still pass the same field mask.
    const rows=new Set(base.scope.targets.map(path=>path.split('.')[0]!));
    if (rows.size!==1 || rows.has('attributionAssessments') || rows.has('coverage') || !object(patch.replacement)) return text;
    const entry=slot(value,[...rows][0]!);
    if (!entry) return text;
    entry.set(patch.replacement);
    return materialize();
  }
  const replacement = object(patch.replacement);
  if (!replacement) return text;
  const {section,index,spanIndex} = base.scope;
  const rows = value[section] as unknown[];
  const row = object(rows[index])!;
  if (spanIndex !== undefined) {
    const evidence = row.evidence as unknown[];
    const prior = object(evidence[spanIndex]);
    if (replacement.id !== prior?.id || typeof replacement.quote !== 'string' || !replacement.quote ||
        Object.keys(replacement).some(key => !['id','quote','offset','length'].includes(key))) return text;
    evidence[spanIndex] = replacement;
  } else {
    // The repaired coverage row must still account for the same target.
    if (section === 'coverage' && resolveCoverageKey(replacement, task) !== resolveCoverageKey(row, task)) return text;
    rows[index] = replacement;
  }
  return materialize();
}

/** When applyMemoryRepair left a response unchanged, distinguish a deliberate
 * full-response fallback from a malformed scoped patch so the Host keeps the
 * original full draft and repair scope instead of misreporting missing memories. */
export function diagnoseMemoryRepairPatch(text: string, base: RepairBase, task?: Record<string, unknown>, allowBare = false): string | undefined {
  const isFullProduct = (candidate: Record<string, unknown> | undefined) => {
    if (!candidate) return false;
    if (base.unified || base.scope.section === 'evidence' || base.scope.section === 'conversation_claims') {
      return 'summary' in candidate || 'workRecords' in candidate || 'memoryCandidates' in candidate;
    }
    return 'memories' in candidate || 'coverage' in candidate;
  };
  const effectiveBare = allowBare || base.reply.bare === true;
  const reply = readReply(text, effectiveBare);
  if (!reply) {
    try {
      const outer = object(readAnswerEnvelope(text));
      if (isFullProduct(outer)) return undefined;
    } catch {
      return effectiveBare
        ? 'Scoped repair response was not valid JSON. Return the requested patch JSON object directly, or return the complete corrected product.'
        : 'Scoped repair response was not valid JSON. Return {"answer":..., "citationIds":[...]} with the requested patch object, or return the complete corrected response.';
    }
    return effectiveBare
      ? 'Scoped repair response must be the requested patch JSON object or the complete corrected product.'
      : 'Scoped repair response must be {"answer":..., "citationIds":[...]} with no extra top-level fields, or return the complete corrected response.';
  }
  const patch = json(reply.answer);
  if (!patch) {
    return 'Scoped repair answer must contain a JSON object with the requested patch property, or the complete corrected response.';
  }
  if (isFullProduct(patch)) return undefined;
  if (base.scope.section === 'evidence') {
    if (Object.keys(patch).length !== 1 || !('keepEvidence' in patch)) {
      return 'Scoped evidence repair answer must contain ONLY {"keepEvidence":[zero-based indices]}, or return the complete corrected product.';
    }
    const keep = patch.keepEvidence;
    const value = json(base.reply.answer)!;
    const evidence = value.evidence as unknown[];
    if (!Array.isArray(keep) || !keep.length || keep.length > base.scope.maxItems) {
      return `Scoped evidence repair requires keepEvidence with 1 to ${base.scope.maxItems} zero-based indices.`;
    }
    if (!keep.every(index => indexIn(index, evidence)) || new Set(keep).size !== keep.length) {
      return 'Scoped evidence repair keepEvidence indices must be distinct valid zero-based indices of the prior evidence array.';
    }
    if (reply.citationIds.some(id => !base.reply.citationIds.includes(id))) {
      return 'Scoped evidence repair cannot introduce new citationIds; keep only citationIds from the prior response or return the complete corrected product.';
    }
    return 'Scoped evidence repair patch was invalid. Return ONLY {"keepEvidence":[...]} or the complete corrected product.';
  }
  if (base.scope.section === 'conversation_claims') {
    if (Object.keys(patch).length !== 1 || !Array.isArray(patch.patches) || !patch.patches.length) {
      return 'Scoped conversation repair requires ONLY {"patches":[{"path":"...","value":{...}} | {"path":"...","drop":true}]} targeting the listed paths, or the complete corrected product.';
    }
    const allowed = new Set(base.scope.targets);
    for (const rawOp of patch.patches) {
      const op = object(rawOp);
      if (!op || typeof op.path !== 'string' || !allowed.has(op.path)) {
        return `Scoped conversation repair may only edit these paths: ${base.scope.targets.join(', ')}.`;
      }
      if (op.drop !== true && !object(op.value)) {
        return `Each patch entry for ${op.path} must supply either a replacement JSON object in value or drop:true.`;
      }
    }
    return 'Scoped conversation repair patch was invalid (check for duplicate paths or dropping the last summary evidence). Return ONLY {"patches":[...]} or the complete corrected product.';
  }
  if (base.scope.section==='fields') return 'Supply one patches array with distinct listed paths and a value for each correction. Preserve all other fields.';
  if (Object.keys(patch).length !== 1 || !('replacement' in patch)) {
    return 'Scoped repair answer must contain ONLY {"replacement": ...} for the requested zero-based index, or return the complete memories and coverage object.';
  }
  const replacement = object(patch.replacement);
  if (!replacement) {
    return 'Scoped repair replacement must be a JSON object.';
  }
  const value = work(base.reply.answer)!;
  const {section, index, spanIndex} = base.scope;
  const rows = value[section] as unknown[];
  const row = object(rows[index])!;
  if (spanIndex !== undefined) {
    const evidence = row.evidence as unknown[];
    const prior = object(evidence[spanIndex]);
    if (replacement.id !== prior?.id) {
      return 'Scoped quote repair must keep the exact existing evidence id at the given spanIndex, or return the complete memories and coverage object.';
    }
    if (typeof replacement.quote !== 'string' || !replacement.quote) {
      return 'Scoped quote repair requires a non-empty exact quote string from the authorized original.';
    }
    if (Object.keys(replacement).some(key => !['id', 'quote', 'offset', 'length'].includes(key))) {
      return 'Scoped quote repair replacement may contain only id, quote, and optional offset/length.';
    }
  } else if (section === 'coverage' && resolveCoverageKey(replacement, task) !== resolveCoverageKey(row, task)) {
    return 'Scoped coverage repair must preserve the exact target key at the given coverage index.';
  }
  return 'Scoped repair patch was invalid. Return ONLY {"replacement": ...} for the specified index, or return the complete memories and coverage object.';
}

export const memoryReviewEditsInstruction = "After independently inspecting the originals and checking every target, you may return a compact review if the candidate count, order and coverage keys stay the same. Return a JSON object with exactly memoryChanges:[{index,candidate}] and coverageChanges:[{index,row}], using zero-based indices of the supplied draft. Supply complete replacement objects only for rows that need changes. Keep every unchanged row. Both arrays may be empty after complete independent assessment of a correct non-empty draft. The host validates all citations used by retained and updated rows against originals delivered in this review. Read original evidence even for rows you keep. If a candidate must be added, dropped, reordered, or otherwise changes the structure, return the full normal memories and coverage object.";

function resolveCoverageKey(row: Record<string, unknown>, task?: Record<string, unknown>): unknown {
  const value = restoreMemoryCoverageKeys(JSON.stringify({coverage:[row]}),task);
  return JSON.parse(value).coverage[0].key;
}

export function applyMemoryReviewEdits(text: string, draft: MemoryReviewDraft, task?: Record<string, unknown>, allowBare = false): string {
  const value = work(draft.answer);
  const reply = readReply(text, allowBare);
  const patch = reply && json(reply.answer);
  if (!value || !reply || !patch || Object.keys(patch).length !== 2 ||
      !Array.isArray(patch.memoryChanges) || !Array.isArray(patch.coverageChanges)) return text;
  const coverageRows = value.coverage ?? [];
  if (patch.coverageChanges.length && !Array.isArray(value.coverage)) return text;
  for (const [changes, rows, key] of [
    [patch.memoryChanges,value.memories,'candidate'],
    [patch.coverageChanges,coverageRows,'row'],
  ] as const) {
    const seen = new Set<number>();
    if (changes.length > rows.length) return text;
    for (const edit of changes) {
      const replacement = object(edit?.[key]), index = edit?.index;
      if (!object(edit) || Object.keys(edit).length !== 2 || !indexIn(index,rows) || seen.has(index) || !replacement) return text;
      if (key === 'row') {
        const prior = object(rows[index]);
        if (!prior || resolveCoverageKey(replacement, task) !== resolveCoverageKey(prior, task)) return text;
      }
      seen.add(index);
      rows[index] = replacement;
    }
  }
  return envelope(value,draft.citationIds,reply.citationIds,allowBare||reply.bare===true);
}
