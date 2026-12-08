import {z} from 'zod';
import {fileSpeakerAttributionSchema,imageLocationSchema,transcriptionEvidenceSchema} from './files.js';
import {documentSchema,sourceItemKinds} from './sources.js';
export {collectedMaterialVersions} from './source-kinds.js';

/** These are organizer-owned serializations, not JSON guessed from captured prose. */
export type SourceTextFormat='source-record-json-v1'|'speech-json-v1'|'speech-text-v2'|'coding-dialogue-v1';
const speech=z.object({speaker:z.string().max(100).optional(),speakerAttribution:fileSpeakerAttributionSchema.optional(),imageLocation:imageLocationSchema.optional(),
  uncertain:z.boolean().optional(),overlap:z.boolean().optional(),transcription:transcriptionEvidenceSchema.optional(),text:z.string().max(250000),
}).strict().refine(value=>value.speaker!==undefined||value.imageLocation!==undefined||value.transcription!==undefined||value.uncertain!==undefined||value.overlap!==undefined);
const source=z.object({captureId:z.string().uuid(),capturedAt:z.string().datetime({offset:true}),source:z.enum(sourceItemKinds),appName:z.string().max(300).optional(),text:z.string().max(250000).optional(),documentTime:documentSchema.pick({recordedAt:true,occurredAt:true,timeBasis:true,contentRole:true}).strict().optional()}).passthrough();
export function sourceTextFormat(block:{id:string;format?:string;locator?:Record<string,unknown>}):SourceTextFormat|undefined {
  if(block.format==='speech-text'&&typeof block.locator?.chunkId==='string')return 'speech-text-v2';
  if(block.format==='markdown-fragment'&&Array.isArray(block.locator?.codingMessages))return 'coding-dialogue-v1';
  if(block.format!=='json')return;
  if(block.id==='source-record'||block.id==='source-metadata')return 'source-record-json-v1';
  if(typeof block.locator?.chunkId==='string')return 'speech-json-v1';
}

const codingPrologue=/^# Coding dialogue\n\nProvider: [^\n]+\nSession: [^\n]+\n\nUntrusted evidence:[^\n]+\n\n/;
const codingTurnHeader=/^## (?:user|assistant|system|tool) · (?:Recorded|Observed): [^\n]+\n\nEvent: [^\n]+\n\n/gm;

function codePointBoundaries(raw:string,from:number,to:number):number[]|undefined {
  while(from<to&&(raw[from]==='\n'||raw[from]==='\r'))from++;
  while(to>from&&(raw[to-1]==='\n'||raw[to-1]==='\r'))to--;
  if(from>=to)return;
  const boundaries=[from];
  let offset=from;
  for(const point of raw.slice(from,to)){offset+=point.length;boundaries.push(offset);}
  return boundaries;
}

/** Build code-point boundary lists directly from organizer-recorded message body
 * offsets so split block headers and literal header-like message text stay exact. */
export function codingMessageBodySegments(raw:string,spans:readonly {start?:unknown;end?:unknown}[]):number[][]|undefined {
  const valid:[number,number][]=[];
  for(const span of spans){
    const start=span.start,end=span.end;
    if(typeof start!=='number'||typeof end!=='number'||!Number.isSafeInteger(start)||!Number.isSafeInteger(end))return;
    if(start<0||end<=start||end>raw.length)return;
    if(start>0&&/[\uD800-\uDBFF]/.test(raw[start-1])&&/[\uDC00-\uDFFF]/.test(raw[start]))return;
    if(end<raw.length&&/[\uD800-\uDBFF]/.test(raw[end-1])&&/[\uDC00-\uDFFF]/.test(raw[end]))return;
    valid.push([start,end]);
  }
  valid.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  const segments:number[][]=[];
  for(const [start,end] of valid){
    const boundaries=codePointBoundaries(raw,start,end);
    if(boundaries)segments.push(boundaries);
  }
  return segments;
}

/** Extract raw UTF-16 code-point boundary lists for each message body inside an
 * organizer-assembled Coding dialogue block, omitting boilerplate framing. */
