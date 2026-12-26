import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {UsageLedger,estimateCost,usageTotals} from '../src/usage.js';
const price={provider:'fixture',model:'fixture-model',currency:'USD' as const,input:2,output:8,cacheRead:0.5,cacheWrite:3};
const tokens={requests:2,reportedRequests:2,inputTokens:1000000,outputTokens:100000,cacheReadTokens:500000,cacheWriteTokens:100000,totalTokens:1100000,reasoningTokens:50000};
test('usage checks the consumer after other staged writes and rolls back released savepoints on revocation',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-usage-commit-')),store=await openTestStore(dir),ledger=new UsageLedger(store);
 t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 await ledger.ready();
 let revoked=false;
 const view=new UsageLedger(ledger,()=>{if(revoked)throw Object.assign(Error('generated release'),{statusCode:503});});
 await assert.rejects(store.db.transaction(async()=>{
   await view.setPrice(price);
   const meter=view.start('fixture','fixture-model','pending');
   await meter.update(tokens);await meter.finish('completed');
   assert.equal((await store.db.get('SELECT count(*) AS n FROM model_usage'))!.n,1);
   store.db.beforeCommit(async()=>{await store.db.get('SELECT 1');revoked=true;});
 }),{statusCode:503});
 assert.equal(revoked,true);
 assert.deepEqual(await store.db.get('SELECT (SELECT count(*) FROM model_usage) AS receipts,(SELECT count(*) FROM model_prices) AS prices'),{receipts:0,prices:0});
 // Aborting a savepoint must also discard its pending authorization check.
 revoked=false;
 await store.db.transaction(async()=>{
   await assert.rejects(store.db.transaction(async()=>{
     await view.setPrice(price);throw Error('abort inner price');
   }),/abort inner price/);
   revoked=true;
   await ledger.setPrice({...price,input:3});
 });
 assert.deepEqual((await store.db.get('SELECT json FROM model_prices'))!.json,{...price,input:3});
});
test('operation totals include all research/writer/reviewer fragments and keep elapsed and cumulative model time distinct',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-operation-usage-')),store=await openTestStore(dir),ledger=new UsageLedger(store);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 for(const [index,moduleId] of ['query.research','query.writer','query.review'].entries()){
  const meter=ledger.start('fixture','fixture-model','query',{operationId:'query:generated',moduleId});await meter.update(tokens);const receipt=await meter.finish('completed');receipt.createdAt=new Date(Date.parse('2026-10-14T00:00:00Z')+index*500).toISOString();receipt.durationMs=1000;await store.db.run('UPDATE model_usage SET created_at=$1,json=$2 WHERE id=$3', [receipt.createdAt,JSON.stringify(receipt),receipt.id]);
 }
 await ledger.start('fixture','fixture-model','query',{operationId:'query:unrelated'}).finish('completed');
 const result=await ledger.operation('query:generated','2026-10-14T00:00:00Z','2026-10-14T00:00:02Z');assert.equal(result.items.length,3);assert.equal(result.total.totalTokens,3*tokens.totalTokens);assert.equal(result.wallDurationMs,2000);assert.equal(result.modelDurationMs,3000);
});
test('cumulative Codex tokens are priced independently of the unknown underlying request count',()=>{
  const cumulative={...tokens,requests:0,reportedRequests:0,measurement:'thread_cumulative' as const,complete:true};
  assert.equal(estimateCost(cumulative,price),2.15);
  assert.equal(estimateCost({...cumulative,complete:false},price),null);
  const summary=usageTotals([{id:'codex',provider:'codex',model:'fixture',operation:'query',createdAt:new Date().toISOString(),durationMs:1,status:'completed',currency:'USD',estimatedCost:2.15,tokens:cumulative}]);
  assert.equal(summary.totalTokens,1100000);assert.equal(summary.unknownUsage,0);assert.equal(summary.unknownRequestCounts,1);assert.equal(summary.requests,0);
});
test('startup recovery marks only unclosed cumulative usage incomplete and preserves reported quantities',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-usage-recovery-'));let store=await openTestStore(dir);const ledger=new UsageLedger(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const cumulative={...tokens,requests:0,reportedRequests:0,measurement:'thread_cumulative' as const,complete:true};
  await ledger.setPrice(price);
  await ledger.start('fixture','fixture-model','unclosed-complete').update(cumulative);
  await ledger.start('fixture','fixture-model','unclosed-partial').update({...cumulative,complete:false});
  ledger.start('fixture','fixture-model','unclosed-missing');
  for(const status of ['failed','completed'] as const){const meter=ledger.start('fixture','fixture-model','closed-'+status);await meter.update(cumulative);await meter.finish(status);}
  const read=async ()=>Object.fromEntries((await store.db.all('SELECT json::text AS json FROM model_usage')).map(row=>{const receipt=JSON.parse(String(row.json));return [receipt.operation,receipt];}));
  await ledger.drain();
  const before=await read();await store.close();store=await openTestStore(dir);
  const recovered=new UsageLedger(store);await recovered.ready();
  const after=await read();
  for(const operation of ['unclosed-complete','unclosed-partial'])assert.deepEqual(after[operation],{...before[operation],status:'failed',estimatedCost:null,tokens:{...before[operation].tokens,complete:false}});
  assert.deepEqual(after['unclosed-missing'],{...before['unclosed-missing'],status:'failed',estimatedCost:null});
  assert.equal(Object.hasOwn(after['unclosed-missing'],'tokens'),false);
  for(const status of ['failed','completed'])assert.deepEqual(after['closed-'+status],before['closed-'+status]);
  const day=new Date().toISOString().slice(0,10),summary=await recovered.summary(day,day,'UTC');
  assert.equal(summary.total.totalTokens,4*cumulative.totalTokens);assert.equal(summary.total.unknownUsage,3);assert.equal(summary.total.unpriced,3);assert.equal(summary.total.costs.USD,4.3);
  await new UsageLedger(store).ready();assert.deepEqual(await read(),after,'repeated startup must preserve already recovered receipts');
});
test('disjoint token buckets, incomplete costs, price snapshots and timezone days',async t=>{
  assert.equal(estimateCost(tokens,price),2.15);
  assert.equal(estimateCost({...tokens,reportedRequests:1},price),null);
  assert.equal(estimateCost({...tokens,cacheReadTokens:undefined},price),null);
  const dir=mkdtempSync(join(tmpdir(),'mote-usage-')),store=await openTestStore(dir),ledger=new UsageLedger(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  await ledger.setPrice(price);const meter=ledger.start('fixture','fixture-model','query');
  await ledger.setPrice({...price,input:999});await meter.update(tokens);const receipt=await meter.finish('failed');assert.equal(receipt.estimatedCost,2.15);
  receipt.createdAt='2026-09-15T17:00:00.000Z';await store.db.run('UPDATE model_usage SET created_at=$1,json=$2 WHERE id=$3', [receipt.createdAt,JSON.stringify(receipt),receipt.id]);
  const sh=await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai');assert.equal(sh.total.runs,1);assert.equal(sh.total.failed,1);assert.equal(sh.total.cacheHitRate,.5);
  assert.equal((await ledger.summary('2026-09-16','2026-09-16','UTC')).total.runs,0);
  const pending=ledger.start('fixture','fixture-model','query');await pending.update({...tokens,reportedRequests:1});
  const recovered=new UsageLedger(store);await recovered.ready();
  const today=new Date().toISOString().slice(0,10);const interrupted=(await recovered.summary(today,today,'UTC')).items[0];assert.equal(interrupted.status,'failed');assert.equal(interrupted.estimatedCost,null);
});

test('attribution dimensions preserve totals, intersect filters, distinguish legacy and no-skill, and aggregate beyond the detail limit',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-usage-groups-')),store=await openTestStore(dir),ledger=new UsageLedger(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  await ledger.setPrice(price);
  const contexts=[
    {agentId:'context-query',moduleId:'conversations',skillId:null},
    {agentId:'context-query',moduleId:'insights',skillId:'personal-insight'},
    {agentId:'file-analysis',moduleId:'files',skillId:null},
    {agentId:'document-import',moduleId:'imports',skillId:'document-import'},
    undefined,
  ];
  for(let i=0;i<105;i++){
    const m=ledger.start('fixture','fixture-model','query',contexts[i%5]);await m.update(tokens);
    const r=await m.finish(i%5===2?'failed':'completed');r.createdAt='2026-09-15T17:00:00.000Z';r.durationMs=(i+1)*100;
    if(i===0){r.status='running';r.durationMs=9999999;}
    if(i===1){r.currency='CNY';r.estimatedCost=3;}
    if(i===2){r.tokens=undefined;r.estimatedCost=null;}
    await store.db.run('UPDATE model_usage SET created_at=$1,json=$2 WHERE id=$3', [r.createdAt,JSON.stringify(r),r.id]);
  }
  const all=await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai');
  assert.equal(all.itemsTotal,105);assert.equal(all.items.length,20);assert.equal(all.total.running,1);assert.equal(all.total.failed,21);assert.equal(all.total.completed,83);
  assert.equal(all.total.successRate,83/104);assert.equal(all.total.requests,208);assert.equal(all.total.unknownUsage,1);assert.equal(all.total.unpriced,1);
  assert.equal(all.total.averageDurationMs,5350);assert.equal(all.total.p95DurationMs,10000);assert.equal(all.total.costs.CNY,3);
  assert.ok(all.facets.skillId.some(s=>s.id==='__none__'));assert.ok(all.facets.skillId.some(s=>s.id==='__unknown__'));
  for(const by of ['agent','module','skill','model'] as const){
    const view=await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai',{},by);
    assert.equal(view.groups.reduce((n,g)=>n+g.totalTokens,0),all.total.totalTokens);
    assert.equal(view.groups.reduce((n,g)=>n+g.runs,0),105);
    assert.ok(Math.abs(view.groups.reduce((n,g)=>n+(g.costs.USD??0),0)-all.total.costs.USD!)<1e-9);
    for(const group of view.groups){const detail=await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai',group.filter,by);assert.equal(detail.total.runs,group.runs);}
  }
  const selected=await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai',{agentId:'context-query',moduleId:'conversations',skillId:'__none__',status:'completed'},'skill');
  assert.equal(selected.total.runs,20);assert.equal(selected.groups.length,1);assert.equal(selected.groups[0].label,'未指定 Skill');
  assert.equal(selected.facets.agentId.length,4,'facets are based on date range, not narrowed by current filters');
  assert.equal((await ledger.summary('2026-09-16','2026-09-16','UTC')).total.runs,0);
  assert.equal((await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai',{moduleId:'does-not-exist'})).total.successRate,null);
  assert.equal((await ledger.summary('2026-09-16','2026-09-16','Asia/Shanghai',{skillId:'__unknown__'})).total.runs,21);
});

test('operation lookups use the expression index and preserve exact count and ordering',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-usage-operation-index-')),store=await openTestStore(dir),ledger=new UsageLedger(store);
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const base=Date.parse('2026-10-20T00:00:00Z');
 for(let i=0;i<500;i++){
  const receipt=await ledger.start('fixture','fixture-model','query',{operationId:'generated-op-'+(i%50)}).finish('completed');
  receipt.createdAt=new Date(base+i*1000).toISOString();
  await store.db.run('UPDATE model_usage SET created_at=$1,json=$2 WHERE id=$3', [receipt.createdAt,JSON.stringify(receipt),receipt.id]);
 }
 await store.db.exec('ANALYZE model_usage');
 const plan=(await store.db.all("EXPLAIN SELECT json FROM model_usage WHERE operation_id=$1 ORDER BY created_at,id", ['generated-op-7'])).map(row=>String(row['QUERY PLAN'])).join(';');
 assert.match(plan,/model_usage_operation/,plan);assert.doesNotMatch(plan,/Seq Scan on model_usage\b/,plan);
 const result=await ledger.operation('generated-op-7');
 const manual=(await store.db.all('SELECT json::text AS json FROM model_usage') as {json:string}[]).map(row=>JSON.parse(String(row.json))).filter(receipt=>receipt.attribution?.operationId==='generated-op-7').sort((a,b)=>a.createdAt===b.createdAt?a.id.localeCompare(b.id):a.createdAt.localeCompare(b.createdAt));
 assert.equal(manual.length,10);assert.equal(result.items.length,manual.length);
 assert.deepEqual(result.items.map(item=>item.id),manual.map(item=>item.id));
});

test('detail pages cover all receipts without changing aggregates; providers drill down to models',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-usage-pages-')),store=await openTestStore(directory),ledger=new UsageLedger(store);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  for(let i=0;i<45;i++)await ledger.start(i%2?'provider-a':'provider-b','model-'+i%3,'query').finish('completed');
  const day=new Date().toISOString().slice(0,10);
  const pages=await Promise.all([1,2,3].map(async page=>await ledger.summary(day,day,'UTC',{},'provider',page,20)));
  assert.deepEqual(pages.map(p=>p.items.length),[20,20,5]);
  assert.equal(new Set(pages.flatMap(p=>p.items.map(i=>i.id))).size,45);
  for(const page of pages){assert.equal(page.total.runs,45);assert.equal(page.groups.length,2);}
  const drill=await ledger.summary(day,day,'UTC',pages[0].groups[0].filter,'model');
  assert.equal(drill.total.runs,pages[0].groups[0].runs);assert.equal(drill.groups.length,3);
});
