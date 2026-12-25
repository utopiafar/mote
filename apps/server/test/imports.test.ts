import {openTestStore} from './helpers/pg-test-harness.js';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zipSync,Zip,ZipDeflate,ZipPassThrough} from 'fflate';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {SourceStore} from '../src/sources.js';
import {ImportStore,type ImportRuntime} from '../src/imports.js';
import {ExecutionEngine} from '../src/execution-engine.js';

const entry=(name:string,text:string)=>({name,dataBase64:Buffer.from(text).toString('base64')});
const item=(externalId='fixture-1')=>({externalId,revision:'v1',observedAt:'2026-09-15T12:00:00Z',kind:'file',layer:'original',title:'合成日记',text:'2020年的合成原文\n保留换行和引用。',document:{recordedAt:'2020-01-01T10:00:00Z',timeBasis:'recorded',contentRole:'authored'}});
async function fixture(t:any,runtime:ImportRuntime={}){const directory=mkdtempSync(join(tmpdir(),'mote-import-')),store=await openTestStore(directory),files=new ArchivedFileStore(store),sources=new SourceStore(store),imports=new ImportStore(store,files,sources,runtime),cleanup:Array<()=>Promise<void>>=[];t.after(async()=>{for(const close of cleanup.reverse())await close();await imports.stop();await store.close();await rm(directory,{recursive:true,force:true,maxRetries:3});});return {directory,store,files,sources,imports,cleanup};}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};}
async function runningStep(store:Store,kind:'imports.prepare'|'imports.commit',jobId:string){
 const row=await store.db.get("SELECT id FROM jobs WHERE kind=$1 AND (input#>>'{jobId}')=$2 AND state='running'", [kind,jobId]) as {id:string}|undefined;
 assert.ok(row,`Expected running ${kind} step`);return row.id;
}
function revoke(imports:ImportStore,stepId:string){(imports as unknown as {executor:{cancel:(id:string)=>void}}).executor.cancel(stepId);}
test('import creation survives lost responses and concurrent retries with one durable job',async t=>{
 const {imports,files,store,sources,cleanup}=await fixture(t),request={requestId:randomUUID(),files:[entry('first.txt','Generated first'),entry('second.txt','Generated second')]};
 const [first,concurrent]=await Promise.all([imports.create(request),imports.create(request)]);
 assert.equal(first.id,concurrent.id);assert.equal(first.files.length,2);assert.equal((await imports.list()).length,1);
 assert.equal((await imports.create(request)).id,first.id);
 const reopened=new ImportStore(store,files,sources);cleanup.push(()=>reopened.stop());assert.equal((await reopened.create(request)).id,first.id);
 assert.equal((await reopened.list()).length,1);assert.equal('createFingerprint' in first,false);
 await assert.rejects(reopened.create({...request,instruction:'Different intent'}),{statusCode:409});
 await reopened.delete(first.id);await assert.rejects(reopened.create(request),{statusCode:410});
 const next=await reopened.create({...request,requestId:randomUUID()});assert.notEqual(next.id,first.id);
});
test('import creation rejects conflicting concurrent request IDs before staging a second job',async t=>{
 const {imports}=await fixture(t),request={requestId:randomUUID(),files:[entry('first.txt','Generated first'),entry('second.txt','Generated second')]};
 const first=imports.create(request);
 await assert.rejects(imports.create({...request,files:[entry('other.txt','Different generated source')]}),{statusCode:409});
 await first;assert.equal((await imports.list()).length,1);
});
test('originals archive before model configuration without manufacturing parsed evidence',async t=>{
 const {imports,files,store,directory}=await fixture(t),job=await imports.create({files:[entry('unknown.xyz','synthetic bytes')]});
 assert.equal(job.status,'queued');assert.equal((await files.read(job.files[0].id)).toString(),'synthetic bytes');assert.equal((await store.list()).items.length,0);
 const result=await imports.prepare(job.id);assert.equal(result.status,'needs_configuration');assert.equal(result.preview,undefined);assert.equal(existsSync(join(directory,'imports',job.id,'inputs')),false);
 await assert.rejects(imports.confirm(job.id),{statusCode:409});
});
test('a failed scheduler and failed failure write reject preparation without a detached rejection or leaked waiter',async t=>{
 const {imports,store}=await fixture(t),job=await imports.create({files:[entry('generated.custom','Generated scheduler error')]});
 const internal=imports as unknown as {executor:ExecutionEngine;phaseWaiters:Map<string,Set<()=>void>>};
 const tick=internal.executor.tick,fail=internal.executor.fail;
 internal.executor.tick=async()=>{throw Error('Generated scheduler failure');};
 internal.executor.fail=()=>{throw Error('Generated failure persistence error');};
 try{
  await assert.rejects(imports.prepare(job.id),/Generated failure persistence error/);
  assert.equal(internal.phaseWaiters.size,0);
  assert.equal(store.db.inTransaction,false);
 }finally{internal.executor.tick=tick;internal.executor.fail=fail;}
});
test('large inline originals and portable backups validate without a regex stack overflow',async t=>{
 const {imports,files}=await fixture(t),bytes=Buffer.alloc(11_000_000,83),encoded=bytes.toString('base64');
 const job=await imports.create({files:[{name:'large-generated.bin',dataBase64:encoded}]});assert.equal(job.files.length,1);assert.deepEqual(await files.read(job.files[0].id),bytes);
 const portable=await files.exportPortable();assert.deepEqual(files.preparePortable(portable)[0].bytes,bytes);
 for(const invalid of ['A===','AAAA=','AA=A','AAAA\n','A A=','====',encoded.slice(0,-1)+'!']){
  await assert.rejects(imports.create({files:[{name:'invalid.bin',dataBase64:invalid}]}),/Invalid file base64/);
  assert.throws(()=>files.preparePortable([{...portable[0],dataBase64:invalid}]),/Invalid portable file base64/);
 }
});
test('generic model manifest previews, confirms, retains attachments and notifies only new IDs once',async t=>{
 const notified:string[][]=[];
 const {imports,store,files}=await fixture(t,{prepare:async({workspace,inputPaths,instruction})=>{
   assert.equal(instruction,'只导入原始日记');assert.equal(readFileSync(inputPaths[0],'utf8'),'synthetic diary');
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:[inputPaths[0]],attachments:[inputPaths[1]]})+'\n');
   return {summary:'1 条原始日记，配置文件未作为证据。',warnings:['合成配置仅保存在原始归档。']};
 },onImported:async(ids)=>{notified.push(ids);return {memoryJobId:'memory-fixture'};}});
 const job=await imports.create({instruction:'只导入原始日记',files:[entry('diary.any','synthetic diary'),entry('image.unknown','attachment bytes'),entry('settings.json','{"syntheticSecret":"not evidence"}')]});
 const preview=await imports.prepare(job.id);assert.equal(preview.status,'awaiting_confirmation');assert.equal(preview.preview?.count,1);assert.equal((await store.list()).items.length,0);
 const saved=await imports.confirm(job.id);assert.equal(saved.status,'completed');assert.equal(saved.progress.imported,1);assert.equal(saved.memoryJobId,'memory-fixture');assert.deepEqual(notified,[saved.captureIds]);
 assert.equal((await store.evidence(saved.captureIds))[0].ocrText,item().text);assert.equal((await store.evidence(saved.captureIds))[0].provenance?.document?.recordedAt,'2020-01-01T10:00:00Z');
 assert.equal((await files.listForCapture(saved.captureIds[0])).length,2);assert.equal((await store.search({query:'syntheticSecret'})).length,0);
 assert.equal((await imports.confirm(job.id)).status,'completed');assert.equal(notified.length,1);
});
test('automatic import follows an explicit confirmation judgment after host validation',async t=>{
 let decision:any={confidence:'high',ambiguous:false,requiresConfirmation:false,reason:'Generated mapping has one source identity and exact original text.'},warnings:string[]=[],includeDispositions=true,unsupported=false;
 const {imports,store}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(randomUUID()),evidencePaths:[inputPaths[0]],attachments:[]})+'\n');
   if(includeDispositions)writeFileSync(join(workspace,'dispositions.json'),JSON.stringify({items:inputPaths.map((path,index)=>({path,status:index?(unsupported?'unsupported':'excluded'):'parsed',reason:index?'Generated non-evidence original':'Generated source text'}))}));
   return {summary:'Generated parser assessment',warnings,reviewDecision:decision};
 }});
 const create=async(processing:'automatic'|'preview'='automatic',extra=false)=>imports.create({files:[entry('generated.custom','Synthetic source'),...(extra?[entry('generated-extra.custom','Synthetic non-evidence original')]:[])],processing});
 let job=await create();let result=await imports.prepare(job.id);
 assert.equal(result.status,'completed');assert.equal(result.reviewGate?.decision,'automatic');assert.equal(result.progress.imported,1);
 decision={confidence:'low',ambiguous:true,requiresConfirmation:false,reason:'The date-only interpretation follows the owner explanation, is low consequence and can be revised.'};warnings=['Exact time zone is unknown; the date interpretation remains separate from original timestamps.'];job=await create('automatic',true);result=await imports.prepare(job.id);
 assert.equal(result.status,'completed');assert.equal(result.reviewGate?.decision,'automatic');assert.equal(result.reviewGate?.reason,decision.reason);assert.deepEqual(result.warnings,warnings);assert.equal(result.dispositions?.counts.excluded,1);
 decision={confidence:'high',ambiguous:false,requiresConfirmation:true,reason:'A missing source subject would materially change attribution; owner clarification is required.'};job=await create();result=await imports.prepare(job.id);
 assert.equal(result.status,'awaiting_confirmation');assert.equal(result.reviewGate?.decision,'confirmation');assert.equal(result.reviewGate?.reason,decision.reason);
 warnings=[];decision={...decision,requiresConfirmation:false,reason:'The owner clarified the source subject.'};await imports.updateInstruction(job.id,'Generated source subject clarification');result=await imports.prepare(job.id);
 assert.equal(result.status,'completed');assert.equal(result.warnings.length,0);
 includeDispositions=false;job=await create();result=await imports.prepare(job.id);
 assert.equal(result.status,'awaiting_confirmation');assert.match(result.reviewGate?.reason??'',/every original/);assert.ok(result.warnings.some(w=>w.includes('per-file disposition')));
 includeDispositions=true;unsupported=true;job=await create('automatic',true);result=await imports.prepare(job.id);
 assert.equal(result.status,'awaiting_confirmation');assert.equal(result.dispositions?.counts.unsupported,1);assert.match(result.reviewGate?.reason??'',/not parsed/);
 unsupported=false;decision=undefined;job=await create();result=await imports.prepare(job.id);
 assert.equal(result.status,'awaiting_confirmation');assert.match(result.reviewGate?.reason??'',/did not provide/);
 decision={confidence:'high',ambiguous:false,requiresConfirmation:false};job=await create();result=await imports.prepare(job.id);
 assert.equal(result.status,'awaiting_confirmation');assert.match(result.reviewGate?.reason??'',/did not explain/);
 decision={confidence:'low',ambiguous:true,requiresConfirmation:false,reason:'Generated low-impact interpretation can be corrected.'};job=await create('preview');result=await imports.prepare(job.id);
 assert.equal(result.status,'awaiting_confirmation');assert.match(result.reviewGate?.reason??'',/manual preview/);
 assert.equal((await store.list()).items.length,3);
});
test('a valid empty manifest keeps original accounting and cannot confirm a zero-record success',async t=>{
 const {imports,files,store}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
  writeFileSync(join(workspace,'records.jsonl'),'');
  writeFileSync(join(workspace,'dispositions.json'),JSON.stringify({items:inputPaths.map(path=>({path,status:'excluded',reason:'Generated configuration is retained but is not searchable evidence'}))}));
  return {summary:'Generated original is excluded from searchable evidence',reviewDecision:{confidence:'high',ambiguous:false,requiresConfirmation:false,reason:'The generated original is not evidence'}};
 }});
 const job=await imports.create({processing:'automatic',files:[entry('generated.custom','Generated excluded bytes')]}),result=await imports.prepare(job.id);
 assert.equal(result.status,'unsupported');assert.equal(result.preview?.count,0);assert.equal(result.dispositions?.counts.excluded,1);assert.equal(result.dispositions?.counts.unsupported,0);
 assert.equal((await files.read(job.files[0].id)).toString(),'Generated excluded bytes');assert.deepEqual(result.captureIds,[]);assert.equal((await store.list()).items.length,0);
 await assert.rejects(imports.confirm(job.id),{statusCode:409});assert.equal((await imports.get(job.id)).status,'unsupported');
});
test('imports select only a configured pinned Python pack and do not fall back to model analysis',async t=>{
 let packCalls=0,modelCalls=0;
 const sourcePacks=new Map([['fixture.pack',{revision:'pinned-v1',prepare:async({workspace,inputPaths,instruction}:import('../src/imports.js').ImportPreparation)=>{
   assert.equal(instruction,'','Owner context does not override a fixed pack parser');
   packCalls++;writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:[inputPaths[0]],attachments:[]})+'\n');
   writeFileSync(join(workspace,'dispositions.json'),JSON.stringify({items:[{path:inputPaths[0],status:'parsed',reason:'Generated fixed parser'}]}));
   return {summary:'Generated fixed pack',reviewDecision:{confidence:'high' as const,ambiguous:false,requiresConfirmation:false,reason:'One exact mapping'}};
 }}]]);
 const {imports,store}=await fixture(t,{sourcePacks,prepare:async()=>{modelCalls++;throw Error('Model must not receive pack input');}});
 await assert.rejects(imports.create({sourcePackId:'missing.pack',files:[entry('input.custom','Generated')]}),{statusCode:409});
 assert.equal((await imports.list()).length,0);
 const instruction='  Generated owner context\nPreserve quotes as third-party speech.  ';
 const job=await imports.create({sourcePackId:'fixture.pack',instruction:'Initial generated context',processing:'automatic',files:[entry('input.custom','Generated')]});
 await imports.updateInstruction(job.id,instruction);
 const done=await imports.prepare(job.id);assert.equal(done.status,'completed');assert.equal(done.sourcePackId,'fixture.pack');assert.equal(packCalls,1);assert.equal(modelCalls,0);assert.equal((await store.list()).items.length,1);
 const {MaterialStore}=await import('../src/materials.js');
 const context=await new MaterialStore(store).contextForEvidence((await store.evidence(done.captureIds))[0]);
 assert.equal(context.itemAnnotations?.[0].note,instruction);assert.equal(context.itemAnnotations?.[0].revision,1);
 assert.equal(context.itemAnnotations?.[0].targetId,done.captureIds[0]);assert.equal(context.ownerRelation,'unknown');
 const pending=await imports.create({sourcePackId:'fixture.pack',files:[entry('other.custom','Generated other')]});
 sourcePacks.set('fixture.pack',{revision:'changed-v2',prepare:sourcePacks.get('fixture.pack')!.prepare});
 const blocked=await imports.prepare(pending.id);assert.equal(blocked.status,'needs_configuration');assert.match(blocked.error??'',/pinned Python Source Pack/);assert.equal(packCalls,1);assert.equal(modelCalls,0);
});
test('removing a source pack preserves completed imports and reviewed previews across restart',async t=>{
 const sourcePacks=new Map([['fixture.pack',{revision:'fixture-v1',prepare:async({workspace,inputPaths}:import('../src/imports.js').ImportPreparation)=>{
  writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:[inputPaths[0]],attachments:[inputPaths[1]]})+'\n');
  return {summary:'Generated reviewed import'};
 }}]]);
 const directory=mkdtempSync(join(tmpdir(),'mote-import-restart-')),store=await openTestStore(directory),files=new ArchivedFileStore(store),sources=new SourceStore(store),executor=new ExecutionEngine(store);
 const imports=new ImportStore(store,files,sources,{sourcePacks,executor}),instruction='Generated owner description';let restarted:ImportStore|undefined;
 t.after(async()=>{await restarted?.stop();await imports.stop();await executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const create=(name:string)=>imports.create({sourcePackId:'fixture.pack',processing:'preview',instruction,files:[entry(name+'.txt','Generated original'),entry(name+'.png','Generated image')]});
 const first=await create('completed'),firstPreview=await imports.prepare(first.id);assert.equal(firstPreview.status,'awaiting_confirmation');
 const complete=await imports.confirm(first.id);assert.equal(complete.status,'completed');
 const pending=await create('reviewed'),preview=await imports.prepare(pending.id);assert.equal(preview.status,'awaiting_confirmation');
 const queued=await create('queued');
 const before=(await store.evidence(complete.captureIds))[0];
 // The central host quiesces its shared executor before disposing import services.
 await executor.close();await imports.stop();
 restarted=new ImportStore(store,files,sources);
 assert.equal((await restarted.get(complete.id)).status,'completed');assert.deepEqual((await store.evidence(complete.captureIds))[0],before);
 const saved=await restarted.confirm(pending.id);assert.equal(saved.status,'completed');
 const row=(await store.evidence(saved.captureIds))[0];assert.equal(row.ocrText,item().text);assert.equal(row.provenance?.document?.recordedAt,item().document.recordedAt);
 assert.equal((await files.listForCapture(row.id)).length,2);assert.equal((await files.read(saved.files[1].id)).toString(),'Generated image');
 const {MaterialStore}=await import('../src/materials.js');assert.equal((await new MaterialStore(store).contextForEvidence(row)).itemAnnotations?.[0].note,instruction);
 const blocked=await restarted.prepare(queued.id);assert.equal(blocked.status,'needs_configuration');assert.match(blocked.error??'',/pinned Python Source Pack/);
 assert.equal((await files.read(blocked.files[0].id)).toString(),'Generated original');assert.deepEqual(blocked.captureIds,[]);
});
test('ZIP expands generic files and rejects traversal while retaining supplied original',async t=>{
 const {imports,files}=await fixture(t);const zip=zipSync({'folder/note.txt':Buffer.from('synthetic note'),'assets/data.bin':Buffer.from([0,1,2])});
 const job=await imports.create({files:[{name:'backup.zip',dataBase64:Buffer.from(zip).toString('base64')}]});assert.equal(job.archive.expandedFiles,2);assert.equal(job.files.length,3);assert.deepEqual(await files.read(job.files[0].id),Buffer.from(zip));
 const bad=zipSync({'../escape.txt':Buffer.from('bad path')});const rejected=await imports.create({files:[{name:'unsafe.zip',dataBase64:Buffer.from(bad).toString('base64')}]});assert.equal(rejected.status,'failed');assert.equal(rejected.files.length,1);assert.match(rejected.error!,/expansion failed/);
});
test('streamed ZIP data descriptors spanning reused read buffers preserve every original byte',async t=>{
 const {imports,files}=await fixture(t),pieces:Buffer[]=[],zip=new Zip((error,data)=>{if(error)throw error;pieces.push(Buffer.from(data));});
 let seed=17;const noise=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
 const bodies=[Buffer.alloc(63895,83),Buffer.from(Array.from({length:20000},noise)),Buffer.alloc(150000,84)];
 for(const [index,body] of bodies.entries()){
  const member=index===1?new ZipDeflate('compressed.txt'):new ZipPassThrough(index===0?'stored.bin':'tail.bin');zip.add(member);
  for(let at=0;at<body.length;at+=17003)member.push(body.subarray(at,at+17003),at+17003>=body.length);
 }
 zip.end();const bytes=Buffer.concat(pieces),job=await imports.create({files:[{name:'streamed.zip',dataBase64:bytes.toString('base64')}]});
 assert.equal(job.status,'queued',job.error);assert.equal(job.archive.expandedFiles,3);
 assert.deepEqual(await files.read(job.files.find(file=>file.relativePath.endsWith('/stored.bin'))!.id),bodies[0]);
 assert.deepEqual(await files.read(job.files.find(file=>file.relativePath.endsWith('/compressed.txt'))!.id),bodies[1]);
 assert.deepEqual(await files.read(job.files.find(file=>file.relativePath.endsWith('/tail.bin'))!.id),bodies[2]);
});
test('invalid manifests never partially import; original bytes survive and instructions can be revised',async t=>{
 let calls=0;const {imports,store}=await fixture(t,{prepare:async({workspace,inputPaths})=>{calls++;writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:inputPaths})+'\n'+(calls===1?'not json\n':''));return {summary:'synthetic parser output'};}});
 const job=await imports.create({files:[entry('fixture.json','{}')]});assert.equal((await imports.prepare(job.id)).status,'failed');assert.equal((await store.list()).items.length,0);
 await imports.updateInstruction(job.id,'重试通用解析');assert.equal((await imports.retry(job.id)).status,'awaiting_confirmation');assert.equal((await imports.confirm(job.id)).progress.imported,1);
});
test('manifest source paths and changed preview are rejected',async t=>{
 const {imports,directory,cleanup}=await fixture(t,{prepare:async({workspace})=>{writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:['../outside']})+'\n');return {summary:'bad fixture'};}});
 const job=await imports.create({files:[entry('fixture.txt','fixture')]});assert.equal((await imports.prepare(job.id)).status,'failed');assert.match((await imports.get(job.id)).error!,/outside/);
 const other=new ImportStore(imports.store,imports.files,imports.sources,{prepare:async({workspace,inputPaths})=>{writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:inputPaths})+'\n');return {summary:'valid fixture'};}});
 cleanup.push(()=>other.stop());await other.retry(job.id);writeFileSync(join(directory,'imports',job.id,'prepared.jsonl'),'changed');assert.equal((await other.confirm(job.id)).status,'failed');assert.match((await other.get(job.id)).error!,/preview changed/);
});
test('escaping records paths and invalid manifests fail the preview without publishing originals',async t=>{
 const outside=join(tmpdir(),'mote-generated-outside-'+randomUUID()+'.jsonl');
 let invalidManifest=false;
 const {imports,store,files}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
   if(invalidManifest){writeFileSync(join(workspace,'records.jsonl'),'{"generated":\n');return {summary:'Generated invalid manifest'};}
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:inputPaths})+'\n');
   writeFileSync(outside,JSON.stringify({item:item(),evidencePaths:inputPaths})+'\n');
   return {summary:'Generated escaping preview',recordsPath:outside};
 }});
 t.after(()=>rmSync(outside,{force:true}));
 const job=await imports.create({files:[entry('fixture.txt','Synthetic original')]});
 const escaping=await imports.prepare(job.id);
 assert.equal(escaping.status,'failed');assert.match(escaping.error!,/inside the import workspace/);
 assert.equal((await store.list()).items.length,0);assert.deepEqual(escaping.captureIds,[]);assert.equal((await files.read(job.files[0].id)).toString(),'Synthetic original');
 await imports.updateInstruction(job.id,'Generate an invalid records manifest');invalidManifest=true;
 const invalid=await imports.prepare(job.id);
 assert.equal(invalid.status,'failed');assert.match(invalid.error!,/Invalid JSON/);
 assert.equal((await store.list()).items.length,0);assert.deepEqual(invalid.captureIds,[]);assert.equal((await files.read(job.files[0].id)).toString(),'Synthetic original');
});
test('retry after memory callback failure resumes archive without duplicate captures',async t=>{
 let attempts=0;const {imports,store}=await fixture(t,{prepare:async({workspace,inputPaths})=>{writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:inputPaths})+'\n');return {summary:'one fixture'};},onImported:async ids=>{assert.equal(ids.length,1);if(++attempts===1)throw Error('synthetic temporary failure');return {memoryJobId:'recovered'};}});
 const job=await imports.create({files:[entry('fixture.txt','fixture')]});await imports.prepare(job.id);const failed=await imports.confirm(job.id);assert.equal(failed.status,'failed');assert.equal(failed.progress.imported,1);
 const result=await imports.retry(job.id);assert.equal(result.status,'completed');assert.equal(result.memoryJobId,'recovered');assert.equal((await store.list()).items.length,1);assert.equal(result.captureIds.length,1);
});
test('per-file dispositions expose unsupported originals and cannot contradict evidence selection',async t=>{
 let invalid=false;const {imports}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:[inputPaths[0]]})+'\n');
   writeFileSync(join(workspace,'dispositions.json'),JSON.stringify({items:inputPaths.map((path,index)=>({path,status:index?'unsupported':invalid?'excluded':'parsed',reason:index?'Synthetic binary needs another parser':'Synthetic authored text'}))}));
   return {summary:'One fixture parsed, another original retained.'};
 }});
 const job=await imports.create({files:[entry('entry.txt','synthetic text'),entry('binary.custom','binary fixture')]});const preview=await imports.prepare(job.id);
 assert.equal(preview.status,'awaiting_confirmation');assert.equal(preview.dispositions?.counts.unsupported,1);assert.equal(preview.dispositions?.counts.parsed,1);assert.ok(preview.warnings.some(w=>w.includes('unsupported')));
 invalid=true;await imports.updateInstruction(job.id,'test contradictory disposition');const rejected=await imports.prepare(job.id);assert.equal(rejected.status,'failed');assert.match(rejected.error!,/marked parsed/);
});
test('contradictory evidence dispositions fail atomically and an explicit retry reuses archived originals',async t=>{
 let invalid=true,calls=0;const {imports,files,store}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
  calls++;
  writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item('accepted-first'),evidencePaths:[inputPaths[0]]})+'\n\n'+JSON.stringify({item:item('conflicting-second'),evidencePaths:[inputPaths[1]]})+'\n');
  writeFileSync(join(workspace,'dispositions.json'),JSON.stringify({items:inputPaths.map((path,index)=>({path,status:invalid&&index?'attachment':'parsed',reason:'Generated fixture'}))}));
  return {summary:'Generated two-record preview'};
 }});
 const job=await imports.create({files:[entry('first.md','Generated first'),entry('second.md','Generated second')]});
 const failed=await imports.prepare(job.id);assert.equal(failed.status,'failed');assert.equal(calls,1,'No automatic model retry');
 assert.match(failed.error!,/manifest line 3, evidencePaths, status=attachment, expected=parsed, path="inputs\/second.md"/);
 assert.equal(failed.preview,undefined);assert.equal(failed.progress.imported,0);assert.equal((await store.list()).items.length,0);assert.deepEqual(failed.captureIds,[]);
 assert.equal((await files.read(job.files[0].id)).toString(),'Generated first');assert.equal((await files.read(job.files[1].id)).toString(),'Generated second');
 invalid=false;const preview=await imports.retry(job.id);assert.equal(preview.status,'awaiting_confirmation');assert.equal(preview.preview?.count,2);assert.equal(calls,2);
 assert.deepEqual(preview.files.map(file=>file.id),job.files.map(file=>file.id));assert.equal(preview.error,undefined);
 const completed=await imports.confirm(job.id);assert.equal(completed.status,'completed');assert.equal(completed.progress.imported,2);assert.equal((await store.list()).items.length,2);
});
test('record, attachments and progress commit together; partial failures resume exact new IDs',async t=>{
 const batches:string[][]=[];const {imports,files,store}=await fixture(t,{prepare:async({workspace,inputPaths})=>{writeFileSync(join(workspace,'records.jsonl'),['first','second'].map(id=>JSON.stringify({item:item(id),evidencePaths:inputPaths})).join('\n'));return {summary:'two fixtures'};},onImported:async ids=>{batches.push(ids);return {memoryJobId:'exact-batch'};}});
 const attach=files.attach.bind(files);let fail=true;
 files.attach=async (id,ids)=>{if(fail&&(await store.evidence([id]))[0].provenance?.externalId==='second'){fail=false;throw new Error('Synthetic interrupted attachment');}await attach(id,ids);};
 const job=await imports.create({files:[entry('two.txt','two synthetic records')]});await imports.prepare(job.id);const stopped=await imports.confirm(job.id);
 assert.equal(stopped.status,'failed');assert.equal(stopped.progress.processed,1);assert.equal((await store.list()).items.length,1);assert.equal(stopped.captureIds.length,1);
 const saved=await imports.retry(job.id);assert.equal(saved.progress.imported,2);assert.equal(saved.captureIds.length,2);assert.deepEqual(batches,[saved.captureIds]);assert.equal((await store.list()).items.length,2);
 const duplicate=await imports.create({files:[entry('two.txt','two synthetic records')]});await imports.prepare(duplicate.id);const again=await imports.confirm(duplicate.id);
 assert.equal(again.progress.duplicates,2);assert.deepEqual(again.captureIds,[]);assert.equal(batches.length,1);
});
test('revoked prepare worker cannot publish an old preview over a newer analysis',async t=>{
 const started=deferred(),release=deferred(),finished=deferred();let oldWorkspace='';
 const {imports,store,files,sources,directory,cleanup}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
   oldWorkspace=workspace;started.resolve();await release.promise;
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:{...item('old'),text:'Generated obsolete evidence'},evidencePaths:[inputPaths[0]]})+'\n');
   finished.resolve();return {summary:'Generated obsolete preview'};
 }});
 const job=await imports.create({files:[entry('generated.custom','Generated original')]});
 const successor=new ImportStore(store,files,sources,{prepare:async({workspace,inputPaths})=>{
   assert.notEqual(workspace,oldWorkspace);
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:{...item('new'),text:'Generated current evidence'},evidencePaths:[inputPaths[0]]})+'\n');
   return {summary:'Generated current preview'};
 }});
 cleanup.push(()=>successor.stop());const stale=imports.prepare(job.id);await started.promise;
 revoke(imports,await runningStep(store,'imports.prepare',job.id));await stale;
 await successor.updateInstruction(job.id,'Reanalyze generated source');
 const current=await successor.prepare(job.id);assert.equal(current.status,'awaiting_confirmation');
 assert.equal(current.summary,'Generated current preview');
 release.resolve();await finished.promise;await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal((await successor.get(job.id)).summary,'Generated current preview');
 const saved=await successor.confirm(job.id);
 assert.equal(saved.status,'completed');assert.equal(saved.captureIds.length,1);
 assert.equal((await store.evidence(saved.captureIds))[0]?.ocrText,'Generated current evidence');
 assert.equal((await store.search({query:'obsolete evidence'})).length,0);
 assert.equal(existsSync(join(directory,'imports',job.id,'prepared.jsonl')),true);
});

