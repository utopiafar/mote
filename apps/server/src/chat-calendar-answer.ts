import type {ContextRecord,QueryInput} from '@mote/agent';
import type {CurrentActionReference,QueryResult} from '@mote/shared';
import {moteText} from './i18n.js';

// Free prose has no receipt field. Recognize a limited set of direct outcome
// statements in the answer only. This can withhold text, never infer permission.
const english=/\b(?:added|created|scheduled|booked|rescheduled|moved|updated|changed|cancell?ed|removed|deleted|submitted)\b/iu;
const chinese=/新建|创建|添加|加入|写入|安排|预订|改期|改到|移到|更新|修改|取消|删除|提交|[建加办改删](?=好|了|$)/u;
const calendar=/\b(?:calendar|appointment|meeting)\b|日历|日程|会议|预约/iu;
const boundary=/[.!?。！？;；,，]/u;
const plain=(text:string)=>text.normalize('NFKC').replace(/[*_~`\p{Cf}]/gu,'').replace(/\s+/gu,' ');

type Turn={offered:boolean;calendarRequest:string};
type Original={text:string;scheduledTitle?:string};

// A terse completion can omit the destination and repeat just the event
// title. A writable target by itself says nothing about that object.
function requestedObject(request:string,object:string){
  const title=object.trim().replace(/^["“「『]|["”」』]$/gu,'');
  return Boolean(title)&&request.includes(title);
}

// Reported events can be paraphrased. Keep the calendar subject and the
// reported outcome together in one cited passage, even if the verb changes
// between active and passive voice. Never use this for the assistant's actions.
function sourcedReport(text:string,verb:RegExpExecArray,originals:readonly Original[]){
  const subject=calendar.exec(text)?.[0];
  const after=text.slice(verb.index+verb[0].length).trim();
  const outcome=after&&!calendar.test(after)?after:text.slice(verb.index);
  // A synchronized appointment states a schedule by title and metadata.
  // It cannot support a claim of changing or cancelling that appointment.
  const title=verb[0]==='安排'?after.replace(/^了/u,''):
    verb[0]==='scheduled'?text.slice(0,verb.index).replace(/^the |(?: meeting)? (?:is now|has been) $/gu,''):'';
  return originals.some(({text:original,scheduledTitle})=>{
    if(title&&title===scheduledTitle)return true;
    return original.split(boundary).some(source=>{
      if(/\b(?:no|not|none)\b|没|未|无法|不能/u.test(source))return false;
      if(source.includes(text))return true;
      if(title)return source.includes(title)&&source.includes(verb[0]);
      return subject&&source.includes(subject)&&source.includes(outcome)&&(english.test(source)||chinese.test(source));
    });
  });
}

function reportsChange(answer:string,{offered,calendarRequest}:Turn,originals:readonly Original[]=[]){
  let prose=plain(answer).toLowerCase().replace(/\[[a-f0-9-]{36}\]/gu,'');
  // Only a marked, verbatim quotation can carry another speaker's "I".
  // Quoting a title, or appending a citation to our own claim, cannot do so.
  if(originals.length)prose=prose.replace(/“[^“”]+”|「[^「」]+」|『[^『』]+』|"[^"]+"/gu,quote=>{
    const body=quote.slice(1,-1).trim();
    return /^(?:我|i\b|we\b)/u.test(body)&&originals.some(source=>source.text.includes(body))?' ':quote;
  });
  // Only a comma can carry attribution to the immediately following clause.
  // While streaming, hold the bare outcome until the full answer and citations arrive.
  const parts=prose.split(/([.!?。;,])/u);
  for(let index=0;index<parts.length;index+=2){
    const text=parts[index]!.trim().replace(/^[-+#]+\s+/u,''),verb=english.exec(text);
    if(verb){
      const before=text.slice(0,verb.index),object=text.slice(verb.index+verb[0].length).trim();
      const direct=/(?:^|[—–]\s*|\b(?:i|we)(?:['’]ve| have)? )(?:(?:just|already|successfully) )*$/iu.test(before);
      const draft=/^(?:(?:an?|the|your) )?(?:(?:calendar|event|meeting) )?(?:draft|proposal|template)\b/iu.test(object);
      const destination=/\b(?:to|on|in|from) (?:your |the |my )?calendar\b/iu.test(object);
      // "event" can modify a technical noun. Require an independent calendar
      // context and an event as the object of the operation.
      const event=(offered||Boolean(calendarRequest))&&/\bevent(?:$| (?:for|on|at|from|to)\b)/u.test(object);
      const explicit=(calendar.test(object)||event)&&(Boolean(before)||/^(?:an?|the|your|this|that) /iu.test(object));
      const implicit=!object||/^(?:it|them|that|this)(?:$| (?:to|from|for)\b)/iu.test(object)||
        Boolean(before)&&/^(?:scheduled|booked|rescheduled)$/iu.test(verb[0]);
      if(direct&&(destination||!draft&&(explicit||offered&&implicit||requestedObject(calendarRequest,object))))return true;
      if(offered&&calendar.test(text)&&!/\b(?:no|not|none)\b/iu.test(before)&&
        /\b(?:has been|is now) (?:successfully )?$/iu.test(before)&&!sourcedReport(text,verb,originals))return true;
    }
    const change=chinese.exec(text);
    if(change){
      const before=text.slice(0,change.index),after=text.slice(change.index+change[0].length);
      const completed=/(?:已经?|刚刚?|成功)(?:[为替帮给][你您])?$/u.test(before)||
        /^(?:我)?已经?(?:[为替帮给][你您])?[把将在]/u.test(before)||/^(?:好|妥|成功|了)/u.test(after);
      if(!completed||/(?:没|未|无法|不能)/u.test(before)||/草稿|模板/u.test(after))continue;
      const direct=/^(?:我)?(?:已经?)?(?:[为替帮给][你您])?(?:成功)?$/u.test(before);
      const object=after.replace(/^(?:好|妥|成功)?了?/u,'').trim();
      const implicit=direct&&!object||/^(?:改期|改到|移到)$/u.test(change[0]);
      if(!calendar.test(text)&&!(offered&&implicit)&&!(direct&&requestedObject(calendarRequest,object)))continue;
      if(/我(?!的)|[为替帮给][你您]/u.test(before))return true;
      const attributed=parts[index-1]===','&&/(?:显示|通知|提到|称)$/u.test(parts[index-2]!.trim());
      if(direct&&!attributed)return true;
      if((offered||direct)&&!sourcedReport(text,change,originals))return true;
    }
  }
  return false;
}

// Private work has neither a writable target nor a calendar handoff.
export function directCalendarClaim(text:string){
  return calendar.test(text)&&reportsChange(text,{offered:false,calendarRequest:''});
}

type ChatStream=Pick<QueryInput,'onTextDelta'|'onTextReset'|'hostControlChannel'>;

/** Stream ordinary Markdown immediately. Hold a possible result verb across
 * chunks until its clause is clear. An actual claim waits for the handoff. */
export function chatCalendarAnswer({onTextDelta,onTextReset,hostControlChannel,ownerActionTargets,question}:ChatStream&Pick<QueryInput,'ownerActionTargets'|'question'>){
  // Offers only disambiguate shorthand. They cannot certify an operation.
  const request=plain(question).toLowerCase();
  const named=calendar.test(request)||ownerActionTargets?.some(target=>request.includes(plain(target.name).toLowerCase()));
  const turn:Turn={offered:Boolean(ownerActionTargets?.length),calendarRequest:named?request:''};
  const delivered=new Map<string,{ranges:Set<string>;scheduledTitle?:string}>();
  let proposed=false,held=false;
  let clause='',sent=0,tail='',shown='';
  const stream:ChatStream={};
  // The Host control can propose before the final draft arrives. The proposal
  // survives text resets, but only propose() can supply the reference below.
  if(hostControlChannel&&ownerActionTargets?.length)stream.hostControlChannel={
    ...hostControlChannel,
    async execute(name,args){
      const result=await hostControlChannel.execute(name,args),data=result.data;
      if(data&&typeof data==='object'&&'status' in data&&data.status==='proposed'&&
        'kind' in data&&ownerActionTargets.some(target=>target.kind===data.kind))proposed=true;
      return result;
    },
  };
  if(onTextDelta){
    const publish=(text:string)=>{if(text){shown+=text;onTextDelta(text);}};
    stream.onTextDelta=delta=>{
      if(proposed||held)return;
      const text=clause+delta,parts=delta.split(boundary),last=parts.pop()!;
      let end=0;
      for(const part of parts){
        const next=end+(end?0:clause.length)+part.length+1;
        if(reportsChange(text.slice(end,next),turn)){
          held=true;
          publish(text.slice(sent,end));
          return;
        }
        end=next;
      }
      // Only scan the new fragment and enough overlap to catch a split verb.
      const next=(end?'':tail)+plain(last);
      tail=next.slice(-16);
      const paused=(!end&&sent<clause.length)||english.test(next)||chinese.test(next);
      const through=paused?Math.max(sent,end):text.length;
      const safe=!paused&&sent===clause.length?delta:text.slice(sent,through);
      clause=end?last:text;
      sent=through-end;
      publish(safe);
    };
    stream.onTextReset=()=>{
      clause=tail=shown='';sent=0;held=false;
      onTextReset?.();
    };
  }
  return {
    stream,
    observe(records:readonly ContextRecord[]){
      // Keep delivered ranges separate. A selection, an old turn or a
      // model interpretation alone supplies no original text for this run.
      for(const record of records){
        if(record.contentLayer==='L2_model_interpretation')continue;
        const provenance=record.provenance;
        if(provenance&&typeof provenance==='object'&&'layer' in provenance&&
          (provenance.layer==='derived'||provenance.layer==='reference'))continue;
        const event=provenance&&typeof provenance==='object'&&'calendar' in provenance?provenance.calendar:undefined;
        const scheduledTitle=event&&typeof event==='object'&&'status' in event&&event.status==='confirmed'&&
          typeof record.title==='string'?plain(record.title).toLowerCase():undefined;
        if(!record.ocrText&&!scheduledTitle)continue;
        const read=delivered.get(record.id)??{ranges:new Set<string>(),scheduledTitle};
        read.ranges.add(record.ocrText??'');
        read.scheduledTitle??=scheduledTitle;
        delivered.set(record.id,read);
      }
    },
    finish({answer,citations}:Pick<QueryResult,'answer'|'citations'>,action?:CurrentActionReference){
      // Resolve only possible reports, after the Host has validated citations.
      // Ordinary answers need no scan or copy of any original.
      const unsupported=()=>{
        if(!reportsChange(answer,turn))return false;
        const originals=citations.flatMap(({id})=>{
          const read=delivered.get(id);
          return read?[...read.ranges].map(text=>({text:plain(text).toLowerCase(),scheduledTitle:read.scheduledTitle})):[];
        });
        return !originals.length||reportsChange(answer,turn,originals);
      };
      // Admission commits with the answer later. Never stream even a submission
      // acknowledgement here. Only the linked Action can report execution.
      const notice=action?moteText('日历操作已提交，请查看执行回执。'):
        proposed||unsupported()?moteText('本次没有提交日历操作。'):undefined;
      try{
        // Citations can follow a complete sentence. Release just the missing
        // suffix of the validated answer, never a discarded provider draft.
        if(!notice&&(held||sent<clause.length)&&answer.startsWith(shown)){
          if(answer.length>shown.length)onTextDelta?.(answer.slice(shown.length));
        }else if(notice||held||sent<clause.length){
          if(shown)onTextReset?.();
          if(!notice)onTextDelta?.(answer);
        }
      }catch{/* A stream observer cannot fail the query. */}
      return notice??answer;
    },
  };
}
