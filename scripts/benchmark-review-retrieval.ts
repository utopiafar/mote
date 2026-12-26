/** Generated 45-day archive; real loopback HTTP remains active during exact vector scans. */
import '../apps/server/scripts/test-environment.mjs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import {forOwnerRetrieval} from '../apps/server/src/indexer.js';
import {buildApp} from '../apps/server/src/app.js';
import type {ConfigurationPlatformOptions} from '../apps/server/src/config.js';

const directory=await mkdtemp(join(tmpdir(),'mote-review-retrieval-'));
const token='generated-retrieval-benchmark-token';let dimensions=768;
const queryVector=(size:number)=>Array.from({length:size},(_,i)=>i===0?1:0);
const provider=createServer(async(req,res)=>{for await(const _chunk of req){};res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{embedding:queryVector(dimensions)}]}));});
await new Promise<void>(resolve=>provider.listen(0,'127.0.0.1',resolve));
const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'generated',baseUrl:`http://127.0.0.1:${(provider.address() as {port:number}).port}`,apiKey:''}}}};
const fixture=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No live model in this benchmark');},close:async()=>{}}});
const {store,app,indexer}=fixture,rows=9000,reports:unknown[]=[];
const record=(n:number)=>({id:randomUUID(),deviceId:'generated-persona',deviceName:'Generated Persona',platform:'import',source:'note',durationMs:0,capturedAt:new Date(Date.parse('2026-07-01')+Math.floor(n/200)*86400000+n%200*60000).toISOString(),ocrText:`Generated record ${n}; retrieval responsiveness fixture.`});
try{
 assert.ok(indexer,'Generated embedding configuration must enable the retrieval indexer');
 const records=Array.from({length:rows},(_,i)=>record(i));
 for(let start=0;start<rows;start+=100)await store.ingestBatch(records.slice(start,start+100));
 const base=await app.listen({host:'127.0.0.1',port:0}),headers={authorization:'Bearer '+token,'content-type':'application/json'};
 for(const size of [768,1536]){
  dimensions=size;
  // With no lexical hit the low-cosine background must stay out. Place one
  // known vector match at the end of the archive, then test its removal.
  const noise=Array.from({length:size},(_,i)=>Number(((i%13+1)/14).toFixed(5)));
  const target=records.at(-1)!,query=`generated-dimension-${size}`;
  for(const row of records)await store.indexed(row.id,row===target?queryVector(size):noise,'generated');
  let done=false;const latencies:{route:string;ms:number}[]=[],start=performance.now();
  const search=indexer.search(forOwnerRetrieval({query,limit:10})).finally(()=>{done=true;});
  const probe=async()=>{do{for(const path of ['/api/health','/api/captures?limit=10']){const begin=performance.now(),response=await fetch(base+path,{headers});assert.equal(response.status,200);await response.arrayBuffer();latencies.push({route:path,ms:performance.now()-begin});}const begin=performance.now(),response=await fetch(base+'/api/captures',{method:'POST',headers,body:JSON.stringify({...record(8999),ocrText:'Generated concurrent upload'})});assert.equal(response.status,201);await response.arrayBuffer();latencies.push({route:'POST /api/captures',ms:performance.now()-begin});await new Promise(r=>setTimeout(r,10));}while(!done);};
  const [matches]=await Promise.all([search,probe()]);const elapsedMs=performance.now()-start;
  const sorted=latencies.map(v=>v.ms).sort((a,b)=>a-b),p95Ms=sorted[Math.ceil(sorted.length*.95)-1],maxMs=sorted.at(-1)!;
  assert.equal(matches.retrieval.mode,'hybrid');assert.equal(matches.retrieval.degraded,false);
  const coverage=matches.retrieval.vectorCoverage as {captures:{scanned:number;invalid:number}};
  assert.equal(coverage.captures.scanned,rows);assert.equal(coverage.captures.invalid,0);
  assert.ok(matches.length>0);assert.ok(p95Ms<500,'local API p95 exceeded 500ms during vector work');assert.ok(elapsedMs<2500,'query did not respect its deadline');
  assert.deepEqual(matches.map(match=>match.id),[target.id]);
  await store.indexed(target.id,noise,'generated');
  const negative=await indexer.search(forOwnerRetrieval({query,limit:10}));
  assert.equal(negative.retrieval.mode,'hybrid');assert.equal(negative.retrieval.degraded,false);
  const negativeCoverage=negative.retrieval.vectorCoverage as typeof coverage;
  assert.equal(negativeCoverage.captures.scanned,rows);assert.equal(negativeCoverage.captures.invalid,0);
  assert.equal(negative.length,0,'a repeated query must reject the original all-noise fixture');
  reports.push({dimensions:size,rows,elapsedMs,retrieval:matches.retrieval,matches:matches.length,negativeMatches:negative.length,negativeCoverage,http:{samples:latencies.length,p95Ms,maxMs},latencies});
 }
 const report={generated:true,personalData:false,model:'deterministic embedding fixture',transport:'real loopback HTTP; no injected WAN RTT',days:45,recordsPerDay:200,records:rows,thresholds:{httpP95Ms:500,queryMs:2500},reports};
 const output=process.env.MOTE_REVIEW_RETRIEVAL_OUTPUT??join(tmpdir(),'mote-review-retrieval.json');await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}finally{await app.close();provider.closeAllConnections();await new Promise<void>(resolve=>provider.close(()=>resolve()));await rm(directory,{recursive:true,force:true});}
