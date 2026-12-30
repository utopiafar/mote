import {z} from 'zod';
import {Temporal} from '@js-temporal/polyfill';
import type {MemoryRepairScope} from '@mote/agent';
import {CODING_MEMORY_CONTRACT} from './memory-schema.js';
import {isUtf16Boundary,isWellFormedUtf16} from './unicode-slice.js';

/** Host-owned authority/envelope keys retained for strict assistant-card schemas.
 * Memory and semantic schemas strip extra host keys silently and overwrite them with host authority. */
export const HOST_AUTHORITY_KEYS=new Set([
  'scopeRefs','reviewReceipt','reviewRunId','staleReason','fingerprint','version',
  'strategy','integration','correction','supersededBy','supersededAt',
  'createdAt','updatedAt','model','runId','skillVersion','tier',
  'capacity','saturated','citationIds','draft','targetId','requestId',
  'grant','permission','permissions','authority',
]);

/** Wrap a Zod object schema in strip mode so harmless extra/host-owned model keys
 * are silently discarded while optionally rejecting misplaced semantic keys. */
export function withAuthorityKeyGuard<T extends z.ZodRawShape>(
  schema:z.ZodObject<T>,
  extraForbidden:readonly string[]=[],
){
  const stripped=schema.strip();
  const shapeKeys=new Set(Object.keys(schema.shape));
  const forbidden=new Set(extraForbidden.filter(key=>!shapeKeys.has(key)));
  if(!forbidden.size)return stripped;
  return z.any().superRefine((raw,ctx)=>{
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return;
    const bad=Object.keys(raw).filter(key=>forbidden.has(key));
    if(bad.length){
      ctx.addIssue({
        code:z.ZodIssueCode.unrecognized_keys,
        keys:bad,
        message:`Unexpected keys: ${bad.join(', ')}`,
      });
    }
  }).pipe(stripped);
}

const rfc3339DatetimeSchema=z.string().datetime({offset:true});
const DATE_ONLY_PATTERN=/^(\d{4}-\d{2}-\d{2})$/;
const LOCAL_DATETIME_PATTERN=/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i;

function resolveValidTimeZone(timeZone?:string):string {
  if(!timeZone||timeZone==='UTC'||timeZone==='Z')return 'UTC';
  try{new Intl.DateTimeFormat('en-US',{timeZone});return timeZone;}catch{return 'UTC';}
}

/** Tolerantly normalize model-authored validity/occurrence datetimes:
 * - Preserves valid RFC 3339 timestamps with offset/Z as-is.
 * - Expands YYYY-MM-DD and offsetless YYYY-MM-DD[T ]HH:mm(:ss) using `timeZone` (default UTC).
 * - Drops unparseable or fuzzy string dates (e.g. "2026-03", "unknown") to `undefined`
 *   instead of rejecting the entire extraction batch; non-strings still fail `invalid_type`. */
export function normalizeModelDatetime(value:unknown,timeZone='UTC'):unknown {
  if(value===undefined||value===null)return undefined;
  if(typeof value!=='string')return value;
  const trimmed=value.trim();
  if(!trimmed)return undefined;
  if(rfc3339DatetimeSchema.safeParse(trimmed).success)return trimmed;
  const dateOnly=DATE_ONLY_PATTERN.exec(trimmed);
  const localMatch=dateOnly?undefined:LOCAL_DATETIME_PATTERN.exec(trimmed);
  if(!dateOnly&&!localMatch)return undefined;
  const datePart=dateOnly?dateOnly[1]:localMatch![1];
  const timePart=dateOnly?'00:00:00':`${localMatch![2]}:${localMatch![3]??'00'}${localMatch![4]??''}`;
  const isoLocal=`${datePart}T${timePart}`;
  let plain:Temporal.PlainDateTime;
  try{
    plain=Temporal.PlainDateTime.from(isoLocal,{overflow:'reject'});
  }catch{
    return undefined;
  }
  const rawOffset=localMatch?.[5];
  if(rawOffset){
    const normalizedOffset=rawOffset.toUpperCase()==='Z'
      ?'Z'
      :rawOffset.includes(':')
        ?rawOffset
        :`${rawOffset.slice(0,3)}:${rawOffset.slice(3)}`;
    const candidate=`${isoLocal}${normalizedOffset}`;
    return rfc3339DatetimeSchema.safeParse(candidate).success?candidate:undefined;
  }
  const tz=resolveValidTimeZone(timeZone);
  if(tz==='UTC'){
    const candidate=`${isoLocal}Z`;
    return rfc3339DatetimeSchema.safeParse(candidate).success?candidate:undefined;
  }
  try{
    const zoned=plain.toZonedDateTime(tz);
    const candidate=`${isoLocal}${zoned.offset}`;
    return rfc3339DatetimeSchema.safeParse(candidate).success?candidate:undefined;
  }catch{
    const candidate=`${isoLocal}Z`;
    return rfc3339DatetimeSchema.safeParse(candidate).success?candidate:undefined;
  }
}

