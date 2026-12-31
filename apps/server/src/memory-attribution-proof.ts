import {memorySpeakerLabel as label} from '@mote/agent';
import {fileEvidenceSchema,type CaptureRecord} from '@mote/shared';
import type {MemoryStore} from './memory.js';
import {hasConfirmedPassage} from './owner-questions.js';

type Span={id:string;quote?:string;offset?:number;length?:number;contentRole?:string;fileEvidence?:unknown};
type Claim={
  admission:{layer:string;attribution:string;scope?:string};statement:string;uncertainty?:string;
  contextPriority?:string;relations?:unknown[];relatedMemoryIds?:readonly unknown[];evidence:Span[];
};
const normalized=(value:string)=>value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu,' ').trim();
const primary=(record:CaptureRecord)=>!record.metadata?.memoryCorrection&&record.provenance?.layer!=='reference'&&
  record.provenance?.document?.contentRole!=='summary';
const origin=(record:CaptureRecord)=>record.provenance?.uri?.split('#')[0]??record.id;
const quoted=/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|(?<!\p{L})'[^'\n]*'(?!\p{L})/gu;
const firstPerson=/^\s*(?:I\b|我)/iu;
export const outsideQuotations=(text:string,placeholder=' ')=>text.replace(quoted,placeholder);

// Only after an explicit self-identification by position. The label locates
// the turn, it never supplies the identity. Require the whole utterance.
export function isSingleSpeakerTurn(text:string,offset:number,quote:string){
  // The entire prefix must be one label, with at most a modifier or an ID.
  // Searching for a label near the quote can skip an earlier speaker's words.
  const header=text.slice(0,offset).trim();
  const match=/^(?:\[(.+)\]|\((.+)\)|(.+)[：:])$/u.exec(header);
  if(!match)return false;
  const name=(match[1]??match[2]??match[3]).trim();
  return /^\p{L}[\p{L}\d]*(?:(?:[ \t]+|[_-])[\p{L}\d]+)?$/u.test(name)&&label.test(header)&&
    !label.test(quote)&&!/[：:\r\n\u2028\u2029]/u.test(quote)&&text.slice(offset).trimEnd()===quote;
}

// File chunks carry timed speech metadata. The organizer projects the same
// provenance onto transcript blocks even when speaker metadata occupies a
// separate line. Neither a label nor ownership of the file identifies a voice.
function speechChunk(value:unknown){
  if(!value)return false;
  const file=fileEvidenceSchema.safeParse(value).data;
  return Boolean(file&&(file.speaker||file.startMs!==undefined||file.transcription));
}

