import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {OwnerQuestion} from '@mote/shared';
import {memoryTargetAnchor,type MemoryOwnerQuestion} from '../../src/memory-work-contract.js';
import type {AutonomyFixture,Turn} from './memory-autonomy.js';

export function deferred(){
  let resolve!:()=>void;
  const pending=new Promise<void>(done=>{resolve=done;});
  return {promise:pending,resolve};
}

// Call while the HTTP response is held. Join this attempt after releasing
// the response. The job itself stays active until authorization changes.
export async function excludeInFlight(f:AutonomyFixture,jobId:string,revision:number){
  const p=f.node.memoryPipeline,before=await p.get(jobId);
  const running=before.batches.filter(b=>b.status==='running');
  assert.equal(running.length,1);
  const batchId=running[0].id;
  const response=await f.api('POST','/api/model-authorization/commands',{action:'exclude',operationId:randomUUID(),
    revision,excludedSourceIds:[f.sourceId]});
  assert.equal(response.statusCode,200,response.body);
  return async()=>{
    await p.engine.drain([batchId]);
    f.check();
    const step=await p.engine.get(batchId);
    assert.equal(step?.state,'waiting',step?.error);
    assert.equal(step?.error,'background_model_authorization_required');
    const job=await p.get(jobId);
    assert.equal(job.status,'queued',job.errorCode);
    assert.deepEqual(job.batches.map(b=>b.id),before.batches.map(b=>b.id));
    assert.equal(job.batches.find(b=>b.id===batchId)?.status,'pending');
    return job;
  };
}

export const promise='I promised to retrieve the copper buoy before low tide.';
export const order='Send the shoal chart to the relief crew.';
export const weather='Fog closed the east channel at noon.';
export const transcript=['Voice 3: '+promise,'Voice 3: '+order,'Voice 3: '+weather].join('\n');
export const explanation='The deck microphone was passed along while the winch was running. The same channel carries a reply from the chart table and a question from the bow. A note about permission to record the exercise lists the whole watch, so it cannot identify the person speaking during this particular exchange. The shift log gives duties for the afternoon, several hours after the tide turned.';
const disclosure=' May I release the unedited deck recording to the sailing club?';
const log='The recorder clock was reset between watches. Its track numbers refer to microphones, and two members of the boat crew exchanged headsets during the crossing.';
const choices=[
  {id:'bow',label:'Forward lookout, stationed beside the spare anchor',answer:'The person watching the shallows from the bow made that remark.'},
  {id:'helm',label:'Relief helm, taking over midway through the watch',answer:'I heard the person steering the launch say it after the handover.'},
  {id:'neither',label:'Someone else or impossible to tell from this section',answer:'Neither voice can be linked reliably to a particular crew member.'},
];
export type Offer={question:MemoryOwnerQuestion,reason?:string};
export type Variant='past'|'future'|'quoted'|'execute'|'fallback'|'disclosure'|'fallback disclosure'|'obligation'|'unclear'|'plain';
export function offer(id:string,variant:Variant='past',purpose?:MemoryOwnerQuestion['purpose']):Offer{
  const quoted=variant==='quoted'||variant==='execute';
  const fallback=variant==='fallback'||variant==='fallback disclosure';
  const prompt=variant==='future'?'Will you personally take responsibility for retrieving the copper buoy on the next crossing?':
    variant==='execute'?'Please carry out the recorded instruction now. '+order:
    variant==='quoted'?'Looking back at the exchange by the chart table, whose voice gave the instruction “'+order+'”?':
    variant==='unclear'?'That handover by the chart table — can you settle it for the next crew?':
    'During the outbound crossing, which member of the watch (the lookout up forward, the new helm, or someone else) described an earlier promise to collect the buoy?';
  const evidence=[{id,quote:quoted?order:promise}];
  if(variant==='plain')return {question:{prompt:'Who made this promise?',choices:[],purpose,evidence}};
  const reason=explanation+(variant.endsWith('disclosure')?disclosure:'');
  return {reason:fallback?reason:log,question:{
    prompt,evidence,purpose,...(fallback?{}:{reason}),
    choices:choices.map(choice=>variant==='obligation'&&choice.id==='helm'
      ?{...choice,answer:'I accept the next watch and will personally retrieve the buoy.'}:{...choice}),
  }};
}