export function tolerantModelDatetimeSchema(timeZone='UTC'){
  return z.preprocess(value=>normalizeModelDatetime(value,timeZone),rfc3339DatetimeSchema.optional());
}

/** Tolerantly normalize a memory's independent semantic `eventTime` (decoupled
 * from `validFrom`/`validUntil` claim validity). Preserves partial precision
 * (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`) instead of silently dropping fuzzy dates. */
export function normalizeModelEventTime(value:unknown,timeZone='UTC'):unknown {
  if(value===undefined||value===null)return undefined;
  const parsePart=(raw:unknown):{iso:string;precision:'instant'|'day'|'month'|'year'}|undefined=>{
    if(typeof raw!=='string')return undefined;
    const trimmed=raw.trim();
    if(!trimmed)return undefined;
    if(/^\d{4}$/.test(trimmed)){
      const y=Number(trimmed);
      return y>=1900&&y<=2100?{iso:`${trimmed}-07-01T12:00:00.000Z`,precision:'year'}:undefined;
    }
    if(/^\d{4}-\d{2}$/.test(trimmed)){
      const m=Number(trimmed.slice(5,7));
      return m>=1&&m<=12?{iso:`${trimmed}-15T12:00:00.000Z`,precision:'month'}:undefined;
    }
    if(/^\d{4}-\d{2}-\d{2}$/.test(trimmed)){
      const normalized=normalizeModelDatetime(trimmed,timeZone);
      return typeof normalized==='string'?{iso:normalized,precision:'day'}:undefined;
    }
    const normalized=normalizeModelDatetime(trimmed,timeZone);
    return typeof normalized==='string'?{iso:normalized,precision:'instant'}:undefined;
  };
  if(typeof value==='string'){
    const parsed=parsePart(value);
    return parsed?{start:parsed.iso,precision:parsed.precision,basis:'occurred'}:undefined;
  }
  if(typeof value!=='object'||Array.isArray(value))return value;
  const obj=value as Record<string,unknown>;
  const start=parsePart(obj.start);
  if(!start)return undefined;
  const endRaw=obj.end!==undefined&&obj.end!==null?parsePart(obj.end):undefined;
  const end=endRaw&&Date.parse(endRaw.iso)>=Date.parse(start.iso)?endRaw:undefined;
  const precision=(typeof obj.precision==='string'&&['instant','day','month','year','range'].includes(obj.precision))
    ?obj.precision
    :(end&&end.iso!==start.iso?'range':start.precision);
  const basis=(typeof obj.basis==='string'&&['occurred','recorded','inferred'].includes(obj.basis))?obj.basis:'occurred';
  return {start:start.iso,...(end?{end:end.iso}:{}),precision,basis};
}

