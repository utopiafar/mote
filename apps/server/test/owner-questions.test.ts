import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {OwnerQuestions,registerOwnerQuestionRoutes} from '../src/owner-questions.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ModelAuthorizationHost} from '../src/model-authorization-host.js';
import type {OwnerQuestionCreate,OwnerQuestionProvider,OwnerQuestionReply} from '../src/owner-question-contract.js';

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-owner-questions-')),store=await openTestStore(directory),sources=new SourceStore(store);
 await sources.register({id:'generated',name:'Generated source',kind:'custom',deviceId:'fixture',platform:'import'});
 const id=(await sources.upsert('generated',{externalId:'one',revision:'1',observedAt:'2026-09-01T00:00:00Z',text:'Generated original without person identifiers.',kind:'file',layer:'original'})).id;
 const questions=new OwnerQuestions(store);t.after(async ()=>{await store.close();rmSync(directory,{force:true,recursive:true});});
 const provider:OwnerQuestionProvider={id:'fixture.questions',version:'1',installationEpoch:'installation-one',validate:()=>true,answer:(_record,reply)=>reply.action==='unknown'?{kind:'closed',outcome:'Attribution remains unknown.'}:{kind:'followup',prompt:'Please clarify the identity in this generated original.'}};
 const input:OwnerQuestionCreate={key:'generated-current-range',operationId:'fixture:work',workId:'work-one',title:'Generated question',prompt:'Which generated speaker is you?',evidence:[{id,quote:'Generated original',offset:0}],choices:[{id:'first',label:'First speaker',answer:'The first speaker in this original is me.'}],dependencyIds:[id],context:{fixture:'Private provider context'}};
 return {directory,store,id,questions,provider,input};
}
const answer=(revision:number,extras:Partial<OwnerQuestionReply>={}):OwnerQuestionReply=>({requestId:randomUUID(),expectedRevision:revision,action:'answer',answer:'  Exact owner answer.  ',...extras});

test('structural identity survives restart and never guesses from prose or returns private provider context',async t=>{
 const {store,questions,provider,input}=await fixture(t);await questions.register(provider);
 const first=await questions.create(provider,input),again=await questions.create(provider,{...input,title:'Different model wording',prompt:'Reworded prompt'});
 assert.equal(first.id,again.id);assert.equal(first.revision,1);assert.equal(first.messages.length,1);assert.equal((await questions.page()).items.length,1);assert(!('context' in first));assert(!('installationEpoch' in first));
 const stored=String((await store.db.get('SELECT json::text AS json FROM owner_questions WHERE id=$1', [first.id]))!.json);assert.doesNotMatch(stored,/aes:/);
 const restarted=new OwnerQuestions(store);await restarted.register(provider);assert.equal((await restarted.get(first.id)).prompt,first.prompt);assert.equal((await restarted.create(provider,input)).id,first.id);
 assert.notEqual((await restarted.create(provider,{...input,key:'another-exact-range'})).id,first.id);
});