test('revoked commit worker cannot insert or advance a record after a new lease takes over',async t=>{
 const entered=deferred(),release=deferred();
 const {imports,store,files,sources,cleanup}=await fixture(t,{prepare:async({workspace,inputPaths})=>{
   writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item('fenced-record'),evidencePaths:[inputPaths[0]]})+'\n');
   return {summary:'Generated fenced preview'};
 }});
 const instruction='Generated owner context for this original only';
 const job=await imports.create({instruction,files:[entry('generated.custom','Generated original')]});
 await imports.prepare(job.id);
 const successor=new ImportStore(store,files,sources);
 cleanup.push(()=>successor.stop());// Pause outside the PostgreSQL commit transaction. Cancellation must
 // supersede this lease before the validated record can reach SourceStore.
 const records=imports['validatedRecords'].bind(imports);
 imports['validatedRecords']=async function*(...args){
   for await(const record of records(...args)){
     entered.resolve();await release.promise;yield record;
   }
 };
 const stale=imports.confirm(job.id);await entered.promise;
 assert.equal((await imports.cancel(job.id)).status,'cancelled');
 assert.equal((await store.list()).items.length,0);
 assert.equal((await store.db.get('SELECT count(*) n FROM context_annotations'))!.n,0,'revoked worker cannot attach a statement before its capture commit');
 const current=successor.retry(job.id);
 const saved=await current;release.resolve();await stale;
 assert.equal(saved.status,'completed');assert.equal(saved.progress.processed,1);
 assert.equal(saved.progress.imported,1);assert.equal(saved.captureIds.length,1);
 assert.equal((await store.list()).items.length,1);
 assert.equal((await files.listForCapture(saved.captureIds[0]!)).length,1);
 const {MaterialStore}=await import('../src/materials.js');
 assert.equal((await new MaterialStore(store).contextForEvidence((await store.evidence(saved.captureIds))[0])).itemAnnotations?.[0].note,instruction);
 assert.equal((await store.db.get('SELECT count(*) n FROM context_annotations'))!.n,1);
});
test('missing model runtime reports configuration state by error type and retains originals',async t=>{
 const {imports}=await fixture(t,{prepare:async()=>{const error=new Error('Choose a model first');error.name='AgentNotConfiguredError';throw error;}});
 const job=await imports.create({files:[entry('fixture.txt','synthetic')]});const result=await imports.prepare(job.id);assert.equal(result.status,'needs_configuration');assert.equal(result.files.length,1);
});
test('deleting an import preserves shared originals until the last owning job is removed',async t=>{
 const {imports,files,store,directory}=await fixture(t,{prepare:async({workspace,inputPaths})=>{writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:item(),evidencePaths:inputPaths})+'\n');return {summary:'one fixture'};}});
 const request={files:[entry('shared.txt','synthetic original')]},first=await imports.create(request),second=await imports.create(request);await imports.prepare(first.id);await imports.confirm(first.id);await imports.prepare(second.id);await imports.confirm(second.id);
 const file=first.files[0];assert.equal((await imports.delete(first.id)).retainedSharedSource,true);assert.equal((await store.list()).items.length,1);assert.equal((await files.read(file.id)).toString(),'synthetic original');
 const deleted=await imports.delete(second.id);assert.equal(deleted.captures,1);assert.equal(deleted.files,1);assert.equal((await store.list()).items.length,0);await assert.rejects(async ()=>await files.get(file.id),{statusCode:404});assert.equal(existsSync(join(directory,'files',file.hash)),false);
 const reuploaded=await imports.create(request);assert.notEqual(reuploaded.sourceId,first.sourceId);await imports.prepare(reuploaded.id);assert.equal((await imports.confirm(reuploaded.id)).progress.imported,1);
});
test('running imports cannot be deleted',async t=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});const {imports}=await fixture(t,{prepare:async()=>{await gate;return {summary:'No synthetic records'};}});
 const job=await imports.create({files:[entry('fixture.bin','fixture')]});const running=imports.prepare(job.id);await assert.rejects(async ()=>await imports.delete(job.id),{statusCode:409});release();await running;assert.equal((await imports.delete(job.id)).deleted,true);
});