export function tolerantModelEventTimeSchema(timeZone='UTC'){
  return z.preprocess(value=>normalizeModelEventTime(value,timeZone),z.object({
    start:rfc3339DatetimeSchema,
    end:rfc3339DatetimeSchema.optional(),
    precision:z.enum(['instant','day','month','year','range']).default('instant'),
    basis:z.enum(['occurred','recorded','inferred']).default('occurred'),
  }).strict().optional());
}
const MEMORY_SCHEMA_FEEDBACK='Every candidate needs admission (layer observation|memory, reason, scope, attribution user|third_party|observed|inferred) and exact evidence quotes. Consolidated candidates must be layer memory and include only relatedMemoryIds actually used from supplied cards. Empty output is valid.';
export const validationFeedback={
  coverage:'Work-package coverage rows use target anchors (T01, T02, ...) or listed member keys, with state checked, no_candidates, needs_context, needs_owner_input (with question), or incomplete (with reason). Omitted targets are derived automatically from verified candidate quotes; report explicit rows for needs_context, needs_owner_input, or incomplete.',
  json:'Return one valid JSON object with a memories array following the host output contract. Do not put Markdown fences or prose around that JSON.',
  schema:MEMORY_SCHEMA_FEEDBACK+' Each object requires string title, string statement, string uncertainty, and evidence entries (host segment anchors {"anchor":"S01"} or {id, quote}; omit offset and length by default). '+CODING_MEMORY_CONTRACT,
  coding_contract:CODING_MEMORY_CONTRACT,
  coding_scope:'The supplied originals lack a resolved host project identity. Keep the supported coding claim, but use coding.scope=session for limited/unresolved applicability, name the evidenced project in coding.applicability prose, and do not invent scopeRefs or repository/session identities.',
  citations:'Use complete supporting evidence UUIDs (or host anchors [S01]) in inline citations and declare those same IDs in evidenceIds. Every declared ID must have been retrieved in this same supplied scope.',
  scope:'Use only original evidence IDs and exact text segments supplied for this batch. Do not introduce other records, derived memories, or evidence outside the supplied ranges.',
  quote:'A quote did not exactly match the original text at its declared offset, or had no unique match. Copy an exact substring from the supplied original segment. Prefer omitting offset so the host resolves a unique exact match within the supplied ranges; never guess an offset. When supplied, offsets must be absolute UTF-16 offsets. If length is supplied, it must equal quote.length in UTF-16 code units.',
  quote_evidence_undeclared:'The evidence entry ID is not in this candidate’s evidenceIds. Use only this candidate’s declared, retrieved evidence.',
  quote_length_mismatch:'The declared length differs from quote.length in UTF-16 code units. Omit length; the host computes it.',
  quote_offset_mismatch:'The quote does not match at the declared absolute UTF-16 offset. Omit offset for unique exact matching, or use the correct absolute UTF-16 offset. Never paraphrase the quote.',
  quote_not_found:'The quote is not an exact substring of the original evidence. Copy from the supplied original, not from your previous answer. Preserve whitespace, newlines and the exact Unicode punctuation: curly double quotation marks U+201C/U+201D, curly single quotation marks U+2018/U+2019 and ASCII U+0022/U+0027 are different characters. JSON escaping must decode back to the original characters; it must not replace them. Use separate short exact evidence entries for disjoint supporting passages, even from one ID, rather than retyping a long intervening passage. Keep every substantive claim supported.',
  quote_ambiguous:'The quote matches multiple authorized positions. Use a host segment anchor ({"anchor":"S01"}) or a longer unique exact quote.',
  quote_range:'Keep the entire quote within one supplied range and use an absolute UTF-16 offset in the full original text. Copy whole Unicode characters, including both units of each surrogate pair.',
  missing_quote:'When supplying evidence spans, include an exact matching quote for every ID in evidenceIds.',
  image_evidence:'Visual evidence requires this run\'s successfully delivered original-image pixels. Use the exact authorized original-image anchor id and image:{originalSha256,viewId} from that delivery, without a quote or text offsets. A locator, interpretation, metadata-only response, draft, or another run\'s view is not pixel proof. Read the necessary authorized image, retain exact OCR quotes for text targets, or report incomplete when required original proof is unavailable.',
} as const;
export type MemoryOutputValidationCode=keyof typeof validationFeedback;

/** Cross-field rules have no Zod issue. Use the host rule in both the receipt and the model correction. */
export const candidateSchemaRules={
  missing_admission_or_evidence:'Admission and exact evidence are required. Supply the missing field from the authorized originals.',
  standing_observation:'Standing context requires selected memory. Omit contextPriority for an observation.',
  episode_lineage:'Episode cannot declare consolidation lineage. Omit relatedMemoryIds for an episode.',
  reversed_validity:'Memory validity dates are reversed. Use an evidenced start before the end, or omit unsupported validity dates.',
  invalid_datetime:'Timestamps must be full RFC 3339 datetimes with a timezone offset (e.g. 2026-03-15T08:30:00+08:00 or 2026-03-15T08:30:00Z). Never use date-only strings or omit the timezone offset; if the evidence gives only a date, month, or year, keep that time in the statement and omit validFrom/validUntil.',
  invalid_shared_kind:'Only principles and preferences can be shared. Use the evidenced project or session scope for other coding kinds.',
} as const;

/** Content-free locations and measurements, safe for ordinary diagnostics. Indices are zero-based. */
export type MemoryCoverageLinkChange={rowIndex:number;action:'add'|'remove';candidateIndex:number};
type QuoteIssueCode='quote_length_mismatch'|'quote_offset_mismatch'|'quote_not_found'|'quote_ambiguous'|'quote_range';
export type MemoryQuoteIssue={candidateIndex:number;spanIndex:number;code:QuoteIssueCode};
export type MemorySchemaIssue={fieldPath:string;problem:string;candidateIndex?:number};
export type MemoryValidationDetails={
  workContract?:'range-evaluation@1';candidateIndex?:number;spanIndex?:number;evidenceId?:string;
  declaredOffset?:number;declaredLength?:number;quoteLength?:number;sourceLength?:number;authorizedMatches?:number;
  maxItems?:number;fieldPath?:string;problem?:string;
  coverageLinks?:MemoryCoverageLinkChange[];omittedCoverageLinks?:number;quoteIssues?:MemoryQuoteIssue[];omittedQuoteIssues?:number;
  schemaIssues?:MemorySchemaIssue[];omittedSchemaIssues?:number;
  additionalIssues?:{path:string;problem:string}[];omittedAdditionalIssues?:number;
};