// Resolve the enclosing assertion before inspecting any proposed operand.
// A user turn alone does not attribute an embedded quotation to the owner.
type TurnBounds={start:number;end:number};
function legacyUserTurn(record:CaptureRecord){
  const doc=record.provenance?.document,text=record.ocrText;
  if(doc?.coding?.role!=='transcript'||doc.codingMessages?.length)return;
  // Older organizer blocks have one recorded header and no span table.
  const header=/^## user · Recorded: (\d{4}-\d\d-\d\dT[\d:.+-]+Z?)\n\n/.exec(text);
  if(header&&Number.isFinite(Date.parse(header[1]))&&!/\n## /.test(text))return {start:header[0].length,end:text.length};
}

function userTurnOperand(text:string,turn:TurnBounds,start:number,end:number,open:number,operand:string,configuration:boolean){
  const {start:bodyStart,end:bodyEnd}=turn;
  if(start<bodyStart||end>bodyEnd||text.slice(bodyStart,start).trim()||!/^[\s.!。！]*$/u.test(text.slice(end,bodyEnd)))return false;
  if(sentences(text.slice(bodyStart,bodyEnd)).filter(part=>part.trim()).length!==1)return false;
  const term=operand.slice(1,-1);
  if(!/^[\p{L}\p{N}_-]{1,64}$/u.test(term)||firstPerson.test(term))return false;
  // Only an unqualified imperative can establish intent on its own.
  const head=/^(?:(步骤|配置|设置|step|configuration)\s*[:：]\s*)?(?:使用|选择|启用|设为|切换到|use|select|enable|set to)$/iu.exec(text.slice(bodyStart,open).trim());
  if(!head)return false;
  const tail=text.slice(open+operand.length,bodyEnd).trim().replace(/[.!。！]$/u,'').trimEnd();
  if(!tail)return true;
  if(!configuration||!head[1])return false;
  const [modifier,...properties]=tail.split(/[,，]/u);
  // A scoped configuration needs an independent affirmative assignment.
  // A relative limit must name a dimension of the selected setting.
  // Free-form prohibitions can negate the entire command.
  if(!properties.length)return false;
  if(modifier.trim()){
    const clause=/^(?:\((.+)\)|（(.+)）)$/u.exec(modifier.trim());
    const limit=clause&&/^(?:不要|禁止|请勿|不得)[升降](\p{Script=Han}+)$/u.exec(clause[1]??clause[2]);
    if(!limit||limit[1]===term||!term.includes(limit[1]))return false;
  }
  return properties.every(part=>/^[\p{L}\p{N}_-]{1,32}\s+(?:保持|维持|设为|设置为|切换到|set to |keep )[\p{L}\p{N}_-]{1,32}$/iu.test(part.trim()));
}

function ambiguous(record:CaptureRecord&{fileEvidence?:unknown},span:Span,usage?:'narrative'|'configuration'){
  // An observed page label cannot verify the owner of a first-person claim.
  if(record.browserOrigin||record.provenance?.providerMeta?.browser)return true;
  const doc=record.provenance?.document;
  if(speechChunk(record.fileEvidence))return true;
  if(doc?.contentRole==='transcript'&&!doc.coding){
    // An annotated narrative may support scoped observations about the
    // events it describes. An annotation never verifies a speaker.
    if(usage!=='narrative'||!record.attributionContext?.itemAnnotations?.some(item=>item.note)||
      record.provenance?.uri?.includes('#chunk:'))return true;
  }
  const {ocrText:text}=record,quote=span.quote;
  if(!quote)return false;
  const start=span.offset;
  if(start===undefined||start<0||text.slice(start,start+quote.length)!==quote)return true;
  const end=start+quote.length;
  const turns=doc?.codingMessages?.filter(t=>t.start<end&&t.end>start);
  if(doc?.codingMessages?.length&&(turns?.length!==1||turns[0].speaker!=='user'))return true;
  const turn=doc?.coding?turns?.[0]??legacyUserTurn(record):undefined;
  // Legacy plain text can contain a whole turn across several sentences.
  if(label.test(text.slice(text.lastIndexOf('\n\n',start)+1,end)))return true;
  for(const match of text.matchAll(quoted)){
    const open=match.index,close=open+match[0].length;
    if(open>=(turn?.end??end))break;
    if(close<=(turn?.start??start))continue;
    // Cropping just before or after a quotation cannot remove it from
    // the assertion. Leave independent sentences outside the span alone.
    if(open>=end||close<=start){
      const between=open>=end?text.slice(end-1,open):text.slice(close,start+1);
      if(sentences(between).length===1)return true;
      continue;
    }
    // A complete embedded title leaves the author's own assertion outside
    // the delimiters. A quote taken from inside it never gains that authority.
    if(open<=start||close>end)return true;
    if(turn&&userTurnOperand(text,turn,start,end,open,match[0],usage==='configuration'))continue;
    if(record.attributionContext?.ownerRelation!=='owner')return true;
    // A selected first-person fragment cannot override the original speaker.
    const prefix=text.slice(turn?.start??start,open).trim();
    if(!firstPerson.test(quote.slice(0,open-start)))return true;
    if(!firstPerson.test(prefix)||/[:：]$/u.test(prefix)||firstPerson.test(match[0].slice(1)))return true;
  }
  return false;
}

async function declared(store:MemoryStore,record:CaptureRecord,span:Span){
  const ref=origin(record),quote=span.quote;
  if(!quote||!ref.startsWith('material:')||span.offset===undefined||record.ocrText.slice(span.offset,span.offset+quote.length)!==quote)return false;
  const note=record.attributionContext?.itemAnnotations?.find(entry=>entry.targetId===record.provenance?.externalId)?.note;
  return Boolean(note&&await hasConfirmedPassage(store.store,{id:'mote.memory-owner-question',version:'1'},ref,note,
    {id:span.id,offset:span.offset,quote},record.ocrText));
}

/** A model proposal cannot turn ambiguous original speech into an owner's
 * obligation by removing the link to a tentative person card. */
export async function unresolvedOwnerSpeech(store:MemoryStore,spans:readonly Span[],originals?:Map<string,CaptureRecord>){
  if(!spans.length)return false;
  const records=originals??new Map((await store.readCurrentEvidence([...new Set(spans.map(s=>s.id))])).map(r=>[r.id,r]));
  for(const span of spans){
    const record=records.get(span.id);
    if(!record||ambiguous(record,span)&&!await declared(store,record,span))return true;
  }
  return false;
}

// The model proposes the association. These terms can only veto it. Keep
// short proper names and ignore inline citations when comparing passages.
function anchors(text:string){
  const terms=text.replace(/\[[\da-f-]{36}\]/giu,'').normalize('NFKC').match(/[\p{Script=Han}]+|[\p{L}\d]+/gu)??[];
  const result=new Set<string>();
  for(const word of terms){
    const term=word.toLowerCase();
    if(/^\p{Script=Han}/u.test(term)){
      for(let i=1;i<term.length;i++)result.add(term.slice(i-1,i+1));
    }else if((term.length>=4||term.length>=2&&/[\p{Lu}\d]/u.test(word))&&
      !/^(?:the|from|that|this|they|with|have|been|will|their|there|were|what|said|speaker|participant)$/u.test(term))result.add(term);
  }
  return result;
}
const sentences=(text:string)=>text.split(/[.!?\n。！？；;]/u);
const clauses=(sentence:string)=>sentence.split(/[,，]/u);
const overlap=(terms:Set<string>,other:Set<string>)=>[...terms].filter(term=>other.has(term));
const tentativeLanguage=/(?:\b(?:may (?:be|have)|might|could|possibly|possible|uncertain|tentative|perhaps|likely|unknown|unconfirmed|unverified|unclear)\b|可能|推测|疑似|或许|尚未确认|无法确定|不确定)/iu;

// Separate what was reported from the identity supplied by the independent
// account. The latter must be present in the proposed match itself. Sharing
// only event words with the card is never evidence of an identity assertion.
function association(claim:Claim,utterance:Span){
  const event=anchors(utterance.quote!);
  const accounts=claim.evidence.filter(e=>e.id!==utterance.id&&e.quote);
  const peers=new Map<string,Set<string>>();
  for(const account of accounts){
    const terms=peers.get(account.id)??new Set<string>();
    for(const term of anchors(account.quote!))terms.add(term);
    peers.set(account.id,terms);
  }
  // Adding a citation cannot introduce a new proposed identity. A term
  // unique to one of several accounts is not a shared identifier.
  const sources=[...peers.values()];
  const identity=new Set([...anchors(claim.statement)].filter(term=>
    !event.has(term)&&sources.length>0&&sources.every(terms=>terms.has(term))));
  const scope=anchors(claim.admission.scope??'');
  for(const term of event)scope.delete(term);
  const names=(terms:Set<string>)=>overlap(identity,terms).length>0;
  const reports=(terms:Set<string>)=>overlap(event,terms).length>=2;
  const qualified=(clause:string)=>{
    const hedge=tentativeLanguage.exec(clause);
    if(!hedge)return false;
    const before=anchors(clause.slice(0,hedge.index));
    return !(names(before)&&reports(before));
  };
  return {identity,scope,names,reports,qualified};
}
type Association=ReturnType<typeof association>;

// Restrict this guard to an exposed speaker inference. Older plain Material
// anchors lack a contentRole. A first-person quote then locates the reported
// event for qualification only, never establishes owner identity.
function reportedPassages(claim:Claim){
  const timed=claim.evidence.filter(e=>e.quote&&(e.contentRole==='transcript'||speechChunk(e.fileEvidence)));
  return timed.length?timed:claim.evidence.filter(e=>e.quote&&firstPerson.test(e.quote));
}
export function overstatesAttribution(claim:Claim,answer:string,question:string){
  return reportedPassages(claim).some(utterance=>overstatesMatch(association(claim,utterance),answer,question));
}
function overstatesMatch(match:Association,answer:string,question:string){
  if(!match.identity.size)return false;
  const askedAboutEvent=match.reports(anchors(question));
  for(const sentence of sentences(answer)){
    for(const clause of clauses(sentence)){
      if(!match.names(anchors(clause)))continue;
      if(!match.qualified(clause))return true;
      // A scoped introduction can precede the identity clause. A narrow
      // event question can also supply the referent of a short answer.
      const terms=anchors(sentence);
      const shortReply=askedAboutEvent&&[...terms].every(term=>match.identity.has(term));
      if(match.scope.size&&!overlap(match.scope,terms).length&&!match.reports(terms)&&!shortReply)return true;
    }
  }
  return false;
}

// A correction of a speaker match need not suppress the event itself.
// Never exempt an observation that repeats the disputed identification.
export function reportsEventOnly(prior:Claim,utterance:Span,candidate:{statement:string;title:string},quote:string){
  if(!reportedPassages(prior).some(span=>span.id===utterance.id&&span.offset===utterance.offset))return false;
  const match=association(prior,utterance);
  return match.identity.size>0&&overlap(anchors(quote),anchors(candidate.statement)).length>=2&&
    !match.names(anchors(candidate.title+' '+candidate.statement));
}

// Use the same local binding test for cited text and additional delivered
// pages. A name in one account and the event in another sentence cannot
// corroborate each other. Unrelated pages supply no evidence either way.
function accountRelation(match:Association,text:string){
  let subject=false,event=false,support=false;
  for(const clause of sentences(text).flatMap(clauses)){
    const terms=anchors(clause),names=match.names(terms),reports=match.reports(terms);
    subject||=names;
    event||=reports;
    if(!names||!reports)continue;
    if(/\b(?:not|never)\b|n['’]t\b|[未没不]/iu.test(clause))return 'conflict';
    support=true;
  }
  if(support)return 'support';
  return subject&&event?'conflict':'unresolved';
}

export async function personalProofIssue(store:MemoryStore,claim:Claim,records:Map<string,CaptureRecord>,
  delivered:readonly {id:string;offset:number;length:number}[]=[],challengedId?:string){
  const {attribution,layer}=claim.admission;
  const ids=[...new Set(claim.evidence.map(e=>e.id))];
  if(ids.some(id=>!records.has(id)))return 'Original evidence is unavailable.';
  // A scoped inference about events in a narrative need not identify a
  // speaker. Explicit turns, questions and owner claims still need proof.
  const narrative=layer==='observation'&&attribution==='inferred'&&Boolean(claim.uncertainty?.trim())&&
    !claim.contextPriority&&!claim.relations?.length;
  const configuration=layer==='memory'&&attribution==='user'&&claim.admission.scope?.trim()&&
    !claim.contextPriority&&!claim.relations?.length&&!claim.relatedMemoryIds?.length;
  const usage=narrative?'narrative':configuration?'configuration':undefined;
  const targets=challengedId?[challengedId]:ids.filter(id=>claim.evidence.some(span=>span.id===id&&ambiguous(records.get(id)!,span,usage)));
  if(!targets.length)return;
  const unsafe='Ambiguous or quoted speech cannot establish an owner claim, instruction or relationship. Preserve the independent facts as neutral observations.';
  if(claim.relations?.length||claim.contextPriority)return unsafe;
  if(attribution==='user')return await unresolvedOwnerSpeech(store,claim.evidence,records)?unsafe:undefined;
  if(attribution!=='inferred')return;
  if(layer!=='observation')return unsafe;
  const insufficient='A possible speaker match requires a qualified statement, scope, explicit uncertainty and relevant independent primary quotations. Preserve conflicting accounts neutrally or omit the inference.';
  if(!claim.uncertainty?.trim()||!claim.admission.scope?.trim()||ids.length<2)return insufficient;
  // A Material anchor can have a less specific role than its underlying
  // capture. Consult provenance locally, never add these parents to a grant.
  const parents=await store.dependenciesByEvidence(ids);
  const ancestors=await store.readEvidence([...new Set([...parents.values()].flat().filter(id=>!records.has(id)))],{metadataOnly:true});
  if(ancestors.some(record=>!primary(record))||ids.some(id=>!primary(records.get(id)!)))return insufficient;
  const additional=[...new Set(delivered.map(range=>range.id).filter(id=>!records.has(id)))];
  const pages=new Map(records);
  if(additional.length)for(const page of await store.readCurrentEvidence(additional))pages.set(page.id,page);
  for(const id of targets){
    const target=records.get(id);
    if(!target)return insufficient;
    const spans=claim.evidence.filter(span=>span.id===id&&span.quote);
    const roots=new Set(parents.get(id));
    const peers=claim.evidence.filter(span=>span.id!==id&&span.quote);
    const matches=spans.map(span=>association(claim,span));
    const assertions=sentences(claim.statement).flatMap(clauses);
    if(!matches.some(match=>assertions.some(clause=>match.names(anchors(clause))&&match.qualified(clause))))return insufficient;
    if(!roots.size||!peers.length||!peers.every(peer=>{
      const record=records.get(peer.id)!;
      if(origin(record)===origin(target)||!parents.get(peer.id)?.every(key=>!roots.has(key)))return false;
      const left=normalized(target.ocrText),right=normalized(record.ocrText);
      if(left.includes(right)||right.includes(left)||left.includes(normalized(peer.quote!)))return false;
      return spans.some((span,i)=>!right.includes(normalized(span.quote!))&&accountRelation(matches[i],peer.quote!)==='support');
    }))return insufficient;
    // Check the actual delivered intervals, including the rest of a cited
    // page. Selecting a favorable excerpt cannot hide a conflicting account.
    for(const range of delivered){
      if(range.id===id)continue;
      const page=pages.get(range.id)?.ocrText.slice(range.offset,range.offset+range.length);
      if(!page||matches.some(match=>accountRelation(match,page)==='conflict'))return insufficient;
    }
  }
}
