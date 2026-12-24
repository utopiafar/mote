import {asyncFilter,asyncMap} from './async-collections.js';
import {createHash} from 'node:crypto';
import type {ContextRange,QueryInput} from '@mote/agent';
import type {Conversations,ConversationTurn} from './conversations.js';
import {combineDependencies} from './conversation-lineage.js';
import {combineSourceContextDependencies} from './source-context-lineage.js';
import {scopedHistoryTurns,type QueryScope} from './query-scope.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';

const prefix='/_conversation/';
type Args=ContextRange&{path?:string;query?:string};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const splitsPair=(value:string,index:number)=>index>0&&index<value.length&&/[\uD800-\uDBFF]/.test(value[index-1])&&/[\uDC00-\uDFFF]/.test(value[index]);
const excerpt=(value:string,length:number)=>{let end=Math.min(value.length,length);if(splitsPair(value,end))end--;return {text:value.slice(0,end),truncated:end<value.length};};

/** The existing catalog read transports dialogue navigation; it does not grant
 * access to originals. Only the active conversation and its established scope
 * can be read, and every disclosed turn is added to the existing history pin. */
export function conversationHistoryReader(deps:{store:Store;conversations:Pick<Conversations,'get'|'historyContext'|'assertHistoryContext'|'referenceAvailability'>;current:()=>QueryInput|undefined;assert:(input:QueryInput)=>void|Promise<void>;historyBeforeSeq:(workId:string)=>number|undefined}){
  const {store,conversations,current,assert}=deps;
  return async (args:Args)=>{
    if(!args.path?.startsWith(prefix))return undefined;
    const input=current(),conversation=input?.conversation,initial=conversation?.historyContext;
    if(!input||input.executionLane!=='interactive'||!conversation||!initial)throw new StoreError('Conversation history is unavailable',404);
    const turnPath=/^\/_conversation\/turn\/([0-9a-f-]{36})\/(0|[1-9][0-9]{0,7})$/i.exec(args.path);
    const mode=args.path===prefix+'history'?'history':args.path===prefix+'search'?'search':turnPath?'turn':undefined;
    const anchor=turnPath?.[1],offset=Number(turnPath?.[2]??0);
    if(!mode||offset>10000000||mode==='search'&&(typeof args.query!=='string'||!args.query.trim()||args.query.length>200))throw new StoreError('Invalid conversation history request',400);
    const operation=input.traceContext?.operationId;
    if(!operation?.startsWith('query:'))throw new StoreError('Conversation history is unavailable',404);
    const run=await store.db.get("SELECT json->>'conversationId' conversation_id,json->>'turnId' turn_id FROM query_runs WHERE id=$1",[operation.slice(6)]);
    if(!run||run.conversation_id!==initial.conversationId)throw new StoreError('Conversation history is unavailable',404);
    const saved=await conversations.get(initial.conversationId);
    const currentTurn=run.turn_id?await store.db.get('SELECT idx FROM conversation_turns WHERE conversation_id=$1 AND id=$2',[saved.id,run.turn_id]):undefined;
    if(run.turn_id&&!currentTurn)throw new StoreError('Conversation message is no longer available',409);
    const high=currentTurn?Number(currentTurn.idx):deps.historyBeforeSeq(operation);
    if(!Number.isSafeInteger(high)||Number(high)<0)throw new StoreError('Conversation history boundary is unavailable',409);
    // Both queued and synchronous runs freeze an exclusive sequence boundary;
    // equal timestamps and later messages cannot expand an already admitted run.
    const older=saved.turns.filter(turn=>turn.seq<Number(high));
    const scope={after:input.after,before:input.before,deviceId:input.deviceId,sourceIds:(input as QueryScope).sourceIds,evidenceIds:input.historicalSelection?.evidenceIds??input.evidenceIds};
    const sourceScope=scope.sourceIds===undefined?{}:{sourceIds:scope.sourceIds};
    const eligible=scopedHistoryTurns(older,scope,input.directImages?.map(image=>image.id)).filter(turn=>Boolean(turn.result));
    const binding=digest([initial.conversationId,mode,args.query??null,scope,anchor??null,offset]);
    let before=Number.MAX_SAFE_INTEGER;
    if(args.cursor){
      const parts=args.cursor.split('.');
      const anchorTurn=parts.length===2&&parts[1]===binding.slice(0,16)?older.find(turn=>turn.id===parts[0]):undefined;
      if(!anchorTurn)throw new StoreError('Invalid conversation history cursor',400);
      before=anchorTurn.seq;
    }
    const authorized=async (turn:ConversationTurn)=>{
      if(turn.evidenceDeleted)return true;
      const snapshot=conversations.historyContext(saved,[turn]);
      const evidenceDependencies=turn.result?.evidenceDependencies;
      if(!evidenceDependencies?.complete||!snapshot.evidenceDependencies.complete)return false;
      try{
        await assert({question:'',...sourceScope,conversation:{turns:[{question:turn.question,answer:turn.result!.answer,scope:turn.scope,createdAt:turn.createdAt}],omittedTurns:0,historyContext:snapshot,evidenceDependencies,
          ...(!turn.evidenceStale&&turn.result?.sourceContextDependencies?{sourceContextDependencies:turn.result.sourceContextDependencies}:{})}});
        return true;
      }catch{return false;}
    };
    const literal=args.query?.toLowerCase();
    const matching=(await asyncFilter(eligible,async turn=>turn.seq<before&&(!anchor||turn.id===anchor)&&await authorized(turn)&&
      (mode!=='search'||!turn.evidenceDeleted&&(turn.question.toLowerCase().includes(literal!)||turn.result!.answer.toLowerCase().includes(literal!))))).reverse();
    const limit=Math.max(1,Math.min(Math.trunc(args.limit??8),20)),page=matching.slice(0,limit),hasMore=matching.length>limit;
    if(anchor&&!page.length)throw new StoreError('Conversation message not found',404);
    const shown=page.filter(turn=>!turn.evidenceDeleted);
    const attachments=new Map<string,NonNullable<ConversationTurn['attachments']>>();
    for(const turn of shown){
      const visible=await asyncFilter((turn.attachments??[]),async attachment=>{
        // A filename can reach a later model only when the saved answer's
        // existing lineage already includes that attachment.
        if(!turn.result?.evidenceDependencies?.ids.includes(attachment.id))return false;
        try{await assert({question:'',...sourceScope,contextEvidenceDependencies:{version:1,complete:true,ids:[attachment.id]}});return true;}catch{return false;}
      });
      if(visible.length)attachments.set(turn.id,visible);
    }
    const attachmentIds=[...new Set([...attachments.values()].flatMap(items=>items.map(item=>item.id)))];
    await conversations.assertHistoryContext(initial);
    const ids=[...initial.turns.map(turn=>turn.id),...shown.map(turn=>turn.id)];
    const byId=new Map(saved.turns.map(turn=>[turn.id,turn]));
    const pinned=[...new Set(ids)].map(id=>byId.get(id));
    if(pinned.some(turn=>!turn))throw new StoreError('Conversation history changed',409);
    const snapshot=conversations.historyContext(saved,pinned as ConversationTurn[]);
    const dependencies=combineDependencies([conversation.evidenceDependencies,...shown.map(turn=>turn.result!.evidenceDependencies)]);
    if(!dependencies?.complete||!snapshot.evidenceDependencies.complete)throw new StoreError('Conversation history lineage is incomplete',409);
    // The live input is shared with the existing provider and publication
    // checks; the snapshot contains only actually disclosed turns.
    const pins=combineSourceContextDependencies([conversation.sourceContextDependencies,...shown.filter(turn=>!turn.evidenceStale).map(turn=>turn.result!.sourceContextDependencies)]);
    const items=await asyncMap(page,async turn=>{
      if(turn.evidenceDeleted)return {id:turn.id,createdAt:turn.createdAt,evidenceDeleted:true};
      let end=offset+4000;
      if(mode==='turn'){
        if(splitsPair(turn.question,offset)||splitsPair(turn.result!.answer,offset))throw new StoreError('Invalid conversation text offset',400);
        while(splitsPair(turn.question,end)||splitsPair(turn.result!.answer,end))end--;
      }
      const question=mode==='turn'?{text:turn.question.slice(offset,end),truncated:offset>0||end<turn.question.length}:excerpt(turn.question,mode==='search'?400:2000);
      const answer=mode==='turn'?{text:turn.result!.answer.slice(offset,end),truncated:offset>0||end<turn.result!.answer.length}:excerpt(turn.result!.answer,mode==='search'?1000:8000);
      const references=(await asyncFilter(turn.result!.citations,async cite=>{
        if(!(await conversations.referenceAvailability(saved.id,cite.id)).available)return false;
        try{await assert({question:'',...sourceScope,contextEvidenceDependencies:{version:1,complete:true,ids:[cite.id]}});return true;}catch{return false;}
      })).map(cite=>cite.id);
      return {id:turn.id,createdAt:turn.createdAt,question:question.text,answer:answer.text,
        ...(question.truncated?{questionTruncated:true}:{}),...(answer.truncated?{answerTruncated:true}:{}),
        ...(mode==='turn'?{textRange:{offset,nextOffset:end<Math.max(turn.question.length,turn.result!.answer.length)?end:null}}:{}),
        ...(turn.evidenceStale?{evidenceStale:true}:{}),...(turn.evidenceUnavailable?{evidenceUnavailable:true}:{}),
        ...(attachments.has(turn.id)?{attachments:attachments.get(turn.id)}:{}),references};
    });
    const proposed={...conversation,historyContext:snapshot,evidenceDependencies:dependencies,
      ...(pins.length?{sourceContextDependencies:pins}:{})};
    await assert({...input,conversation:proposed});
    await conversations.assertHistoryContext(snapshot);
    if(conversation.historyContext!==initial)throw new StoreError('Conversation history changed',409);
    Object.assign(conversation,proposed);
    return {items,nextCursor:hasMore?`${page.at(-1)!.id}.${binding.slice(0,16)}`:null,
      disclosureDependencies:combineDependencies([...shown.map(turn=>turn.result!.evidenceDependencies),{version:1,complete:true,ids:attachmentIds}])!,
      sourceContextDependencies:pins};
  };
}