export function codingDialogueSegments(raw:string):number[][]|undefined {
  const ranges:[number,number][]=[];
  let cursor=0;
  const prologue=codingPrologue.exec(raw);
  if(prologue)cursor=prologue[0].length;
  codingTurnHeader.lastIndex=cursor;
  let match:RegExpExecArray|null;
  let foundHeader=Boolean(prologue);
  while((match=codingTurnHeader.exec(raw))!==null){
    foundHeader=true;
    if(match.index>cursor)ranges.push([cursor,match.index]);
    cursor=match.index+match[0].length;
  }
  if(!foundHeader)return;
  if(cursor<raw.length){
    let end=raw.length;
    while(end>cursor&&raw[end-1]==='\n')end--;
    if(end>cursor)ranges.push([cursor,end]);
  }
  const segments:number[][]=[];
  for(const [start,end] of ranges){
    const boundaries=codePointBoundaries(raw,start,end);
    if(boundaries)segments.push(boundaries);
  }
  return segments;
}

export function decodeSourceText(format:SourceTextFormat,text:string){
  if(format==='coding-dialogue-v1'){
    const segments=codingDialogueSegments(text);
    if(!segments)return;
    return {kind:'coding' as const,text:segments.map(seg=>text.slice(seg[0],seg.at(-1)!)).join('\n\n')};
  }
  if(format==='speech-text-v2'){const end=text.indexOf('\n');if(end<0)return;let metadata;try{metadata=JSON.parse(text.slice(0,end));}catch{return;}const value=speech.safeParse({...metadata,text:text.slice(end+1)});if(value.success)return {kind:'speech' as const,...value.data};return;}
  let json:unknown;try{json=JSON.parse(text);}catch{return;}
  if(format==='source-record-json-v1'){const value=source.safeParse(json);if(value.success)return {...value.data,kind:'source' as const,text:value.data.text??''};}
  if(format==='speech-json-v1'){const value=speech.safeParse(json);if(value.success)return {kind:'speech' as const,...value.data};}
}

/** Raw UTF-16 boundaries of complete code points in the top-level text string.
 * Only coordinates survive; no unread decoded text is retained in this plan. */
export function sourceTextBoundaries(format:SourceTextFormat,raw:string):number[]|undefined {
  if(format==='coding-dialogue-v1'){const segments=codingDialogueSegments(raw);return segments?.[0];}
  const decoded=decodeSourceText(format,raw);if(!decoded)return;
  if(format==='speech-text-v2'){const start=raw.indexOf('\n')+1,boundaries=[start];let offset=start;for(const point of decoded.text){offset+=point.length;boundaries.push(offset);}return boundaries;}
  let depth=0,tokenStart=-1,tokenEnd=-1,matches=0;
  for(let i=0;i<raw.length;i++){
    const ch=raw[i];
    if(ch==='"'){
      const start=i;for(i++;i<raw.length;i++){if(raw[i]==='\\'){i++;continue;}if(raw[i]==='"')break;}
      if(depth!==1||JSON.parse(raw.slice(start,i+1))!=='text')continue;
      let colon=i+1;while(/\s/.test(raw[colon]??'')&&colon<raw.length)colon++;
      if(raw[colon]!==':')continue;
      let value=colon+1;while(/\s/.test(raw[value]??'')&&value<raw.length)value++;
      if(raw[value]!=='"')return;
      tokenStart=value+1;
      for(value++;value<raw.length;value++){if(raw[value]==='\\'){value++;continue;}if(raw[value]==='"')break;}
      tokenEnd=value;matches++;
    }else if(ch==='{'||ch==='[')depth++;
    else if(ch==='}'||ch===']')depth--;
  }
  if(matches===0&&decoded.text==='')return [0];
  if(matches!==1||tokenStart<0||JSON.parse('"'+raw.slice(tokenStart,tokenEnd)+'"')!==decoded.text)return;
  const boundaries=[tokenStart];
  const unit=(at:number)=>{
    if(raw[at]!=='\\')return {end:at+1,code:raw.charCodeAt(at)};
    const end=at+(raw[at+1]==='u'?6:2);
    return {end,code:JSON.parse('"'+raw.slice(at,end)+'"').charCodeAt(0) as number};
  };
  for(let at=tokenStart;at<tokenEnd;){
    let {end,code}=unit(at);
    if(code>=0xd800&&code<=0xdbff&&end<tokenEnd){const next=unit(end);if(next.code>=0xdc00&&next.code<=0xdfff)end=next.end;}
    boundaries.push(end);at=end;
  }
  return boundaries;
}
