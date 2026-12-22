import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp,type QueryAgent} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const token='generated-tool-budget-token',headers={authorization:`Bearer ${token}`};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://synthetic.invalid',apiKey:'synthetic-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});

function recorder(seen:Array<{skill?:string;lane?:string;budget?:number}>):QueryAgent{
  return {configured:true,close:async()=>{},query:async input=>{
    seen.push({skill:input.skill,lane:input.executionLane,budget:input.maxToolCalls});
    return {answer:input.skill==='memory-extraction'?JSON.stringify({memories:[]}):input.skill==='personal-insight'?JSON.stringify({title:'Generated report',markdown:'Generated report',html:'<p>Generated report</p>'}):'Generated answer',citations:[],trace:[],runId:randomUUID()};
  }};
}

test('interactive chat gets a bounded host tool budget instead of the full adapter turn allowance',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-chat-tool-budget-')),seen:Array<{skill?:string;lane?:string;budget?:number}>=[];
  const {app}=await buildApp(config(dir),{agent:recorder(seen)});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  const response=await app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated bounded question'}});
  assert.equal(response.statusCode,200,response.body);
  assert.equal(seen.length,1);
  assert.equal(seen[0]!.lane,'interactive');
  assert.equal(seen[0]!.budget,20,'one interactive question converges on a bounded budget');
});

test('insight and memory batches keep the adapter default; a queued question is still one chat question',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-heavy-tool-budget-')),seen:Array<{skill?:string;lane?:string;budget?:number}>=[];
  const {app,store}=await buildApp(config(dir),{agent:recorder(seen)});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  await store.ingest({id:randomUUID(),deviceId:'generated-budget',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00.000Z',durationMs:0,ocrText:'Generated budget evidence'});
  const queued=await app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:randomUUID(),input:{question:'Generated background question'}}});
  assert.equal(queued.statusCode,202,queued.body);
  const insight=await app.inject({method:'POST',url:'/api/insights',headers,payload:{}});
  assert.equal(insight.statusCode,200,insight.body);
  const memory=await app.inject({method:'POST',url:'/api/memories/extract',headers,payload:{}});
  assert.equal(memory.statusCode,200,memory.body);
  for(let attempt=0;attempt<50&&seen.length<3;attempt++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(seen.length,3);
  const bySkill=new Map(seen.map(entry=>[entry.skill,entry]));
  assert.equal(bySkill.get('personal-insight')!.budget,undefined,'an insight report is not an interactive question');
  assert.equal(bySkill.get('memory-extraction')!.budget,undefined,'a memory batch is not an interactive question');
  const question=seen.find(entry=>!entry.skill)!;
  assert.equal(question.lane,'interactive','the product queue reuses the interactive question preparation');
  assert.equal(question.budget,20,'delivering one question asynchronously does not make it a batch task');
});

test('a client cannot manufacture its own tool budget through query input',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-forged-tool-budget-')),seen:Array<{skill?:string;lane?:string;budget?:number}>=[];
  const {app}=await buildApp(config(dir),{agent:recorder(seen)});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  const forged=await app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated forged budget',maxToolCalls:999}});
  assert.equal(forged.statusCode,400,'the budget is host-owned, never request input');
  assert.equal(seen.length,0);
});