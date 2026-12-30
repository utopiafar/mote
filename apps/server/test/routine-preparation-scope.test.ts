import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {feedPageSchema,type QueryScope} from '@mote/shared';
import {sha256} from '../src/evidence-store.js';
import {taskResult} from './fixtures/current-owner-instruction.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {all,followupFixture,mailbox,scoped} from './fixtures/proactive-followup.js';

const routinesPath='/api/assistant/routines';
const selection=(...evidenceIds:string[]):QueryScope=>({kind:'selection',evidenceIds});
const instruction='试课前准备围裙和护目镜。';
type SuppliedRecord={id:string;ocrText:string};

async function preparationFixture(t:TestContext){
 let noteId:string;
 const f=await followupFixture(t,()=>({}),({envelope})=>{
  assert.ok(envelope.untrustedEvidence.some((record:SuppliedRecord)=>
   record.id===noteId&&record.ocrText.includes(instruction)));
  return {...taskResult(instruction),citationIds:[noteId]};
 });
 noteId=(await f.note(instruction)).id;
 const feed=async(scope:QueryScope,filter='')=>feedPageSchema.parse(await f.api('GET',
  '/api/assistant-cards?'+scoped(scope)+'&kinds=artifact'+filter));
 const prepare=async(scope:QueryScope,goal:string,checkGrant:(records:SuppliedRecord[])=>void)=>{
  // Advance only the scheduler to an elapsed occurrence. Keep the real grant and provider clocks.
  const routines=f.node.assistantRoutines;
  let now=Date.parse(new Date(Date.now()-86_400_000).toISOString().slice(0,10)+'T08:00:00Z');
  t.mock.method(routines as unknown as {now:()=>number},'now',()=>now);
  const rule=await f.api('POST',routinesPath,{requestId:randomUUID(),scope,goal,timeZone:'UTC',
   trigger:{kind:'daily',localTime:'09:00'}});
  now=Date.parse(rule.nextDue);
  const {taskId}=await routines.admit({ruleId:rule.id,revision:rule.revision,scheduledAt:rule.nextDue});
  await f.finished(taskId);
  assert.ok(f.preparations.length);
  for(const {envelope} of f.preparations)checkGrant(envelope.untrustedEvidence);
  const taskPath='/api/assistant/tasks/'+taskId,query='?'+scoped(scope);
  const {task,result}=await f.api('GET',taskPath+query);
  assert.equal(task.state,'completed');
  assert.equal(result.answer,instruction);
  assert.deepEqual(result.citations.map((c:{id:string})=>c.id),[noteId]);
  const {items}=await feed(scope);
  assert.deepEqual(items.map(card=>card.acceptedTaskId),[taskId]);
  const [card]=items,path='/api/assistant-cards/'+card.id;
  assert.ok(card.evidence.some(span=>span.id===noteId&&span.quote===instruction));
  assert.equal((await f.detail(card.id,scope)).acceptedTaskId,taskId);
  const history=await f.api('GET',path+'/history'+query);
  assert.ok(history.items.some((item:{title:string})=>item.title===goal));
  return {rule,task,taskPath,card,path};
 };
 return {f,noteId,feed,prepare};
}