const CANONICAL_PUNCTUATION:Record<string,string>={
  '\u201c':'"','\u201d':'"','\u2018':"'",'\u2019':"'",
  '\uff1a':':','\uff0c':',','\uff1b':';','\uff08':'(','\uff09':')','\uff01':'!','\uff1f':'?',
};
const isHorizontalSpace=(ch:string)=>ch===' '||ch==='\t'||ch==='\u00a0'||ch==='\u3000';

/** Map harmless serialization differences (CRLF, horizontal whitespace runs,
 * curly quotes, NBSP, full-width CJK/ASCII punctuation drift) to canonical
 * ASCII while tracking exact UTF-16 start/end code-unit offsets in the original text. */
function canonicalizeWithUtf16Map(value:string):{text:string;starts:number[];ends:number[]} {
  let out='';
  const starts:number[]=[],ends:number[]=[];
  for(let i=0;i<value.length;i++){
    const ch=value[i];
    if(ch==='\r'&&value[i+1]==='\n'){out+='\n';starts.push(i);ends.push(i+2);i++;continue;}
    if(ch==='\r'){out+='\n';starts.push(i);ends.push(i+1);continue;}
    if(isHorizontalSpace(ch)){
      const start=i;
      while(i+1<value.length&&isHorizontalSpace(value[i+1]))i++;
      out+=' ';starts.push(start);ends.push(i+1);continue;
    }
    const mapped=CANONICAL_PUNCTUATION[ch];
    if(mapped!==undefined){out+=mapped;starts.push(i);ends.push(i+1);continue;}
    out+=ch;starts.push(i);ends.push(i+1);
  }
  return {text:out,starts,ends};
}

/** A quote without an offset must occur at exactly one authorized UTF-16 position.
 * Fast-path checks verbatim UTF-16 substring; fallback canonicalizes only harmless
 * quote/newline/whitespace/punctuation drift and always returns the verbatim slice from `text`. */
