import type {HostEvidenceSnapshot} from './run-contracts.js';
import type {DeliveredRange} from '../evidence-ledger.js';
import {restoreMemoryCoverageKeys} from '../tasks/memory-context.js';

export const memorySpeakerLabel=/(?:^|[\s[(])(?:speaker|participant|voice|说话人|发言人|讲话人)[ _-]*(?:[\dA-Z]+|[一二三四五六七八九十甲乙丙丁])?\s*(?:[\])]|[：:])/iu;
// The broader boundary veto must never widen the set of labels accepted
// for an explicit owner declaration.
const speakerBoundary=/(?:speaker|voice|participant|说话人|发言人|讲话人)[ _-]*[\p{L}\d]*\s*(?:[\])]|[:：])/giu;

type Turn = {start:number;end:number};
type Window = Pick<DeliveredRange,'start'|'text'|'turns'>;
const inside = (offset:number,length:number,range:Turn) => offset>=range.start && offset+length<=range.end;

// These boundaries also apply to a model-supplied correction of a rejected
// anchor. Such a correction is distinct from automatic offset normalization.
function samePassage(page:Window,at:number,length:number,origin:number,turns?:readonly Turn[],members?:readonly {offset:number;length:number}[]){
  const {start,text}=page,from=Math.min(origin,at),end=Math.max(origin+1,at+length);
  if (!Number.isSafeInteger(origin)||from<start||end>start+text.length) return false;
  const messages=page.turns??turns;
  if (messages?.length||page.turns) {
    const covering=messages?.filter(turn=>turn.start<end&&turn.end>from);
    if (covering?.length!==1||!inside(from,end-from,covering[0]!)) return false;
  }
  if (origin===at) return true;
  if (/[\r\n\u2028\u2029]/u.test(text.slice(from-start,end-start))) return false;
  // Inspect complete labels, including those straddling either endpoint.
  for (const label of text.matchAll(speakerBoundary)) {
    if (label.index+start>=end) break;
    if (label.index+label[0].length+start>from) return false;
  }
  return !members?.some(m=>from<m.offset+m.length&&end>m.offset&&(from<m.offset||end>m.offset+m.length));
}

/** Resolve a verbatim quote inside one disclosed window. Overlapping pages
 * may repeat a position. Never join pages, infer a speaker, or relocate an
 * explicit position from a different window or turn. */
export function uniqueMemoryQuotePosition(quote:string, windows:readonly Window[], declared?:number, turns?:readonly Turn[], members?:readonly {offset:number;length:number}[]) {
  if (!quote || /[\uD800-\uDFFF]/u.test(quote) ||
      (declared!==undefined && (!Number.isSafeInteger(declared) || declared<0))) return;
  let found:number|undefined, compatible=false;
  for (const page of windows) {
    const {start,text}=page;
    for (let i=text.indexOf(quote); i>=0; i=text.indexOf(quote,i+1)) {
      const at=start+i;
      if (found!==undefined && found!==at) return;
      found=at;
      const origin=declared??at;
      if (!samePassage(page,at,quote.length,origin,turns,members)) continue;
      if (origin!==at) {
        // Only local drift or an actual UTF-16 counting discrepancy.
        const drift=Math.abs(origin-at),from=Math.min(origin,at);
        if (text.slice(from-start,Math.max(origin,at)-start).trim()&&
            (drift>=quote.length||drift>1&&(origin>at||[...text.slice(0,i)].length!==origin-start))) continue;
      }
      compatible=true;
    }
  }
  return compatible ? found : undefined;
}

type Member = {key:string;anchorKey?:string;id:string;offset:number;length:number};
const object = (value:unknown):value is Record<string,unknown> => !!value && typeof value==='object' && !Array.isArray(value);
const trim = (row:Record<string,unknown>,key:string) => {
  if (typeof row[key]==='string') row[key]=row[key].trim();
};

/** Only the Host's delivered text and frozen member vector participate.
 * The model's read ranges, provenance and permission fields are ignored. */