test('owner HTTP lifecycle keeps one question through defer, unknown, clarification and authored choice',async t=>{
 const {store,questions,provider,input}=await fixture(t);const seen:OwnerQuestionReply[]=[];let effects=0;
 provider.answer=(_record,reply)=>{seen.push(reply);return reply.action==='unknown'?{kind:'closed',outcome:'Unknown retained.'}:reply.choiceId?{kind:'continued',continuationId:'fixture:continuation',outcome:'Scope-specific work queued.'}:{kind:'followup',prompt:'Which exact speaker is you?',choices:input.choices};};
 provider.commit=()=>{effects++;};await questions.register(provider);let current=await questions.create(provider,input);
 const authority=new BackgroundModelAuthorization(store,()=>[]),modelAuthorizationHost=new ModelAuthorizationHost(authority,store,new MaterialStore(store));t.after(()=>authority.close());
 const app=Fastify();t.after(()=>app.close());app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));registerOwnerQuestionRoutes(app,questions,{modelAuthorization:modelAuthorizationHost,availableModelConnections:()=>[],credential:req=>req.headers.authorization==='Bearer collector'});
 for(const url of ['/api/owner-questions','/api/owner-questions/'+current.id])assert.equal((await app.inject({url,headers:{authorization:'Bearer collector'}})).statusCode,403);
 const replyUrl='/api/owner-questions/'+current.id+'/reply';assert.equal((await app.inject({url:replyUrl,method:'POST',headers:{authorization:'Bearer collector'},payload:{}})).statusCode,403);
 const deferred=await app.inject({url:replyUrl,method:'POST',payload:{requestId:randomUUID(),expectedRevision:current.revision,action:'defer'}});assert.equal(deferred.statusCode,200);current=await deferred.json();assert.equal(current.state,'deferred');assert.equal(current.messages.at(-1)?.role,'user');assert.equal(current.messages.at(-1)?.text,'稍后再说');assert.equal(seen.length,0);
 const closed=await app.inject({url:replyUrl,method:'POST',payload:{requestId:randomUUID(),expectedRevision:current.revision,action:'unknown'}});assert.equal(closed.statusCode,200);current=await closed.json();assert.equal(current.state,'closed');assert.equal(current.messages.at(-1)?.text,'我也不知道，结束这次追问');assert.equal((await questions.page({state:['open','deferred']})).items.length,0);
 const followup=await app.inject({url:replyUrl,method:'POST',payload:answer(current.revision)});assert.equal(followup.statusCode,200,followup.body);current=await followup.json();assert.equal(current.state,'open');assert.equal(current.messages.at(-2)?.text,'  Exact owner answer.  ');assert.equal(current.messages.at(-1)?.text,'Which exact speaker is you?');assert.equal((await questions.page()).items.length,1,'follow-up remains the same durable question');
 const continued=await app.inject({url:replyUrl,method:'POST',payload:{requestId:randomUUID(),expectedRevision:current.revision,action:'answer',choiceId:'first'}});assert.equal(continued.statusCode,200);current=await continued.json();assert.equal(current.state,'answered');assert.equal(current.continuationId,'fixture:continuation');assert.equal(seen.at(-1)?.answer,input.choices![0].answer);assert.equal(effects,3);
 assert.equal((await app.inject({url:'/api/owner-questions?state=open,deferred'})).json().items.length,0);
 assert.equal((await app.inject({url:replyUrl,method:'POST',payload:answer(current.revision)})).statusCode,409,'continued work cannot be spawned twice through a fresh request');
 assert.equal((await app.inject({url:replyUrl,method:'POST',payload:{...answer(current.revision),choiceId:'first'}})).statusCode,400);
});

test('identical replies share preparation and transactional effects, and durable receipts prevent replay after restart',async t=>{
 const {store,questions,provider,input}=await fixture(t);let calls=0,effects=0,release!:()=>void;
 const ready=new Promise<void>(resolve=>{release=resolve;});provider.answer=async()=>{calls++;await ready;return {kind:'continued',continuationId:'fixture:once'};};provider.commit=()=>{effects++;};await questions.register(provider);const question=await questions.create(provider,input),reply=answer(question.revision);
 const one=questions.reply(question.id,reply),two=questions.reply(question.id,reply);
 await t.waitFor(()=>assert.equal(calls,1));
 await assert.rejects(questions.reply(question.id,{...reply,answer:'Changed request payload'}),/reused/);
 release();assert.equal((await one).continuationId,'fixture:once');assert.equal((await two).revision,2);assert.equal(effects,1);
 const restarted=new OwnerQuestions(store);await restarted.register(provider);assert.equal((await restarted.reply(question.id,reply)).revision,2);assert.equal(calls,1);assert.equal(effects,1);
 await assert.rejects(restarted.reply(question.id,{...reply,answer:'Changed request payload'}),/reused/);
});

test('provider uninstall does not resume work and a different installation epoch retires the old question',async t=>{
 const {questions,provider,input}=await fixture(t);const dispose=await questions.register(provider),question=await questions.create(provider,input);await dispose();
 assert.equal((await questions.get(question.id)).state,'open');await assert.rejects(questions.reply(question.id,answer(1)),/unavailable/);
 await questions.register({...provider,installationEpoch:'replacement-installation'});const retired=await questions.get(question.id);assert.equal(retired.state,'superseded');assert.equal(retired.messages.length,0);assert.equal(retired.prompt,'');await assert.rejects(questions.reply(question.id,answer(retired.revision)),/superseded/);
 assert.notEqual((await questions.create(provider,input)).id,question.id,'new installation has independent durable question identity');
});

test('dependency deletion immediately scrubs private prose and fences an in-flight reply',async t=>{
 const {store,id,questions,provider,input}=await fixture(t);let release!:()=>void,effects=0;
 const pending=new Promise<void>(resolve=>{release=resolve;});provider.answer=async()=>{await pending;return {kind:'continued',continuationId:'must-not-run'};};provider.commit=()=>{effects++;};await questions.register(provider);const question=await questions.create(provider,input),reply=questions.reply(question.id,answer(1));
 await store.delete(id);const raw=String((await store.db.get('SELECT json::text AS json FROM owner_questions WHERE id=$1', [question.id]))!.json);assert.doesNotMatch(raw,/aes:|Generated question|Private provider context/);assert.equal(JSON.parse(raw).state,'superseded');
 release();await assert.rejects(reply,/changed/);assert.equal(effects,0);assert.equal((await questions.get(question.id)).evidence.length,0);
});