export function locateMemoryQuote(text:string,quote:string,offset:number|undefined,length:number,ranges:readonly {offset:number;length:number}[]):
  {offset:number;length:number;quote:string}|{code:QuoteIssueCode;message:string;authorizedMatches?:number;matchOffsets?:number[]} {
  if(length!==quote.length)return {code:'quote_length_mismatch',message:'Memory quote length differs from its UTF-16 length'};
  const invalidBoundary={code:'quote_range' as const,message:'Memory quote must contain complete Unicode characters'};
  if(!quote.length||!isWellFormedUtf16(quote))return invalidBoundary;
  const verified=(start:number,end:number)=>{
    if(!isUtf16Boundary(text,start)||!isUtf16Boundary(text,end))return invalidBoundary;
    const original=text.slice(start,end);
    return isWellFormedUtf16(original)?{offset:start,length:end-start,quote:original}:invalidBoundary;
  };
  if(offset===undefined){
    const positions=new Set<number>();
    for(const range of ranges){
      for(let at=text.indexOf(quote,range.offset);at>=0&&at+length<=range.offset+range.length;at=text.indexOf(quote,at+1)){
        positions.add(at);
        if(positions.size>=4)break;
      }
      if(positions.size>=4)break;
    }
    if(positions.size>1){
      const offsets=[...positions].sort((a,b)=>a-b).slice(0,3);
      return {code:'quote_ambiguous',message:'Memory quote matches multiple authorized positions',authorizedMatches:positions.size,matchOffsets:offsets};
    }
    if(positions.size===1){
      const matched=[...positions][0];
      return verified(matched,matched+length);
    }
    // Lossless canonical fallback for curly/straight quotes, CRLF, whitespace
    // runs and full-width/ASCII punctuation drift strictly inside authorized
    // ranges; persisted quote remains verbatim original.
    // Run before checking unauthorized exact occurrences so unauthorized text
    // cannot mask a unique authorized canonical match.
    const canonicalQuote=canonicalizeWithUtf16Map(quote).text;
    if(canonicalQuote.length){
      const canonicalMatches=new Map<string,{offset:number;length:number}>();
      for(const range of ranges){
        const slice=text.slice(range.offset,range.offset+range.length);
        const mapped=canonicalizeWithUtf16Map(slice);
        for(let at=mapped.text.indexOf(canonicalQuote);at>=0;at=mapped.text.indexOf(canonicalQuote,at+1)){
          const origStart=range.offset+mapped.starts[at];
          const origEnd=range.offset+mapped.ends[at+canonicalQuote.length-1];
          const origLen=origEnd-origStart;
          canonicalMatches.set(`${origStart}:${origLen}`,{offset:origStart,length:origLen});
          if(canonicalMatches.size>=4)break;
        }
        if(canonicalMatches.size>=4)break;
      }
      if(canonicalMatches.size>1){
        const offsets=[...new Set([...canonicalMatches.values()].map(m=>m.offset))].sort((a,b)=>a-b).slice(0,3);
        return {code:'quote_ambiguous',message:'Memory quote matches multiple authorized positions',authorizedMatches:canonicalMatches.size,matchOffsets:offsets};
      }
      if(canonicalMatches.size===1){
        const match=[...canonicalMatches.values()][0];
        return verified(match.offset,match.offset+match.length);
      }
    }
    return {code:text.includes(quote)?'quote_range':'quote_not_found',message:'Memory quote has no exact match within the supplied segment',authorizedMatches:0};
  }
  if(!isUtf16Boundary(text,offset))return invalidBoundary;
  if(text.slice(offset,offset+length)!==quote){
    if(text.includes(quote))return {code:'quote_offset_mismatch',message:'Memory quote does not match original evidence at the declared offset'};
    // When an explicit offset points at the start of a canonical-drift match inside
    // an authorized range, recover the verbatim slice at that exact offset.
    const canonicalQuote=canonicalizeWithUtf16Map(quote).text;
    if(canonicalQuote.length){
      for(const range of ranges){
        if(offset<range.offset||offset>=range.offset+range.length)continue;
        const tail=text.slice(offset,range.offset+range.length);
        const mapped=canonicalizeWithUtf16Map(tail);
        if(mapped.text.startsWith(canonicalQuote)){
          const origEnd=offset+mapped.ends[canonicalQuote.length-1];
          return verified(offset,origEnd);
        }
      }
    }
    return {code:'quote_not_found',message:'Memory quote is not an exact substring of original evidence'};
  }
  if(!ranges.some(range=>range.offset<=offset&&offset+length<=range.offset+range.length))return {code:'quote_range',message:'Memory quote is outside the supplied segment'};
  return verified(offset,offset+length);
}