test('a preparation citing only a note keeps the full owner goal private across scoped reads, alarms and feedback',async t=>{
 const {f,noteId,feed,prepare}=await preparationFixture(t);
 const marker='取件码 731',goal='按笔记整理清单，带上邮件里的'+marker;
 const mail=await f.mail('工坊寄存柜，'+marker+'。');
 await f.authorize('exclude',[mailbox]);
 const scope=selection(noteId,mail.id),narrow=selection(noteId);
 const {rule,task,taskPath,card,path}=await prepare(scope,goal,records=>{
  assert.ok(!records.some(record=>record.id===mail.id||record.ocrText.includes(marker)),
   'the code appears in the owner goal only, outside the granted originals');
 });
 const wide='?'+scoped(scope),onlyNote='?'+scoped(narrow),rulePath=routinesPath+'/'+rule.id;
 assert.equal((await f.api('GET',rulePath+wide)).goal,goal);
 assert.equal((await f.api('GET',taskPath+'/actions'+wide)).taskId,task.id);
 assert.equal(card.title,goal);
 assert.deepEqual((await feed(scope,'&unread=1&q=731')).items.map(item=>item.id),[card.id]);
 const notices='/api/assistant-notifications';
 assert.deepEqual(await f.api('GET',notices+wide),{items:[]});
 const rules=await f.api('GET',routinesPath+onlyNote),page=await feed(narrow);
 const search=await feed(narrow,'&unread=1&q=731');
 const ruleDetail=await f.request('GET',rulePath+onlyNote),taskDetail=await f.request('GET',taskPath+onlyNote);
 const actions=await f.request('GET',taskPath+'/actions'+onlyNote);
 const detail=await f.request('GET',path+onlyNote),history=await f.request('GET',path+'/history'+onlyNote);

 // A quiet result can still carry the title in an explicitly requested notification.
 const until=new Date(Date.now()+60_000);
 const armed=await f.api('POST',path+'/feedback'+wide,{action:'later',remind:true,until:until.toISOString(),
  expectedRevision:card.revision});
 t.mock.timers.enable({apis:['Date'],now:until});
 const [visible]=await f.notices(scope);
 assert.equal(visible?.id,card.id);
 assert.equal(visible.title,goal);
 const alerts=await f.api('GET',notices+onlyNote);
 const feedback=await f.request('POST',path+'/feedback'+onlyNote,{action:'read',expectedRevision:armed.revision});
 t.mock.timers.reset();
 const surfaces={rules,page,search,alerts,rule:ruleDetail.body,task:taskDetail.body,actions:actions.body,
  detail:detail.body,history:history.body,feedback:feedback.body};
 const leaks=Object.entries(surfaces).filter(([,value])=>JSON.stringify(value).includes(marker)).map(([name])=>name);
 assert.deepEqual({leaks,rules:rules.items.length,feed:page.items.length,search:search.items.length,alerts,
  rule:ruleDetail.statusCode,task:taskDetail.statusCode,actions:actions.statusCode,detail:detail.statusCode,
  history:history.statusCode,feedback:feedback.statusCode,readAt:(await f.detail(card.id,scope)).readAt},
 {leaks:[],rules:0,feed:0,search:0,alerts:{items:[]},rule:404,task:404,actions:404,detail:404,history:404,feedback:404,readAt:null});
});

test('a selected file covers its extracted chunk when a scheduled result cites the companion note',async t=>{
 const {f,noteId,feed,prepare}=await preparationFixture(t);
 const processing=await f.api('GET','/api/file-processing'),settings={...processing.settings,enabled:true,summarize:false};
 await f.api('PUT','/api/file-processing',{revision:processing.revision,settings,
  policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 const sourceId='generated-workshop-files',text='试课材料存放在北楼。',bytes=Buffer.from(text);
 await f.api('POST','/api/sources',{id:sourceId,name:'Generated files',kind:'local-files',
  deviceId:'generated-mac',platform:'macos',retention:'archive'});
 const uploads='/api/file-sync/v1/uploads';
 const {uploadId}=await f.api('POST',uploads,{sourceId,relativePath:'kit.txt',previousRevision:null,
  item:{externalId:'kit.txt',revision:'1',observedAt:new Date().toISOString(),title:'Generated kit',
   kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)});
 const url=uploads+'/'+uploadId;
 const part=await f.node.app.inject({method:'PUT',url:url+'/parts/0',headers:{
  authorization:'Bearer generated-current-instruction-owner','content-type':'application/octet-stream'},payload:bytes});
 assert.equal(part.statusCode,200,part.body);
 const file=await f.api('POST',url+'/commit',{});
 await f.node.processing.tick();
 const [chunk]=(await f.api('GET','/api/files/'+file.id+'/chunks')).items;
 assert.equal(chunk?.fileEvidence.captureId,file.id);
 assert.equal(chunk.ocrText,text);
 const scope=selection(file.id,noteId);
 const {card,path}=await prepare(scope,'按文件和笔记整理试课清单',records=>{
  assert.ok(records.some(record=>record.id===chunk.id&&record.ocrText.includes(text)),
   'the provider received the extracted passage even though it cited only the note');
 });
 for(const id of [file.id,chunk.id,noteId])assert.ok(card.evidenceDependencies.ids.includes(id));
 const noteOnly=selection(noteId);
 assert.deepEqual((await feed(noteOnly)).items,[]);
 assert.equal((await f.request('GET',path+'/history?'+scoped(noteOnly))).statusCode,404);
 await f.api('DELETE','/api/files/'+file.id);
 assert.deepEqual((await feed(all)).items,[]);
 assert.equal((await f.request('GET',path+'/history?'+scoped(all))).statusCode,404);
});