test('changed provider validation fences prepared answers',async t=>{
 const {questions,provider,input}=await fixture(t);let valid=true,release!:()=>void,effects=0;
 provider.validate=()=>valid;provider.answer=async()=>{await new Promise<void>(resolve=>{release=resolve;});return {kind:'continued',continuationId:'must-not-run'};};provider.commit=()=>{effects++;};await questions.register(provider);const question=await questions.create(provider,input),reply=questions.reply(question.id,answer(1));
 await t.waitFor(()=>assert.equal(typeof release,'function'));
 valid=false;release();await assert.rejects(reply,/changed/);assert.equal((await questions.get(question.id)).state,'superseded');assert.equal(effects,0);
});

test('a concurrent defer revision prevents a previously prepared continuation from committing',async t=>{
 const {questions,provider,input}=await fixture(t);let release!:()=>void,effects=0;
 provider.answer=async()=>{await new Promise<void>(resolve=>{release=resolve;});return {kind:'continued',continuationId:'stale-preparation'};};provider.commit=()=>{effects++;};await questions.register(provider);const question=await questions.create(provider,input),pending=questions.reply(question.id,answer(1));
 const deferred=await questions.reply(question.id,{requestId:randomUUID(),expectedRevision:1,action:'defer'});assert.equal(deferred.revision,2);release();await assert.rejects(pending,/changed/);assert.equal(effects,0);assert.equal((await questions.get(question.id)).state,'deferred');
});