/** Schema-owned locations only; never echo arbitrary keys, bad values or model text. */
const fields=new Set('memories domain relations admission layer reason scope attribution relatedMemoryIds coding kind applicability validation eventTime start end precision validFrom validUntil title statement uncertainty evidenceIds evidence id offset length quote citationIds coverage key state candidateIndexes contextRefs question prompt choices label answer capacity saturated memoryId fingerprint version summary memoryCandidates workRecords requirements constraints decisions results openItems artifactRefs events occurredAt actor status basis sourceTime ref actionCues cards commitments recordingItems activities action cardId relatedCardIds body reminderReason feed category subject gist matterId codingNextStep request workEvidenceIndex evidenceIndex commitmentId direction changes dueText caveat progress update'.split(' '));
export function validationLocation(path:(string|number)[]){return path.every(key=>typeof key==='number'?Number.isSafeInteger(key)&&key>=0:fields.has(key))?path.reduce<string>((value,key)=>typeof key==='number'?value+'['+key+']':value+(value?'.':'')+key,''):'unrecognized_field';}
const candidateEvidenceLimitGuidance='Revise the reported candidate together with every coverage row that references this candidate. Keep a sufficient set of exact original evidence within the limit and make the statement, evidenceIds, evidence entries and outer citations agree. Remove its candidate index from targets that no longer have exact verified support. Preserve other supported links and unrelated candidates. Keep a row for every target with an accurate assessment state. A fully inspected target with no selected candidates can use no_candidates. An unassessed target requires incomplete.';
function candidateEvidenceLimitAffectsCoverage(code:MemoryOutputValidationCode,details:MemoryValidationDetails){
 return code==='schema'&&details.workContract==='range-evaluation@1'&&details.problem==='too_big'&&details.maxItems!==undefined&&
  /^memories\[\d+\]\.(?:evidenceIds|evidence)$/.test(details.fieldPath??'');
}
export function memoryValidationInstruction(code:MemoryOutputValidationCode,details:MemoryValidationDetails,complete=true){
 if(code==='scope'&&details.problem==='ambiguous_attribution')return 'Separate independent facts as neutral observations. Ambiguous or quoted speech cannot establish an owner claim, instruction or relationship. A tentative speaker match requires an inferred observation with exact quotes from independent, relevant primary originals, narrow scope and explicit uncertainty both in the statement and uncertainty field. Omit unsupported matches and keep conflicting accounts neutral.'+(complete?' Return the complete corrected result.':'');
 if(details.quoteIssues?.length){
  const locations=details.quoteIssues.map(issue=>'memories['+issue.candidateIndex+'].evidence['+issue.spanIndex+'] ('+issue.code+')');
  const guidance=[...new Set(details.quoteIssues.map(issue=>issue.code))].map(issue=>validationFeedback[issue]).join(' ');
  const omitted=details.omittedQuoteIssues?' Check the remaining quotes as well ('+details.omittedQuoteIssues+' additional errors).':'';
  return 'Correct the following exact quote entries together. '+locations.join(', ')+'.'+omitted+' '+guidance+(complete?' Return the complete corrected object with all required fields and target keys.':'');
 }
 if(code==='schema'&&details.schemaIssues?.length){
  const locations=details.schemaIssues.map(issue=>issue.fieldPath+' ('+issue.problem+')');
  const ruleGuidance=[...new Set(details.schemaIssues.flatMap(issue=>Object.hasOwn(candidateSchemaRules,issue.problem)?[candidateSchemaRules[issue.problem as keyof typeof candidateSchemaRules] as string]:[]))];
  const hasUncoveredProblem=details.schemaIssues.some(issue=>!Object.hasOwn(candidateSchemaRules,issue.problem));
  const guidance=[...ruleGuidance,...(hasUncoveredProblem?[MEMORY_SCHEMA_FEEDBACK]:[])].join(' ');
  // A paired evidenceIds/evidence overflow still needs the cross-row repair
  // and the concrete array ceiling from the primary validation issue.
  const coverage=candidateEvidenceLimitAffectsCoverage(code,details)?
    ' '+candidateEvidenceLimitGuidance+' Use at most '+details.maxItems+' entries per evidence list.':'';
  const omitted=details.omittedSchemaIssues?' Check the remaining fields as well ('+details.omittedSchemaIssues+' additional errors).':'';
  return 'Correct the following schema fields together: '+locations.join(', ')+'.'+omitted+' '+guidance+coverage+(complete?' Return the complete corrected object; preserve all required fields and exact target keys.':'')+' Do not repair an evidence ID by guessing.';
 }
 if(code==='coverage'&&details.coverageLinks?.length){
  const changes=details.coverageLinks.map(link=>'coverage['+link.rowIndex+'] '+link.action+' candidate '+link.candidateIndex).join(', ');
  const omitted=details.omittedCoverageLinks?' Check the remaining rows against their original support as well ('+details.omittedCoverageLinks+' additional incorrect links).':'';
  return 'Correct these zero-based candidateIndexes together: '+changes+'.'+omitted+' Preserve the target keys, exact candidate evidence and other supported links. Reassess each affected row after editing its links: checked requires a supported candidate, no_candidates requires a fully inspected target with no selected candidates, and an unassessed target needs incomplete with its reason.'+(complete?' Return the complete corrected object.':'');
 }
 const candidateRule=code==='schema'&&details.problem&&Object.hasOwn(candidateSchemaRules,details.problem)
  ?candidateSchemaRules[details.problem as keyof typeof candidateSchemaRules]:undefined;
 const feedback=candidateRule??(candidateEvidenceLimitAffectsCoverage(code,details)?
  candidateEvidenceLimitGuidance:
 code==='coverage'&&details.problem==='unsupported_candidate_for_target'?
  'The reported candidate lacks verified original evidence within this target range. Remove the reported index from this row and preserve its exact target key and other supported links. A fully inspected target with no selected candidates can use no_candidates. An unassessed target requires incomplete.':
 code==='coverage'&&details.problem==='missing_candidate_for_supporting_target'?
  'This coverage row omits a candidate whose verified evidence is within its target range. Add the reported candidate index to this row while preserving its exact target key and existing supported links. Keep the state consistent with the range-evaluation contract.':
 code==='schema'&&/^memories\[\d+\]\.admission(?:\.|$)/.test(details.fieldPath??'')?MEMORY_SCHEMA_FEEDBACK:
 details.workContract==='range-evaluation@1'&&(code==='coverage'||code==='schema')?
  'The range-evaluation@1 output is {memories:[...],coverage?:[{key:"T01"|member_key,state:checked|no_candidates|incomplete|needs_context|needs_owner_input,reason?,contextRefs?:[],question?}]}. Omitted targets default to checked/no_candidates from verified candidate evidence; report explicit coverage entries for incomplete (with concrete reason), needs_context, or needs_owner_input (with question). Preserve valid target anchors/keys, candidate ownership and the owner-question contract. '+MEMORY_SCHEMA_FEEDBACK+' '+CODING_MEMORY_CONTRACT:code==='scope'&&details.problem==='missing_target_support'?'Every candidate needs an exact supporting quote wholly within a listed target range. Successfully read context may explain or complete a target claim, but a context-only claim cannot become an independent candidate. Remove that candidate or provide genuine target support; do not invent a target quote.':validationFeedback[code]);
 return feedback+(details.fieldPath?' Host field: '+details.fieldPath+'.':'')+(details.problem?' Host issue: '+details.problem+'.':'')+(details.maxItems===undefined?'':' Use at most '+details.maxItems+' entries in this field.')+(details.candidateIndex===undefined?'':' Candidate index: '+details.candidateIndex+'.')+(details.spanIndex===undefined?'':' Evidence entry index: '+details.spanIndex+'.')+(complete?' Return the complete corrected object; preserve all required fields and exact target keys.':'')+' Do not repair an evidence ID by guessing.';
}

