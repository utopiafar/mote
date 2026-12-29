import assert from 'node:assert/strict';
import {materialId} from '../../src/materials.js';
import {at,dialogue,observation,question,quote,range,type AutonomyFixture} from './memory-autonomy.js';

export const roster='K7 shift log. The visiting technician alone tested the amber lens at station K7.';
export const tentative='The K7 amber lens tester may be the visiting technician.';
export const scope='Only the first K7 utterance';
export const uncertainty='The shift log supports a possible match. The recording does not name the speaker.';
export const possible=(id:string,peer:string,support=roster)=>({
  ...observation(id,quote,tentative+' ['+peer+']'),title:'K7 amber lens tester',uncertainty,
  admission:{layer:'observation',attribution:'inferred',reason:'The lens and shift coincide.',scope},
  evidence:[{id,quote},{id:peer,quote:support}],
});
export async function published(f:AutonomyFixture){
  const list=await f.node.memories.list({layer:'all',status:'published',limit:100});
  return Promise.all(list.map(item=>f.node.memories.get(item.id)));
}
export const questionOnly=(id:string)=>({json:{memories:[],coverage:[question(id)]}});

type MessageOptions={sourceId?:string;revision?:string;contentRole?:'transcript'|'authored';title?:string};

// Manual selection and linked commitments need the organizer's current
// source-body dependency as well as the text of the original.
export async function ingestMessage(f:AutonomyFixture,key:string,text:string,
  {sourceId=f.sourceId,revision='1',contentRole='transcript',title}:MessageOptions={}){
  const response=await f.api('PUT','/api/sources/'+sourceId+'/items',{externalId:key,revision,observedAt:at,kind:'message',
    layer:'original',title,text,document:{contentRole,recordedAt:at,timeBasis:'recorded'}});
  assert.equal(response.statusCode,200,response.body);
  await f.node.materialOrganizer.tick();await f.node.sourcePipelines.tick();
  const material=await f.node.materials.get(materialId(sourceId,key));assert.ok(material);
  const input=await f.node.materials.input(material.ref,['source-body']);
  assert.ok(input?.ready);assert.equal(input.evidenceIds.length,1);
  const [id]=input.evidenceIds;
  assert.equal((await f.node.memories.readCurrentEvidence([id]))[0].ocrText,text);
  return {id,text,material};
}

type AddOriginal=(key:string,text:string,role?:'transcript'|'authored')=>Promise<{id:string;text:string}>;

// No preloaded card, synthetic read receipt or direct database insertion.
// B is a read-only peer and cannot receive a checkpoint for A's assessment.
export async function supported(f:AutonomyFixture,decide:(match:ReturnType<typeof possible>)=>{json:unknown},add:AddOriginal=f.add){
  const a=await add('call',dialogue),b=await add('shift',roster,'authored');
  let asked=false,read=false;
  f.respond(turn=>{
    if(!asked){asked=true;return questionOnly(a.id);}
    if(!turn.results.length)return {tool:'context_evidence',args:range(b)};
    assert.ok(turn.results.some(page=>page.includes(roster)));
    read=true;
    return decide(possible(a.id,b.id));
  });
  const job=await f.run((await f.create([a],[b])).id);
  assert.equal(job.status,'completed',job.errorCode);
  assert.ok(read);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  assert.equal(job.memoryCount,1);
  const card=await f.node.memories.get(job.memoryIds[0]);
  assert.equal(card.admission.attribution,'inferred');
  assert.equal(card.admission.layer,'observation');
  assert.equal(card.uncertainty,uncertainty);
  assert.deepEqual(card.evidence.map(e=>[e.id,e.quote]),[[a.id,quote],[b.id,roster]]);
  return {a,b,card};
}
