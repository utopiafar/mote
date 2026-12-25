import type {TestContext} from 'node:test';
import type {Conversations} from '../../src/conversations.js';
import type {EvidenceStore} from '../../src/evidence-store.js';
import {PgTransaction} from '../../src/pg-database.js';

export function seedWorkingSummary(store:EvidenceStore,id:string,summary:{generatedAt:string}){
  return store.db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)', ['wm:'+id,JSON.stringify(summary),summary.generatedAt]);
}

/** There is intentionally no owner command to replace an accepted question. */
export function corruptAcceptedQuestion(store:EvidenceStore,id:string){
  return store.db.run(`UPDATE conversation_turns SET json=jsonb_set(jsonb_set(json,'{version}',
    to_jsonb((json#>>'{version}')::bigint+1)),'{question}',to_jsonb('Generated changed owner input'::text)) WHERE id=$1`, [id]);
}

export async function storedTurn(store:EvidenceStore,id:string){
  return (await store.db.get<{json:string}>('SELECT json::text AS json FROM conversation_turns WHERE id=$1',[id]))!.json;
}

function gate(t:TestContext){
  let release!:()=>void;
  const promise=new Promise<void>(done=>{release=done;});
  t.signal.addEventListener('abort',release,{once:true});
  return {promise,release};
}

/** Interleave two real sessions after the answer reads its target turn.
 * Hold the continuation before its target read until the answer has issued
 * its own write. Never await completion of a lock request from its holder. */
export function overlapContinuation(t:TestContext,chat:Conversations,first:string){
  const posting=gate(t),route=gate(t),submitted=gate(t),settling=gate(t);
  let routing=false,attempts=0;
  const query=PgTransaction.prototype.query;
  t.mock.method(PgTransaction.prototype,'query',function(this:PgTransaction,...args:Parameters<typeof query>){
    const result=query.apply(this,args);
    if(routing&&args[0].includes('pg_advisory_xact_lock')&&JSON.stringify(args[1]).includes('conversation:writer')){
      if(++attempts===1)submitted.release();
      else if(attempts===2)setImmediate(settling.release);
    }
    return result;
  });
  const record=chat.recordSteering.bind(chat),read=chat.message.bind(chat),check=chat.assertSteeringSettled.bind(chat);
  t.mock.method(chat,'recordSteering',async (...args:Parameters<typeof record>)=>{
    posting.release();await route.promise;
    routing=true;
    try{return await record(...args);}finally{submitted.release();}
  });
  t.mock.method(chat,'message',async (turn:string)=>{
    if(routing&&turn===first)await settling.promise;
    return read(turn);
  });
  t.mock.method(chat,'assertSteeringSettled',async (turn:string)=>{
    if(turn===first){route.release();await submitted.promise;}
    return check(turn);
  });
  return posting.promise;
}