/** Only a host-owned existing row or exact quote can be repaired in isolation.
 * An identity change or a missing/cross-row contract goes through full validation. */
export function memoryRepairScope(code:MemoryOutputValidationCode,details:MemoryValidationDetails):MemoryRepairScope|undefined {
 const quotes=details.quoteIssues;
 if(quotes?.length){
  const index=quotes[0].candidateIndex;
  if(details.omittedQuoteIssues||quotes.some(issue=>issue.candidateIndex!==index))return;
  return {section:'memories',index,feedback:memoryValidationInstruction(code,details,false)};
 }
 // A scoped patch can replace only one existing row in the previous answer.
 const links=details.coverageLinks;
 if(details.omittedCoverageLinks||links?.some(link=>link.rowIndex!==links[0].rowIndex))return;
  // Changing the candidate's evidence can invalidate several target links.
  if(candidateEvidenceLimitAffectsCoverage(code,details))return;
  const feedback=()=>memoryValidationInstruction(code,details,false);
  if(['quote_not_found','quote_ambiguous','quote_length_mismatch','quote_offset_mismatch','quote_range'].includes(code)&&
    details.candidateIndex!==undefined&&details.spanIndex!==undefined){
    return {section:'memories',index:details.candidateIndex,spanIndex:details.spanIndex,feedback:feedback()};
  }
  if(code==='schema'){
    const schemaIssues=details.schemaIssues;
    if(schemaIssues?.length){
      const indices=new Set(schemaIssues.map(issue=>issue.candidateIndex));
      const onlyIndex=indices.size===1?[...indices][0]:undefined;
      if(details.omittedSchemaIssues||onlyIndex===undefined)return;
      if(schemaIssues.some(issue=>issue.problem==='too_big'&&/^memories\[\d+\]\.(?:evidenceIds|evidence)$/.test(issue.fieldPath)&&details.workContract==='range-evaluation@1'))return;
      return {section:'memories',index:onlyIndex,feedback:feedback()};
    }
    const member=details.fieldPath?.match(/^memories\[(\d+)\](?:\.|\[)/);
    if(member)return {section:'memories',index:Number(member[1]),feedback:feedback()};
  }
  if(code==='coverage'&&!['duplicate_target_key','unknown_target_key'].includes(details.problem??'')){
    const row=details.fieldPath?.match(/^coverage\[(\d+)\]\./);
    if(row)return {section:'coverage',index:Number(row[1]),feedback:feedback()};
  }
  if(code==='scope'&&details.problem==='missing_target_support'&&details.candidateIndex!==undefined){
    return {section:'memories',index:details.candidateIndex,feedback:feedback()};
  }
}

export function validationProblem(issue:{code:string;validation?:unknown;received?:unknown;params?:Record<string,unknown>}){
 if(issue.code==='custom'&&issue.params?.problem==='invalid_declaration')return 'invalid_declaration';
 return issue.code==='invalid_string'&&issue.validation==='uuid'?'invalid_uuid':issue.code==='invalid_string'&&issue.validation==='datetime'?'invalid_datetime':issue.code==='invalid_string'&&issue.validation==='regex'?'invalid_pattern':issue.code==='invalid_type'&&issue.received==='undefined'?'missing_required_field':issue.code;
}

/** Use schema paths and numeric indexes only. A semantic error belongs to
 * the whole candidate, since its statement and admission must agree. */
export function memoryIssueLocations(code:MemoryOutputValidationCode,d:MemoryValidationDetails):{path:string;problem:string}[]{
 if(d.schemaIssues?.length)return d.schemaIssues.map(i=>({path:i.fieldPath,problem:i.problem}));
 if(d.quoteIssues?.length)return d.quoteIssues.map(i=>({path:'memories['+i.candidateIndex+'].evidence['+i.spanIndex+']',problem:i.code}));
 if(d.coverageLinks?.length)return d.coverageLinks.map(i=>({path:'coverage['+i.rowIndex+']',problem:d.problem??code}));
 if(d.fieldPath)return [{path:d.fieldPath,problem:d.problem??code}];
 if(d.candidateIndex===undefined)return [];
 const path='memories['+d.candidateIndex+']'+(d.spanIndex===undefined?'':'.evidence['+d.spanIndex+']');
 return [{path,problem:d.problem??code}];
}

/** Additive multi-slot contract. Legacy validators still see the original
 * single-row scope and complete-answer guidance. */
export function memoryFieldRepair(code:MemoryOutputValidationCode,d:MemoryValidationDetails,overflow:readonly {path:string;problem:string}[]=[]):MemoryRepairScope|undefined {
 if(candidateEvidenceLimitAffectsCoverage(code,d))return;
 const all=[...memoryIssueLocations(code,d),...(d.additionalIssues??[]),...overflow];
 const paths=new Map<string,string>(),questionSpans:Record<string,number[]>={};
 if(d.fieldPath?.endsWith('.question')&&d.spanIndex!==undefined)questionSpans[d.fieldPath]=[d.spanIndex];
 for(const {path,problem} of all){
   const proof=/^(coverage\[\d+\]\.question)\.evidence\[(\d+)\]$/.exec(path);
   if(proof)(questionSpans[proof[1]]??=[]).push(Number(proof[2]));
   const target=proof?.[1]??path.replace(/(\.evidence\[\d+\])\.(?:quote|offset|length)$/,'$1')
     .replace(/^(coverage\[\d+\])\.candidateIndexes(?:\[\d+\])?$/,'$1');
   paths.set(target,problem);
 }
 const issues=[...paths].slice(0,32).map(([path,problem])=>({path,problem}));
 const omitted=paths.size-issues.length;
 const semantic=[...paths].flatMap(([path,problem])=>/^memories\[\d+\]$/.test(path)&&
   (problem==='ambiguous_attribution'||problem==='missing_target_support')?[{path,problem}]:[]);
 if(!issues.length)return;
 if(!d.additionalIssues?.length&&issues.length===1&&memoryRepairScope(code,d)?.spanIndex!==undefined)return;
 if([...paths.keys()].some(path=>!(/^(?:memories\[\d+\](?:\.(?:title|statement|uncertainty|domain|kind|eventTime|validFrom|validUntil|contextPriority|admission(?:\.(?:layer|attribution|scope|reason))?|evidence(?:\[\d+\])?))?|coverage\[\d+\](?:\.(?:key|state|reason|contextRefs|question|candidateIndexes))?)$/.test(path))))return;
 const feedback=issues.map(i=>i.path+' ('+i.problem+
   (questionSpans[i.path]?', evidence indexes '+questionSpans[i.path].join(', '):'')+')').join(', ')+'. '+
   (omitted?String(omitted)+' further issues. Return a complete correction of all affected locations, preserving all unrelated fields. ':'')+
   (issues.some(i=>i.path.endsWith('.contextRefs'))?'Use at most eight distinct references. Preserve every necessary dependency. Do not truncate a list to fit. ':'')+
   memoryValidationInstruction(code,d,false)+
   (d.additionalIssues?.some(i=>i.problem.startsWith('quote_'))?' '+validationFeedback.quote:'')+
   (d.additionalIssues?.some(i=>i.problem==='ambiguous_attribution')?' Preserve unsupported speaker associations as neutral observations only.':'');
 return {section:'fields',targets:issues.map(i=>i.path),feedback,
  ...(omitted?{fullTargets:[...paths.keys()]}:{}),...(semantic.length?{semantic}:{}),
  ...(code==='coverage'&&(d.problem==='unsupported_candidate_for_target'||d.problem==='missing_candidate_for_supporting_target')?{coverageLinks:true}:{}),
  ...(Object.keys(questionSpans).length?{questionSpans}:{})};
}
