import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openManagedPostgres} from '../src/pg-runtime.js';
import {DatabaseSync} from 'node:sqlite';
import {buildApp,type QueryAgent} from '../src/app.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-mvp-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}});
const result=()=>({answer:'Generated current answer',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids:[]}});
const inactive:QueryAgent={configured:false,close:async()=>{},query:async()=>{throw Error('No model call expected');}};
async function until(read:()=>boolean|Promise<boolean>){const deadline=Date.now()+15000;while(Date.now()<deadline){if(await read())return;await new Promise(resolve=>setTimeout(resolve,20));}throw Error('Generated lifecycle did not settle');}

test('epoch 3 is rejected before schema or originals are changed',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-old-baseline-')),path=join(directory,'mote.sqlite'),db=new DatabaseSync(path);
 db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO settings VALUES('backend_epoch','3');CREATE TABLE preserved(body TEXT);INSERT INTO preserved VALUES('Generated old fixture');");db.close();
 t.after(()=>rmSync(directory,{recursive:true,force:true}));const before=readFileSync(path);
 await assert.rejects(Store.open(directory,{databaseUrl:''}),{code:'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED',statusCode:409});assert.deepEqual(readFileSync(path),before);assert.equal(existsSync(join(directory,'files')),false);assert.equal(existsSync(join(directory,'blobs')),false);
});

test('fresh app installs current defaults and intake projections before receiving originals',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-fresh-baseline-')),node=await buildApp(config(directory),{agent:inactive,backgroundWorker:false});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 assert.equal(node.processing.imageDefault().profile.processorId,'image.http');assert.equal(node.lifecycle.settings().extraction.enabled,true);
 await assert.rejects(async()=>await node.lifecycle.save({revision:node.configService.revision,settings:{...node.lifecycle.settings(),extraction:{...node.lifecycle.settings().extraction,enabled:false}}}));
 await assert.rejects(async ()=>await node.sourcePipelines.configure('generated',{memory:false}));
 await assert.rejects(async ()=>await node.queryRuns.start(randomUUID(),{}),{statusCode:400});
 assert.equal((await node.store.db.get("SELECT count(*) n FROM runtime_state WHERE key IN ('model-budgets','image-policy-migrated')"))!.n,0);
 assert.equal((await node.store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND (relname LIKE 'model_budget_%' OR relname='processing_usage')"))!.n,0);
 const bytes=await (await import('sharp')).default({create:{width:16,height:16,channels:3,background:'#6699cc'}}).png().toBuffer(),id=randomUUID();
 await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'screen',capturedAt:new Date().toISOString(),durationMs:0,imageMime:'image/png',imageBase64:bytes.toString('base64')});
 assert.equal((await node.store.db.get("SELECT (metadata_json->>'auto_eligible')::int AS auto_eligible FROM pipeline_work_queue WHERE kind='image_input' AND item_id=$1", [id]))!.auto_eligible,1);
 assert.equal((await node.store.db.get("SELECT count(*) n FROM pipeline_work_queue WHERE kind='image_input'"))!.n,1);
});

test('current HTTP query timeout and cancellation fence uncooperative late answers',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-current-deadline-'));let release!:()=>void;
 const held=new Promise<void>(resolve=>release=resolve),signals:AbortSignal[]=[];
 const node=await buildApp(config(directory),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{signals.push(input.signal!);await held;return result();}}});
 t.after(async()=>{release();await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const expired=randomUUID(),cancelled=randomUUID(),headers={authorization:'Bearer generated-mvp-owner'};
 await withFixtureOwnerModelWork(node,async()=>await node.queryRuns.start(expired,{question:'Generated deadline'},{timeoutMs:5000}));await until(()=>signals.length>0);await until(async ()=>(await node.queryRuns.get(expired)).status!=='running');
 assert.equal((await node.queryRuns.get(expired)).error?.code,'timeout');
 const accepted=await node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:cancelled,input:{question:'Generated cancel'}}});assert.equal(accepted.statusCode,202,accepted.body);
 assert.equal((await node.app.inject({method:'POST',url:'/api/query-runs/'+cancelled+'/cancel',headers})).json().status,'cancelled');
 release();await new Promise(resolve=>setTimeout(resolve,50));
 for(const id of [expired,cancelled])assert.equal((await node.queryRuns.get(id)).turnId,undefined);
 assert.equal((await node.store.db.get('SELECT count(*) n FROM conversation_turns'))!.n,0);assert.ok(signals[0].aborted);
});

test('current backup restores a durable query and never repeats its completed answer',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mote-current-query-backup-')),source=join(root,'source'),backup=join(root,'backup'),target=join(root,'target'),id=randomUUID();let entered=false,calls=0;
 let node=await buildApp(config(source),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{entered=true;await new Promise(resolve=>input.signal!.addEventListener('abort',resolve,{once:true}));throw input.signal!.reason;}}});
 t.after(async()=>{await node.app.close();rmSync(root,{recursive:true,force:true});});
 // Only conversation-backed work is durable. Standalone interrupted
 // query runs are terminal and have a separate regression in pg-queries.
 const headers={authorization:'Bearer generated-mvp-owner'};
 const main=await node.app.inject({url:'/api/conversations/main',headers});
 assert.equal(main.statusCode,200,main.body);
 const conversationId=main.json().id;
 const accepted=await node.app.inject({method:'POST',url:'/api/conversations/messages',headers,
   payload:{conversationId,clientRequestId:id,question:'Generated saved question',scope:{kind:'all'}}});
 assert.equal(accepted.statusCode,202,accepted.body);
 const turnId=accepted.json().id;
 await until(()=>entered);
 const runId=(await node.conversations.message(turnId)).runId;assert.ok(runId);
 await node.app.close();
 // The durable query and its execution lease live in PostgreSQL. Exercise
 // pg_dump and pg_restore against distinct managed data directories.
 const original=await openManagedPostgres({dataDir:source,databaseUrl:''});
 try{await original.dumpDatabase(backup);}finally{await original.stop();}
 const restored=await openManagedPostgres({dataDir:target,databaseUrl:''});
 try{await restored.restoreDatabase(backup);}finally{await restored.stop();}
 const agent:QueryAgent={configured:true,close:async()=>{},query:async()=>{calls++;return result();}};
 node=await buildApp(config(target),{agent,backgroundWorker:false});await node.app.ready();
 await until(async ()=>(await node.conversations.message(turnId)).status==='completed');
 const receipt=await node.queryRuns.get(runId);
 assert.equal(receipt.status,'completed');assert.equal(receipt.turnId,turnId);assert.equal(calls,1);
 await node.app.close();
 node=await buildApp(config(target),{agent,backgroundWorker:false});await node.app.ready();
 assert.equal((await node.queryRuns.get(runId)).turnId,turnId);
 const saved=await node.conversations.get(conversationId);
 assert.deepEqual(saved.turns.map(turn=>[turn.id,turn.result?.answer]),[[turnId,'Generated current answer']]);
 assert.equal(calls,1);
});
