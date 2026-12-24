import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {UsageLedger} from '../src/usage.js';
import {hostRun} from './fixtures/host-run.js';

test('current application omits budget endpoints while queries and actual cost accounting continue',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-continuity-api-')),headers={authorization:'Bearer generated-owner'};
  const config={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',provider:'custom',protocol:'openai-completions' as const,baseUrl:'https://generated.invalid',apiKey:'generated',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const previous=await Store.open(directory,{databaseUrl:''}),ledger=new UsageLedger(previous);
  await ledger.setPrice({provider:'custom',model:'fixture',currency:'USD',input:1,output:2,cacheRead:1,cacheWrite:1});await previous.close();
  let calls=0;
  const node=await buildApp(config,{agent:{configured:true,close:async()=>{},query:async(input,lease)=>{
    lease?.onFinalizer?.('host');
    calls++;const usage={requests:1,reportedRequests:1,inputTokens:200000,outputTokens:50000,totalTokens:250000,cacheReadTokens:0,cacheWriteTokens:0};
    input.onUsage?.(usage);hostRun(input,{usage});
    return {runId:randomUUID(),answer:'Generated response',citations:[],trace:[]};
  }}});t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  for(const method of ['GET','PUT'] as const){const response=await node.app.inject({method,url:'/api/model-budgets',headers,...(method==='PUT'?{payload:{revision:1,limits:{dailyTokens:1}}}:{})});assert.equal(response.statusCode,404,response.body);}
  const processing=(await node.app.inject({url:'/api/processing',headers})).json();assert.equal(processing.usage,undefined);
  for(const policy of Object.values(processing.settings))assert.deepEqual(Object.keys(policy as object).sort(),['concurrency','enabled']);
  const oldPolicy=await node.app.inject({method:'PUT',url:'/api/processing/settings',headers,payload:{...processing.settings,semantic:{...processing.settings.semantic,dailyCalls:1}}});assert.equal(oldPolicy.statusCode,400);
  const query=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated continuity question'}});assert.equal(query.statusCode,200,query.body);assert.equal(calls,1);
  const receipt=JSON.parse(String((await node.store.db.get("SELECT json::text AS json FROM model_usage WHERE (json#>>'{operation}')='query'"))!.json));
  assert.equal(receipt.tokens.totalTokens,250000);assert.equal(receipt.estimatedCost,0.3);assert.equal(receipt.status,'completed');
  assert.equal((await node.store.db.get("SELECT count(*) n FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND (relname LIKE 'model_budget_%' OR relname='processing_usage')"))!.n,0);
});