export function memoryProofReader(task:Record<string,unknown>|undefined,evidence:HostEvidenceSnapshot) {
  const work=task?.memoryWork as {members?:Member[]}|undefined;
  const members=Array.isArray(work?.members)?work.members:[];
  const cache=new Map<string,DeliveredRange[]>();
  function windows(id:string) {
    const prior=cache.get(id);
    if (prior) return prior;
    const record=evidence.records.get(id);
    if (!record || record.contentLayer==='L2_model_interpretation' ||
        (record.provenance as {originalAvailable?:boolean}|undefined)?.originalAvailable===false) return [];
    const delivered=record.deliveredRanges as DeliveredRange[]|undefined;
    const scope=evidence.deliveredRanges.filter(r=>r.id===id);
    const pages=(delivered??[]).filter(page=>page.end-page.start===page.text.length &&
      scope.some(r=>page.start>=r.offset && page.end<=r.offset+r.length));
    cache.set(id,pages);
    return pages;
  }
  const turns=(id:string)=>(evidence.records.get(id)?.provenance as {document?:{codingMessages?:Turn[]}}|undefined)?.document?.codingMessages;
  const locate=(id:string,quote:string,declared?:number)=>
    uniqueMemoryQuotePosition(quote,windows(id),declared,turns(id),members.filter(m=>m.id===id));
  function verified(span:Record<string,unknown>,origin?:number) {
    const {id,quote,offset,image}=span;
    if (typeof id!=='string') return false;
    if (object(image)) return evidence.imageReadReceipts.some(r=>r.id===id&&r.imageView.output&&
      r.imageView.transform!=='metadata@1'&&r.imageView.original.sha256===image.originalSha256&&r.imageView.viewId===image.viewId);
    if (typeof quote!=='string'||!quote.length||typeof offset!=='number'||!Number.isSafeInteger(offset)) return false;
    return windows(id).some(page=>samePassage(page,offset,quote.length,origin??offset,turns(id),members.filter(m=>m.id===id))&&
      page.text.slice(offset-page.start,offset-page.start+quote.length)===quote);
  }
  return {members,windows,locate,verified};
}

export function normalizeMemoryAnswer(answer:string,task:Record<string,unknown>|undefined,evidence:HostEvidenceSnapshot,comparison=false) {
  let value:unknown;
  try { value=JSON.parse(answer); } catch { return answer; }
  if (!object(value)) return answer;
  const candidates=value.memories??(comparison?value.memoryCandidates:undefined);
  if (!Array.isArray(candidates)) return restoreMemoryCoverageKeys(answer,task);
  const initial=JSON.stringify(value);
  const {members,windows,locate}=memoryProofReader(task,evidence);
  function position(span:unknown) {
    if (!object(span) || typeof span.id!=='string' || typeof span.quote!=='string' || span.image ||
        !comparison && !(typeof span.offset==='number' || typeof span.length==='number')) return;
    if ('anchor' in span || 'ref' in span || span.offset!=null && typeof span.offset!=='number') return;
    if (!comparison && span.length!=null && span.length!==span.quote.length && span.length!==[...span.quote].length) return;
    const at=locate(span.id,span.quote,typeof span.offset==='number'?span.offset:undefined);
    if (at===undefined) return;
    if (comparison || span.offset!=null) span.offset=at;
    if (comparison || span.length!=null) span.length=span.quote.length;
  }
  for (const candidate of candidates) if (object(candidate)) {
    if (object(candidate.admission)) {
      trim(candidate.admission,'layer');
      trim(candidate.admission,'attribution');
    }
    if (Array.isArray(candidate.evidence)) candidate.evidence.forEach(position);
  }
  if (Array.isArray(value.coverage)) for (const row of value.coverage) if (object(row)) {
    trim(row,'key');
    trim(row,'state');
    if (Array.isArray(row.contextRefs)) row.contextRefs=[...new Set(row.contextRefs)];
    if (!object(row.question) || !Array.isArray(row.question.evidence)) continue;
    const spans=row.question.evidence;
    spans.forEach(position);
    if (row.key!==undefined || row.state!=='needs_owner_input' || !spans.length) continue;
    const matches=members.filter(m=>spans.every(span=>{
      if (!object(span) || span.id!==m.id || typeof span.quote!=='string') return false;
      const quote=span.quote;
      const pages=windows(m.id);
      const at=span.offset??locate(m.id,quote);
      return typeof at==='number' && at>=m.offset && at+quote.length<=m.offset+m.length &&
        pages.some(p=>inside(at,quote.length,p) && p.text.slice(at-p.start,at-p.start+quote.length)===quote);
    }));
    if (matches.length===1) row.key=matches[0].key;
  }
  const normalized=JSON.stringify(value);
  return restoreMemoryCoverageKeys(normalized===initial?answer:normalized,task);
}