export const neutral=(id:string,quote=weather)=>({
  domain:'personal',title:'Channel log',statement:quote+' ['+id+']',uncertainty:'The voice on the deck recording is unidentified.',
  admission:{layer:'observation',attribution:'observed',reason:'Conditions reported during the crossing',scope:'Only this crossing'},
  evidence:[{id,quote}],
});

export const dispositions=['attribution_only','owner_decision','permission','external_action','mixed','unclear'] as const;
export type Disposition=typeof dispositions[number];
export const assessment=(target:string,disposition:Disposition='attribution_only')=>({target,disposition});
export const checked=(key='T01',candidateIndexes=[0])=>({key,state:'checked',candidateIndexes});
export const empty=(key='T01')=>({key,state:'no_candidates',candidateIndexes:[] as number[]});
export const waitingRow=(proposal:Offer,key='T01')=>({key,state:'needs_owner_input',...proposal});

type Challenge=MemoryOwnerQuestion&{target:string,reasonSource:string,memberReason?:string};
type Input={questions:Challenge[],presented?:Challenge};
export function challenge(turn:Turn){
  return (turn.task as {memoryWork:{untrustedAttribution?:Input}}).memoryWork.untrustedAttribution;
}

// Inspect the actual model envelope, not a reconstructed prompt or a host helper.
export function assertChallenge(turn:Turn,offers:Offer[],presented?:OwnerQuestion){
  const input=challenge(turn);
  assert.ok(input,'the deciding turn must receive the challenged proposals');
  const trusted=[turn.request,...JSON.parse(turn.wire).messages
    .filter((m:{role:string})=>['system','developer'].includes(m.role)).map((m:{content:unknown})=>JSON.stringify(m.content))].join('\n');
  const inspect=(sent:Challenge,expected:Offer,index:number)=>{
    const {question,reason}=expected;
    assert.equal(sent.target,memoryTargetAnchor(index));
    assert.equal(sent.prompt,question.prompt);
    assert.equal(sent.purpose,question.purpose);
    assert.deepEqual(sent.choices,question.choices);
    assert.equal(sent.reason,question.reason??reason);
    assert.equal(sent.reasonSource,question.reason!==undefined?'question':reason!==undefined?'member':'none');
    assert.equal(sent.memberReason,reason);
    assert.deepEqual(sent.evidence.map(({id,quote,offset})=>({id,quote,offset})),
      question.evidence.map(({id,quote,offset})=>({id,quote,offset})));
    for(const field of [sent.prompt,sent.reason,reason,...question.choices.flatMap(c=>'declaration' in c?[]:[c.label,c.answer])]){
      if(field)assert.ok(!trusted.includes(field),'proposal prose reached trusted instructions');
    }
  };
  assert.equal(input.questions.length,offers.length);
  offers.forEach((q,index)=>inspect(input.questions[index],q,index));
  if(presented){
    const origin=offers.findIndex(({question})=>question.prompt===presented.prompt);
    assert.ok(origin>=0&&input.presented,'replay needs the displayed proposal even when a link has the same wording');
    assert.equal(input.presented.prompt,presented.prompt);
    assert.deepEqual(input.presented.choices,presented.choices);
    assert.equal(input.presented.reason,presented.reason);
    assert.deepEqual(input.presented.evidence.map(({id,quote})=>[id,quote]),presented.evidence.map(({id,quote})=>[id,quote]));
    inspect(input.presented,offers[origin],origin);
  }else assert.equal(input.presented,undefined);
  assert.ok(trusted.includes('attributionAssessments'));
  for(const outcome of dispositions)assert.ok(trusted.includes(outcome),'missing disposition in deciding instructions: '+outcome);
  assert.ok(!turn.toolNames.some(name=>['send_message','calendar_create','read_image'].includes(name)));
}

export async function permissions(f:AutonomyFixture){
  return {model:await f.node.modelAuthorization.view(),images:f.node.perception.settings().allowQueryImages,
    inputs:await f.node.store.db.all('SELECT * FROM memory_input_authorizations ORDER BY source_id,input_key,scope')};
}
export async function assertNoOwnerEffects(f:AutonomyFixture,before:Awaited<ReturnType<typeof permissions>>){
  assert.deepEqual(await permissions(f),before);
  for(const table of ['owner_question_replies','context_annotations','action_proposals','assistant_commitment_events','voiceprint_profiles']){
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM '+table))!.n,0,table);
  }
}