test('a provider effect cannot restore personal prose after it deletes the original dependency',async t=>{
 const {store,id,questions,provider,input}=await fixture(t);provider.answer=()=>({kind:'continued',continuationId:'invalidated-effect'});provider.commit=async ()=>{await store.deleteInTransaction(id);};await questions.register(provider);const question=await questions.create(provider,input);
 await assert.rejects(questions.reply(question.id,answer(1)),/evidence changed/);assert.equal((await questions.get(question.id)).state,'open','failed effect and retirement are rolled back together');assert.equal((await store.evidence([id])).length,1);assert.equal((await store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
});

test('a real vault close and reopen preserves the reply receipt without another provider effect',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-owner-question-reopen-'));let store=await openTestStore(directory),effects=0;
 t.after(async ()=>{await store.close();rmSync(directory,{force:true,recursive:true});});
 const provider:OwnerQuestionProvider={id:'fixture.restart',version:'1',installationEpoch:'restart-install',validate:()=>true,answer:()=>({kind:'continued',continuationId:'restart:once'}),commit:()=>{effects++;}};
 let questions=new OwnerQuestions(store);await questions.register(provider);const question=await questions.create(provider,{key:'current',operationId:'restart:work',workId:'restart-work',title:'Generated restart question',prompt:'Confirm this generated value.',choices:[],evidence:[],dependencyIds:[]}),reply=answer(1);
 assert.equal((await questions.reply(question.id,reply)).state,'answered');await store.close();store=await openTestStore(directory);questions=new OwnerQuestions(store);await questions.register(provider);assert.equal((await questions.reply(question.id,reply)).continuationId,'restart:once');assert.equal(effects,1);
});

test('provider continuation writes and receipts roll back together on a host quota/commit failure',async t=>{
 const {store,questions,provider,input}=await fixture(t);await store.db.exec('CREATE TABLE generated_effects(id TEXT PRIMARY KEY)');
 provider.answer=()=>({kind:'continued',continuationId:'generated-effect',data:{interpretation:'Generated ephemeral interpretation'}});provider.commit=async ()=>{await store.db.run('INSERT INTO generated_effects VALUES($1)', ['once']);throw Error('Generated provider effect failure');};await questions.register(provider);const question=await questions.create(provider,input),reply=answer(1);
 await assert.rejects(questions.reply(question.id,reply),/Generated provider effect failure/);assert.equal((await store.db.get('SELECT count(*) n FROM generated_effects'))!.n,0);assert.equal((await store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);assert.equal((await questions.get(question.id)).revision,1);
 provider.commit=async (_record,_reply,prepared)=>{assert.deepEqual(prepared.data,{interpretation:'Generated ephemeral interpretation'});await store.db.run('INSERT INTO generated_effects VALUES($1)', ['once']);};const continued=await questions.reply(question.id,reply);assert.equal(continued.state,'answered');assert(!('data' in continued));assert.doesNotMatch(String((await store.db.get('SELECT json::text AS json FROM owner_questions WHERE id=$1', [question.id]))!.json),/Generated ephemeral interpretation/);assert.equal((await store.db.get('SELECT count(*) n FROM generated_effects'))!.n,1);
});

test('server filters scope and state before stable cursor pagination',async t=>{
 const {questions,provider,input}=await fixture(t);await questions.register(provider);for(let index=0;index<9;index++)await questions.create(provider,{...input,key:'range-'+index,workId:index%2?'other-work':'selected-work',materialId:index%2?'other-material':'selected-material'});
 const ids:string[]=[];let cursor:string|undefined;do{const page=await questions.page({workId:'selected-work',materialId:'selected-material',state:['open','deferred'],limit:2,cursor});ids.push(...page.items.map(question=>question.id));cursor=page.nextCursor??undefined;}while(cursor);
 assert.equal(ids.length,5);assert.equal(new Set(ids).size,5);assert.equal((await questions.page({workId:'missing-work'})).items.length,0);await assert.rejects(async ()=>await questions.page({cursor:'invalid'}),/cursor/);
});

test('lazy validation skips retired first candidates without hiding a later pending question',async t=>{
 const {store,questions,provider,input}=await fixture(t);const invalid=new Set<string>();provider.validate=record=>!invalid.has(record.question.id);await questions.register(provider);
 const older=await questions.create(provider,{...input,key:'older-valid'}),newer=await questions.create(provider,{...input,key:'newer-invalid'});
 await store.db.run("UPDATE owner_questions SET updated_at='2026-09-01T00:00:00Z' WHERE id=$1", [older.id]);await store.db.run("UPDATE owner_questions SET updated_at='2026-09-02T00:00:00Z' WHERE id=$1", [newer.id]);invalid.add(newer.id);
 const page=await questions.page({operationId:input.operationId,state:['open','deferred'],limit:1});assert.equal(page.items.length,1);assert.equal(page.items[0].id,older.id);assert.equal(page.nextCursor,null);assert.equal((await questions.get(newer.id)).state,'superseded');
});

test('aggregated operation ID filters apply on the server before cursor pagination',async t=>{
 const {store,questions,provider,input}=await fixture(t);await questions.register(provider);
 for(let index=0;index<9;index++)await questions.create(provider,{...input,key:'operation-range-'+index,operationId:['first-op','second-op','unrelated-op'][index%3]});
 const authority=new BackgroundModelAuthorization(store,()=>[]),modelAuthorizationHost=new ModelAuthorizationHost(authority,store,new MaterialStore(store));t.after(()=>authority.close());
 const app=Fastify();t.after(()=>app.close());app.setErrorHandler((error,_request,reply)=>reply.code(error.name==='ZodError'?400:(error as {statusCode?:number}).statusCode??500).send({error:error.message}));registerOwnerQuestionRoutes(app,questions,{modelAuthorization:modelAuthorizationHost,availableModelConnections:()=>[],credential:()=>false});
 const ids:string[]=[];let cursor:string|undefined;do{const query=new URLSearchParams({operationIds:JSON.stringify(['first-op','second-op']),state:'open,deferred',limit:'2',...(cursor?{cursor}:{})});const response=await app.inject({url:'/api/owner-questions?'+query});assert.equal(response.statusCode,200);const page=response.json();assert.ok(page.items.every((question:{operationId:string})=>['first-op','second-op'].includes(question.operationId)));ids.push(...page.items.map((question:{id:string})=>question.id));cursor=page.nextCursor??undefined;}while(cursor);
 assert.equal(ids.length,6);assert.equal(new Set(ids).size,6);assert.equal((await app.inject({url:'/api/owner-questions?operationIds=invalid-json'})).statusCode,400);
});

test('provider effects must leave a valid current record before the host commits personal prose',async t=>{
 const {store,questions,provider,input}=await fixture(t);await store.db.exec('CREATE TABLE generated_validated_effects(id TEXT PRIMARY KEY)');provider.validate=record=>!(record.context as {invalid?:boolean}).invalid;provider.answer=()=>({kind:'continued',continuationId:'invalid-record'});provider.commit=async record=>{record.context={invalid:true};await store.db.run('INSERT INTO generated_validated_effects VALUES($1)', ['rollback']);};await questions.register(provider);const question=await questions.create(provider,input);
 await assert.rejects(questions.reply(question.id,answer(1)),/continuation failed current validation/);assert.equal((await questions.get(question.id)).revision,1);assert.equal((await store.db.get('SELECT count(*) n FROM generated_validated_effects'))!.n,0);assert.equal((await store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
});

test('question payloads, dependencies, reply receipts and material declarations join the transactional storage ledger',async t=>{
 const {store,id,questions,provider,input}=await fixture(t);await questions.register(provider);const question=await questions.create(provider,input);await questions.reply(question.id,answer(1));
 const materials=new MaterialStore(store),material=await materials.publish({id:materialId('generated','ledger'),kind:'mote.file',schemaVersion:1,title:'Generated ledger material',origin:{sourceId:'generated',externalId:'ledger'},members:[{id:'original',kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated original without person identifiers.',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 await materials.declareContext(material.id,material.revision,{id:question.id,question:'Generated source question',answer:'Generated owner declaration'});await store.logicalBytes();
 for(const table of ['owner_questions','evidence_links','owner_question_replies','context_annotations'])assert.ok(await store.tableBytes(table)>0,table);
 const before=await store.tableBytes('owner_questions');await store.delete(id);assert.ok(await store.tableBytes('owner_questions')<before,'private retirement updates ledger immediately');assert.equal(await store.tableBytes('context_annotations'),0,'forgotten material declaration is accounted on cascade');
});

test('material declarations survive reopen without changing attribution identity, and material forgetting scrubs anchorless questions',async t=>{
 const {store,questions,provider,input}=await fixture(t);const materials=new MaterialStore(store),material=await materials.publish({id:materialId('generated','private-declaration'),kind:'mote.file',schemaVersion:1,title:'Generated private material',origin:{sourceId:'generated',externalId:'private-declaration'},members:[],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated unanchored original.',memberIds:[]}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const id=randomUUID(),updated=await materials.declareContext(material.id,material.revision,{id,question:'Generated private declaration question',answer:'Generated private owner declaration'});
 const restarted=new MaterialStore(store);assert.equal((await restarted.get(material.id))!.revision,updated.revision);assert.equal((await restarted.get(material.id))!.attributionContext?.itemAnnotations?.[0].note,'Generated private owner declaration');
 const host=new OwnerQuestions(store);await host.register(provider);const question=await host.create(provider,{...input,materialId:material.id,materialRef:updated.ref,dependencyIds:[]});await restarted.forget(material.id);
 // Epoch 8 hard forget erases the private row, including its superseded
 // shell. Non-destructive retirement is covered separately below.
 assert.equal(await store.db.get('SELECT json FROM owner_questions WHERE id=$1',[question.id]),undefined);
 await assert.rejects(host.get(question.id),{statusCode:404});
 assert.equal(await store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='owner_question' AND owner_id=$1",[question.id]),undefined);
 assert.equal((await store.db.get('SELECT count(*) n FROM context_annotations'))!.n,0);
});

test('non-destructive material evidence invalidation retires open questions while preserving answered questions and declarations',async t=>{
 const {store,id,provider,input}=await fixture(t);
 provider.answer=()=>({kind:'continued',continuationId:'snapshot:once'});
 const materials=new MaterialStore(store);
 const host=new OwnerQuestions(store);
 await host.register(provider);
 const material=await materials.publish({id:materialId('generated','answered-snapshot'),kind:'mote.file',schemaVersion:1,title:'Generated snapshot material',origin:{sourceId:'generated',externalId:'answered-snapshot'},members:[{id:'original',kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated original content.',memberIds:['original']}],coverage:{state:'complete'},artifacts:[{key:'body',state:'ready'}],fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const anchorIds=await materials.evidenceIds(material.ref);
 const answeredQ=await host.create(provider,{...input,key:'answered-q',materialId:material.id,materialRef:material.ref,dependencyIds:anchorIds});
 const openQ=await host.create(provider,{...input,key:'open-q',materialId:material.id,materialRef:material.ref,dependencyIds:anchorIds});
 assert.equal((await host.reply(answeredQ.id,answer(1))).state,'answered');
 await materials.declareContext(material.id,material.revision,{id:answeredQ.id,question:'Generated source question',answer:'Generated preserved declaration'});
 await store.retireMaterialEvidenceRevisions([anchorIds[0]]);
 assert.equal((await store.db.get("SELECT current FROM material_state WHERE kind='material_evidence' AND content_text=$1",[anchorIds[0]]))!.current,false);
 assert.equal((await host.get(openQ.id)).state,'superseded','unanswered questions still retire when evidence updates');
 assert.equal((await host.get(answeredQ.id)).state,'answered','already-answered questions remain historical snapshots');
 assert.equal((await store.db.get("SELECT count(*) n FROM context_annotations WHERE target_type='item' AND target_id=$1", [material.id]))!.n,1,'owner annotations are preserved across non-destructive invalidation');
});