test('ZIP checksum and truncation failures retain only the supplied original',async t=>{
 const {imports,files}=await fixture(t),zip=Buffer.from(zipSync({'note.txt':Buffer.from('Synthetic CRC evidence')},{level:0}));
 const corrupt=Buffer.from(zip);corrupt[30+Buffer.byteLength('note.txt')]^=1;
 for(const [name,bytes] of [['crc.zip',corrupt],['truncated.zip',zip.subarray(0,zip.length-10)]] as const){
  const job=await imports.create({files:[{name,dataBase64:bytes.toString('base64')}]});assert.equal(job.status,'failed');assert.equal(job.files.length,1);assert.equal(job.archive.expandedFiles,0);assert.deepEqual(await files.read(job.files[0].id),bytes);
 }
});

test('revoked ZIP expansion worker cannot add a child asset or import progress',async t=>{
 const {imports,files,store}=await fixture(t),original=files.putParts.bind(files);let failInitial=true,revoked=false;
 files.putParts=async (input,parts,size,authorize,register)=>{
   if(failInitial&&input.relativePath?.includes('.contents/'))throw Error('Generated interrupted expansion');
   const file=await original(input,parts,size,authorize,register);
   if(!revoked&&input.relativePath?.includes('.contents/')){revoked=true;revoke(imports,await runningStep(store,'imports.prepare',job.id));}
   return file;
 };
 const zip=Buffer.from(zipSync({'child.txt':Buffer.from('Generated child original')}));
 const job=await imports.create({files:[{name:'generated.zip',dataBase64:zip.toString('base64')}]});
 assert.equal(job.status,'failed');failInitial=false;
 const assetCount=(await store.db.get('SELECT COUNT(*) AS n FROM assets'))!.n;
 const saved=await imports.retry(job.id);
 assert.equal(revoked,true);assert.notEqual(saved.status,'completed');
 assert.equal((await store.db.get('SELECT COUNT(*) AS n FROM assets'))!.n,assetCount);
 assert.equal((await store.db.get("SELECT COUNT(*) AS n FROM items WHERE kind='archived_file'"))!.n,1);
 assert.equal((await imports.get(job.id)).archive.expandedFiles,0);
});

