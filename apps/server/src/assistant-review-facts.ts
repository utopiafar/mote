import type {CaptureRecord} from '@mote/shared';
import {Temporal} from '@js-temporal/polyfill';
import {directCalendarClaim} from './chat-calendar-answer.js';
import {materialId} from './materials.js';
import {outsideQuotations} from './memory-attribution-proof.js';

/** A reviewed passage is a source, never an Action receipt. These checks
 * can withhold prose. Only the positive proofs below can change state. */
type Passage={id:string;quote:string;offset?:number};

function clauses(text:string){
 return text.normalize('NFKC').split(/[。!?\n,;]+|\.(?:\s+|$)/u).map(part=>part.trim()).filter(Boolean);
}
// A read can start after a negation or inside a quotation. Only count
// statements complete in both the delivered text and its original.
export function readStatements(original:string,passages:readonly string[]){
 if(!passages.length)return [];
 const read=new Set(passages.flatMap(clauses));
 return clauses(outsideQuotations(original)).filter(part=>read.has(part));
}
// A delivery report can establish progress in an owner's note, never in
// assistant-authored prose. Otherwise bind completion to the operation.
const deliveryReport=/^我(?:[今昨前]天|刚刚)?已(?:经)?把([\p{L}\d]{2,80})(\p{Script=Han})给(\p{Script=Han}{2,12})了[。！]?$/u;
const operation=/发送|发给|发出|寄出|转交|提交|报名|预订|支付|联系|取消|办妥|建好|收到/gu;
function externalResult(clause:string){
 if(deliveryReport.test(clause)||directCalendarClaim(clause))return true;
 if(/(?:^|\b(?:i|we|was|were|have|has|been) |['’]ve )(?:(?:already|successfully) )?(?:sent|emailed|submitted|delivered|registered|booked|paid|scheduled|cancell?ed)\b/iu.test(clause))return true;
 for(const verb of clause.matchAll(operation)){
  const start=verb.index,end=start+verb[0].length;
  const before=clause.slice(Math.max(0,start-4),start);
  if(/(?:已经?|成功)(?:由我|[为替帮给][你您])?$/u.test(before)||/^(?:成功|了|完毕)/u.test(clause.slice(end,end+2))||
    /(?:我|[为替帮给][你您])$/u.test(before)&&clause.endsWith('了'))return true;
 }
 return false;
}

// Bind the time to the deadline field. A time elsewhere in a checklist
// (such as when to check a deadline) doesn't assert a cutoff.
function cutoff(text:string){
 const compact=text.replace(/\s+/gu,'');
 const field=/截止(?:日期|时间)?[为是到至:]?((?:\d|[今明后][天日晚]|[本下这]?(?:周|星期)).*)$/u.exec(compact);
 if(field)return {subject:compact.slice(0,field.index),limit:field[1]!};
}

const sentenceBoundary=/(?<=[。！？])|(?<=[.!?])\s+|\n+/u;

/** Only an explicit calendar date can keep an old quoted deadline live.
 * Resolve a day in the owner's zone, without rolling invalid dates forward. */
function reviewDeadline(text:string,timeZone:string,selected?:string){
 const date=/(?<!\d)(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/u.exec(text);
 if(!date)return;
 try{
  const day=Temporal.PlainDate.from({year:+date[1]!,month:+date[2]!,day:+date[3]!},{overflow:'reject'});
  // Never turn an unparsed clock or offset into a date-only deadline.
  const prefix=text.slice(0,date.index),before=/(?:^|\s)(\d{1,2}:\S+)\s+(?:on\s+)?$/iu.exec(prefix);
  let tail=text.slice(date.index+date[0].length).trimEnd().replace(/(?:之前|前|截止|到期)?[.。!！]?$/u,'').trimEnd();
  // Even a zero offset or fractional part must be present in the selected timestamp.
  if(selected&&!selected.includes((before?.[0].trimStart()??'')+date[0]+tail))return;
  if(before){
   if(tail)return;
   tail='T'+before[1];
  }else if(/\d[:：]\d|\d\s*(?:[点时]|[ap]\.?m\b)/iu.test(prefix))return;
  if(!tail)return day.add({days:1}).toZonedDateTime(timeZone).epochMilliseconds;
  const clock=/^(?:T|\s+)(\d{1,2})(:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(Z|[+-]\d{2}:\d{2})?$/iu.exec(tail);
  if(!clock)return;
  const time=Temporal.PlainTime.from(clock[1]!.padStart(2,'0')+clock[2]);
  const zone=clock[3]?.toUpperCase()==='Z'?'UTC':clock[3]??timeZone;
  return day.toPlainDateTime(time).toZonedDateTime(zone,{disambiguation:'reject'}).epochMilliseconds;
 }catch{return;}
}

export function futureReviewDate(text:string|undefined,now:number,timeZone='UTC',quote?:string){
 if(!text)return false;
 const at=reviewDeadline(text,timeZone);
 if(at===undefined||!(at>now))return false;
 if(quote===undefined)return true;
 const cited=quote.split(sentenceBoundary).filter(part=>part.includes(text));
 return cited.length>0&&cited.every(part=>reviewDeadline(part,timeZone,text)===at);
}

/** A statement can be verbatim and still be out of date. Only edit display
 * prose, never the original quote or evidence offsets. */
export function historicalReviewText(text:string,now:number,timeZone?:string,keepPlan=false){
 const keep=(part:string)=>{
  if(/\b(?:urgent(?:ly)?|immediately|overdue|asap|today|tonight|tomorrow|yesterday|this (?:week|month)|next (?:week|month))\b|立刻|马上|尽快|紧急|逾期|[今明后昨][天日晚]|[本下这](?:周|星期)/iu.test(part))return false;
  if(/\b(?:expires?|expired|expiring|due|deadline|by (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4}|\d{1,2}:\d{2}))\b|截止|过期|失效|到期/iu.test(part))
   return futureReviewDate(part,now,timeZone);
  return true;
 };
 return text.split(sentenceBoundary).flatMap(part=>{
  if(keep(part))return [part];
  if(!keepPlan)return [];
  // Restore the untimed clause in place, before any following sentence.
  const cutoff=part.search(/\s+by\s+(?:\d{4}[-/.年]|\d{1,2}:\d{2})/iu);
  if(cutoff<=0)return [];
  const clause=part.slice(0,cutoff);
  return keep(clause)?[clause+(part.match(/[.!?。！？]$/u)?.[0]??'')]:[];
 }).join(' ').trim();
}
function supportedCutoff({subject,limit}:NonNullable<ReturnType<typeof cutoff>>,originals:ReadonlySet<string>){
 // A field can put the object before the verb. The original must give
 // the same instruction and limit together, not merely mention a date.
 const verb=subject.match(operation)?.at(-1);
 const instruction=verb&&subject.endsWith(verb)?verb+subject.slice(0,-verb.length):subject;
 for(const source of originals){
  const text=source.replace(/\s+/gu,'');
  if(/未|没|不|是否|打算/u.test(text))continue;
  const field=cutoff(text);
  if(field?.limit===limit&&field.subject.endsWith(subject))return true;
  if(instruction&&/要求|必须|需要/u.test(text)&&text.endsWith(limit+'前'+instruction))return true;
 }
 return false;
}

export function displayableReviewText(text:string,sources:readonly string[]=[]){
 let originals:Set<string>|undefined;
 return clauses(text).every(clause=>{
  // A question about an outcome is not a report. Still check any claim
  // preceding that question, e.g. a claim to have sent it.
  const statement=clause.split(/是否|\bwhether\b/iu,1)[0]!;
  const result=externalResult(statement);
  const deadline=cutoff(statement);
  const expiry=/(?:已经?|即将|就会|[今明后][天日晚]|(?:周|星期)[一二三四五六日天]|\d(?:点|日|:\d\d))\s*(?:截止|逾期|失效|到期)|\b(?:expires? (?:on|in|at|today|tonight|tomorrow)|due by|deadline is)\b/iu.test(statement);
  if(!result&&!deadline&&!expiry)return true;
  if(result&&/^(?:已|我)|由我|[帮替为][你您]|\b(?:I|we)\b/iu.test(clause))return false;
  originals??=new Set(sources.flatMap(source=>clauses(outsideQuotations(source))));
  if(originals.has(clause))return true;
  if(!result)return Boolean(deadline&&supportedCutoff(deadline,originals));
  // A passive restatement can omit a modifier but must preserve the
  // subject and the reported result together, without a polarity change.
  const passive=/^(the [\p{L} -]+) (?:was|were) ([\p{L}]+ed)$/iu.exec(clause);
  if(passive&&[...originals].some(part=>!/\b(?:not|never)\b/iu.test(part)&&(
   assertion(part)===passive[1]!.slice(4).toLowerCase()+' '+passive[2]!.toLowerCase()||
   part.startsWith(passive[1]!+' ')&&part.endsWith(' been '+passive[2]))))return true;
  return false;
 });
}

/** A narrow projection for standalone pending goals. No arbitrary summary
 * or surrounding memory text may accompany this extract. */
export function extractedGoal(source:string,title:string){
 if(source.includes(title))return title;
 // In a first-person promise, replace the indirect object pronoun by
 // its antecedent. Both arguments must come from the very same sentence.
 const match=/^我(?:已经|已)?(?:答应|承诺)(\p{Script=Han}{2,8})，[^，。！？]*?(把[^，。！？]+给)[他她]。?$/u.exec(source);
 const goal=match&&match[2]!+match[1]!;
 return goal===title?goal:undefined;
}

/** Independent owner report, not the model's status or summary. Require
 * a complete affirmative statement with the same object, verb and recipient
 * as an earlier promise. An ambiguous tense or participant stays open. */
export function ownerCompletion(statement:string,prior:readonly string[]){
 const sentence=statement.trim();
 const matching=prior.filter(source=>topic(source)===topic(sentence));
 // A resolved role is a state fact, independent of who made the change.
 const role=/^([A-Z][\p{L}-]*(?: [A-Z][\p{L}-]*)*) is the ([\p{L}-]+)[.!]?$/u.exec(unlabel(sentence));
 if(role)return matching.some(source=>{
  const request=/^(?:name|assign|select) an? ([\p{L}-]+)$/u.exec(assertion(source));
  return request&&request[1]===role[2]!.toLowerCase();
 });
 const match=deliveryReport.exec(unlabel(sentence));
 if(match){
  const object=match[1]!,verb=match[2]!,recipient=match[3]!;
  const delivery=object+verb+'给'+recipient;
  return matching.some(source=>{
   const action=unlabel(source).replace(/[。！]$/u,'').replace(/^我(?:已经|已)?(?:答应|承诺|会)(?:[今明后]天|[本下这]?周[一二三四五六日天]?)?前?/u,'');
   return action==='给'+recipient+verb+object||action===delivery||action==='把'+delivery;
  });
 }
 const english=/^I(?: have|['’]ve)? ([a-z]+)ed (the [\p{L}\d -]+) to ([\p{L} -]+)[.!]?$/iu.exec(unlabel(sentence));
 if(!english)return false;
 const [,verb,object,recipient]=english;
 const action=(verb+' '+object+' to '+recipient).toLowerCase();
 return matching.some(source=>assertion(source).replace(/^i(?: promised? to| will|['’]ll) /u,'')===action);
}

const heading=/^([\p{L}\d -]{1,64}):\s+/u;
function unlabel(quote:string){return quote.trim().replace(heading,'');}
// Only the document role can change between a request and a report.
// Preserve the complete project qualifier, including letters and numbers.
function topic(quote:string){
 return heading.exec(quote.trim())?.[1]?.replace(/(?:^|\s+)(?:requirement|draft|update)$/iu,'')||undefined;
}
function assertion(quote:string){
 return unlabel(quote).replace(/[.]$/u,'').toLowerCase();
}

// Bind a discrepancy to the owner's complete rule and an independent
// statement in the cited text. A quote can include surrounding lines.
export function reviewCondition(evidence:readonly Passage[]){
 if(!evidence.length||evidence.length>2)return;
 const lines=evidence.flatMap(({id,offset,quote})=>Array.from(quote.matchAll(/[^\r\n]+/gu),line=>
  ({id,offset:offset===undefined?undefined:offset+line.index,quote:line[0]})));
 if(evidence.length===1){
  for(const current of lines){
   const statement=assertion(current.quote);
   const pending=/^the ([\p{L}\d -]+) still (?:needs|requires) (?:an? )?(?:[\p{L}\d-]+ ){0,3}(?:decision|approval|confirmation)$/u.exec(statement)??
    /^([\p{Script=Han}\d]{2,32})(?:尚|仍)需(?:你|本人|负责人)(?:确认|审批|决定)[。！]?$/u.exec(statement);
   if(pending)return {current,requirement:undefined,subject:pending[1]};
  }
  return;
 }
 for(const current of lines){
  const negative=/^the ([\p{L}\d-]+) (?:is|remains) (?:still )?not ([\p{L}\d-]+)$/u.exec(assertion(current.quote))??
   /^([\p{Script=Han}\d]{2,16})(?:尚|仍)未(\p{Script=Han}{2,8})。?$/u.exec(assertion(current.quote));
  if(!negative)continue;
  const requirement=evidence.find(other=>{
   if(other.id===current.id||topic(other.quote)!==topic(current.quote))return false;
   const statement=assertion(other.quote);
   const rule=/^(?:each|every) [\p{L}\d-]+ (?:needs|requires) an? ([\p{L}\d-]+) ([\p{L}\d-]+)$/u.exec(statement);
   if(rule)return rule[1]===negative[2]&&rule[2]===negative[1];
   const required=/^(?:所有|每)[\p{Script=Han}\d]{1,24}(?:必须|需要)(\p{Script=Han}+)。?$/u.exec(statement);
   return required&&required[1]===negative[2]!+negative[1]!;
  });
  if(requirement)return {current,requirement,subject:negative[1]};
 }
}

// A complete statement may occupy just one line of a current revision.
// Do not crop a qualifier, quote someone else's example, or select an
// earlier status when the same subject is discussed again.
export function currentObservation(text:string,{current,subject}:NonNullable<ReturnType<typeof reviewCondition>>){
 const {quote,offset=text.indexOf(quote)}=current;
 if(offset<0||text.slice(offset,offset+quote.length)!==quote)return false;
 const before=text.slice(0,offset),after=text.slice(offset+quote.length);
 if(before.trim()&&!/[。.!！?？\n]\s*$/u.test(before))return false;
 if(after.trim()&&!/[。.!！]$/u.test(quote.trim())&&!/^\s*[\n。.!！]/u.test(after))return false;
 return outsideQuotations(text).includes(quote)&&!after.toLowerCase().includes(subject.toLowerCase());
}

// Material anchors intentionally omit provider metadata. Resolve the
// actual message member, never a metadata or attachment block.
export function originalMail(record:CaptureRecord,members:readonly CaptureRecord[]){
 return members.find(member=>{
  const source=member.provenance,mail=source?.document?.originalMetadata;
  if(member.source!=='message'||!source||source.layer==='derived'||source.layer==='reference'||
   typeof mail?.messageId!=='string'||!mail.messageId||typeof mail.from!=='string'||!mail.from.trim())return false;
  return member.id===record.id||record.appId==='mote.material'&&record.provenance?.sourceId===source.sourceId&&
   record.provenance.externalId===materialId(source.sourceId,source.externalId)&&
   /#source-record(?::\d+)?$/u.test(record.provenance.uri??'')&&member.ocrText.includes(record.ocrText);
 });
}
