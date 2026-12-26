import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {captureSchema} from '@mote/shared';
import {ContextAnnotationStore} from '../src/context-annotations.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {InsightRuns} from '../src/insight-runs.js';
import {IngressService} from '../src/ingress.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';

const at='2026-10-01T00:00:00Z',description='  Generated auxiliary owner description.\nExact wording.  ';
const capture=()=>captureSchema.parse({id:randomUUID(),deviceId:'generated-auxiliary-phone',deviceName:'Generated auxiliary phone',platform:'android',source:'note',durationMs:0,capturedAt:at,ocrText:'Generated auxiliary original note',metadata:{version:1,observedAt:at,ownerDescription:description}});

import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';

// The first index after insight_runs faults the same transaction that installs
// the review journal. Construction no longer owns a separate schema plan.
test('a late failure rolls back the Insight journal and retries without legacy declarations',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await checkInstallRetry(db,'usage_tool_window',true);
 const names=new Set((await schemaSnapshot(db)).map(row=>row.name));
 assert.ok(names.has('insight_runs'));assert.equal(names.has('record_context_declarations'),false);
 assert.deepEqual(await db.all('SELECT * FROM insight_runs'),[]);
});

function draft(ids:string[]):MaterialDraft {
 const sourceId='generated-auxiliary-material',externalId='generated-auxiliary-note';
 return {id:materialId(sourceId,externalId),origin:{sourceId,externalId},title:'Generated auxiliary notes',kind:'mote.note',schemaVersion:1,
  members:ids.map(id=>({id,kind:'capture',ref:'capture:'+id})),blocks:ids.map((id,index)=>({id:'body-'+index,kind:'text',format:'plain',text:'Generated auxiliary original note',memberIds:[id],evidenceContext:{observedAt:at,document:{}}})),
  artifacts:[],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
}

test('Ingress record context, Material publication and an Insight review share one real durable chain',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-auxiliary-chain-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store),ingress=new IngressService(store,sources,files),executor=new ExecutionEngine(store),runs=new InsightRuns(store,{executor});
 t.after(async()=>{await runs.close();await executor.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 const input=capture(),receipt=await ingress.capture(input);assert.equal(receipt.duplicate,false);assert.equal(receipt.id,input.id);
 const annotation=await new ContextAnnotationStore(store).get('item',input.id);assert.equal(annotation?.note,description);
 const material=await materials.publish(draft([input.id]));assert.equal((await materials.read(material.ref)).spans[0].attributionContext.itemAnnotations?.[0].targetId,input.id);
 const id=randomUUID(),resultRunId=randomUUID();
 const result=await runs.perform(id,{prompt:'Generated auxiliary review'},async(observe,signal,snapshot)=>{
  signal.throwIfAborted();observe({stage:'tool',tool:'materials',count:1});
  const read=await materials.read(material.ref);return {answer:JSON.stringify({title:'Generated auxiliary report',markdown:read.text,html:`<p>${read.text}</p>`}),citations:[],trace:[],runId:resultRunId,snapshot};
 });
 assert.equal(result.runId,resultRunId);assert.equal((await runs.get(id)).status,'completed');
 const detail=await runs.detail(id);assert.equal(detail.status,'completed');assert.equal(detail.result?.runId,resultRunId);
 assert.match(String(detail.result?.answer),/Generated auxiliary original note/);assert.equal((await store.insights()).items.length,1);
 assert.equal((await store.db.get('SELECT count(*) n FROM insight_runs'))!.n,1);
 assert.equal((await store.db.get('SELECT count(*) n FROM context_annotations'))!.n,1);
});