test('400 generated ZIP files recover an interrupted staging batch with stable original and child identities',async t=>{
 const {imports,files,store,sources,cleanup}=await fixture(t),entries=Object.fromEntries(Array.from({length:400},(_,i)=>['day-'+i+'.txt',Buffer.from(new Date(Date.UTC(2024,0,1+i)).toISOString()+' Synthetic daily source '+i)])),zip=Buffer.from(zipSync(entries));
 const put=files.putParts.bind(files);let staged=0,fail=true;
 files.putParts=async (input,parts,size,...options)=>{if(input.relativePath?.includes('.contents/')&&++staged===28&&fail){fail=false;throw Object.assign(new Error('Generated interrupted staging'),{statusCode:507});}return await put(input,parts,size,...options);};
 const job=await imports.create({files:[{name:'days.zip',dataBase64:zip.toString('base64')}]});assert.equal(job.status,'failed');assert.equal(job.archive.expandedFiles,27);
 const ids=new Map(job.files.map(file=>[file.relativePath,file.id]));files.putParts=put;
 const resumed=new ImportStore(store,files,sources);cleanup.push(()=>resumed.stop());const done=await resumed.retry(job.id);assert.equal(done.status,'needs_configuration');assert.equal(done.archive.expandedFiles,400);assert.equal(done.files.length,401);
 for(const file of done.files){if(ids.has(file.relativePath))assert.equal(file.id,ids.get(file.relativePath));if(file.relativePath!=='days.zip')assert.deepEqual(await files.read(file.id),entries[file.relativePath.slice('days.zip.contents/'.length)]);}
 assert.deepEqual(await files.read(done.files[0].id),zip);assert.equal((await store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,401);
});

test('plain decoding is exclusive while its worker runs and preserves Unicode across decoder boundaries',async t=>{
 const {imports,store}=await fixture(t),text='x'.repeat(23999)+'🌱'+'合成资料'.repeat(12000),job=await imports.create({files:[entry('unicode.txt',text)],processing:'automatic'});
 const pending=imports.prepare(job.id);await assert.rejects(imports.prepare(job.id),{statusCode:409});await assert.rejects(async ()=>await imports.delete(job.id),{statusCode:409});
 const done=await pending;assert.equal(done.status,'completed');assert.ok(done.progress.total>1);const records=await Promise.all(done.captureIds.map(async id=>(await store.evidence([id]))[0]));
 assert.equal(records.map(record=>record.ocrText).join(''),text);assert.ok(records.every(record=>!/[\uD800-\uDBFF]$/.test(record.ocrText)));assert.equal(done.progress.total,records.length);
});


test('directory imports skip hidden trees and AppleDouble files before archiving originals',async t=>{
 const {imports,files}=await fixture(t),directory=mkdtempSync(join(tmpdir(),'mote-hidden-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 mkdirSync(join(directory,'notes','.obsidian'),{recursive:true});
 for(const name of ['.hidden.md','notes/.obsidian/workspace.json','notes/._note.md','notes/.DS_Store'])
  writeFileSync(join(directory,name),'Hidden fixture');
 writeFileSync(join(directory,'notes/note.md'),'Visible');
 const job=await imports.create({directory,processing:'preview'});
 assert.deepEqual(job.files.map(file=>file.relativePath),['notes/note.md']);
 assert.equal(job.archive.files,1);
 assert.equal((await files.read(job.files[0].id)).toString(),'Visible');
});

test('directory staging streams originals and rejects a file changed after enumeration',async t=>{
 const {imports,files}=await fixture(t),directory=mkdtempSync(join(tmpdir(),'mote-directory-fixture-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const path=join(directory,'note.txt');writeFileSync(path,'Original fixture');const put=files.putParts.bind(files);let changed=false;
 files.putParts=async (input,parts,size,...options)=>{if(!changed){changed=true;writeFileSync(path,'Replaced fixture');}return await put(input,parts,size,...options);};
 await assert.rejects(imports.create({directory,processing:'automatic'}),{statusCode:409});assert.equal((await imports.list())[0].status,'failed');assert.equal((await imports.list())[0].files.length,0);
 files.putParts=put;const job=await imports.create({directory,processing:'automatic'});assert.equal((await imports.prepare(job.id)).status,'completed');assert.equal((await files.read(job.files[0].id)).toString(),'Replaced fixture');
 symlinkSync(path,join(directory,'linked.txt'));await assert.rejects(imports.create({directory}),/symbolic links/);
});

test('decoder upgrades preserve legacy source versions while bounding the former oversized final Unicode segment',async t=>{
 const {imports,files,sources,store}=await fixture(t),text='x'.repeat(23999)+'🌱'+'y'.repeat(23999),file=await files.put({name:'legacy.txt',bytes:Buffer.from(text)});
 const job=await imports.create({archivedFileIds:[file.id],processing:'automatic'});
 await sources.register({id:job.sourceId,name:'Legacy fixture',kind:'upload',deviceId:'mote-import',platform:'import',retention:'archive'});
 const legacy=await sources.upsert(job.sourceId,{externalId:'legacy.txt:1',revision:file.hash,observedAt:'2024-01-01T00:00:00Z',title:'legacy.txt',text:text.slice(23999),kind:'file',layer:'original'});
 const done=await imports.prepare(job.id);assert.equal(done.status,'completed');assert.equal(done.progress.total,3);assert.deepEqual(await store.evidence([legacy.id]),[]);assert.equal((await store.historicalEvidence([legacy.id]))[0].ocrText,text.slice(23999));
 const current=await Promise.all(done.captureIds.map(async id=>(await store.evidence([id]))[0]));assert.ok(current.every(record=>record.ocrText.length<=24000));assert.equal(current.map(record=>record.ocrText).join(''),text);assert.notEqual((await sources.getItem(job.sourceId,'legacy.txt:1'))!.captureId,legacy.id);
 const replay=await imports.create({archivedFileIds:[file.id],processing:'automatic'}),again=await imports.prepare(replay.id);assert.equal(again.progress.duplicates,3);
});

test('cancel before prepare remains stopped until explicit retry, including direct late phase entry',async t=>{
 let calls=0;const {imports,files}=await fixture(t,{prepare:async()=>{calls++;return {summary:'Generated empty'};}});
 const job=await imports.create({files:[entry('generated.custom','Generated original')]});
 assert.equal((await imports.cancel(job.id)).status,'cancelled');
 assert.equal((await imports.prepare(job.id)).status,'cancelled');
 assert.equal((await imports.confirm(job.id)).status,'cancelled');
 assert.equal(calls,0);assert.equal((await files.read(job.files[0].id)).toString(),'Generated original');
 await imports.retry(job.id);assert.equal(calls,1);
});

test('missing and non-directory sources return actionable codes before creating an import',async t=>{
 const {imports}=await fixture(t),directory=mkdtempSync(join(tmpdir(),'mote-directory-errors-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
 await assert.rejects(imports.create({directory:join(directory,'missing')}),{statusCode:422,code:'import_directory_missing'});
 const path=join(directory,'generated.txt');writeFileSync(path,'Generated original');
 await assert.rejects(imports.create({directory:path}),{statusCode:422,code:'import_directory_required'});
 assert.equal((await imports.list()).length,0);
});

for(const phase of ['archiving','expansion','partial archive'])test('owner cancellation during initial '+phase+' survives a late creator and restart',async t=>{
 const {imports,files,store,sources,cleanup}=await fixture(t),requestId=randomUUID(),entered=deferred(),release=deferred();
 const original=files.put.bind(files),get=files.get.bind(files);
 if(phase!=='expansion')t.mock.method(files,'put',async (input,register)=>{
   if(input.name==='second.txt'){entered.resolve();await release.promise;}
   return original(input,register);
 });
 else t.mock.method(files,'get',async id=>{entered.resolve();await release.promise;return get(id);});
 const supplied=[entry('first.txt','Generated first'),entry('second.txt','Generated second')];
 if(phase==='partial archive')supplied.push(entry('third.txt','Unsubmitted'));
 const creating=imports.create({requestId,files:supplied});
 await entered.promise;
 try{assert.equal((await imports.cancel(requestId)).status,'cancelled');}finally{release.resolve();}
 assert.equal((await creating).status,'cancelled');
 await imports.stop();
 let calls=0;
 const resumed=new ImportStore(store,files,sources,{prepare:async()=>{calls++;return {summary:'Generated explicit retry'};}});
 cleanup.push(()=>resumed.stop());
 assert.equal((await resumed.get(requestId)).status,'cancelled');
 assert.equal((await resumed.prepare(requestId)).status,'cancelled');
 assert.deepEqual(await resumed.queuedIds(),[]);assert.equal(calls,0);
 if(phase==='partial archive'){
   await assert.rejects(resumed.retry(requestId),/upload the complete input again/i);
   assert.equal(calls,0);assert.equal((await resumed.get(requestId)).status,'cancelled');
   assert.equal((await resumed.delete(requestId)).deleted,true);
 }else{
   assert.equal((await resumed.retry(requestId)).status,'unsupported');
   assert.equal(calls,1);
 }
});

test('cancelling initial ZIP expansion before member publication leaves only the registered upload',async t=>{
 const {imports,files,store}=await fixture(t),requestId=randomUUID(),entered=deferred(),release=deferred();
 const zip=Buffer.from(zipSync({'late.txt':Buffer.from('Generated late member')}));
 const put=files.putParts.bind(files);
 t.mock.method(files,'putParts',async (...args:Parameters<typeof put>)=>{
   if(args[0].name.endsWith('late.txt')){entered.resolve();await release.promise;}
   return put(...args);
 });
 const creating=imports.create({requestId,files:[{name:'generated.zip',dataBase64:zip.toString('base64')}]});
 await entered.promise;
 try{assert.equal((await imports.cancel(requestId)).status,'cancelled');}finally{release.resolve();}
 const cancelled=await creating;
 assert.equal(cancelled.status,'cancelled');
 assert.equal(cancelled.files.length,1);
 assert.deepEqual(await files.read(cancelled.files[0].id),zip);
 assert.deepEqual(await store.db.all("SELECT id FROM items WHERE kind='archived_file'"),[{id:cancelled.files[0].id}]);
 await imports.delete(requestId);await files.sweepOrphans();
 assert.deepEqual(await store.db.all("SELECT id FROM items WHERE kind='archived_file'"),[]);
 assert.deepEqual(await store.db.all('SELECT hash FROM assets'),[]);
});
