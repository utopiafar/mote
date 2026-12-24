/** Opt-in existing-data benchmark. No model calls, original text output or remote traffic. */
import {offlineDigest,originalDigest} from './fixtures/archive-digest.js';
import {resolve} from 'node:path';
import {writeFileSync} from 'node:fs';
import {EvidenceStore as Store} from '../apps/server/src/evidence-store.js';
import {MemoryStore} from '../apps/server/src/memory.js';
import {Conversations} from '../apps/server/src/conversations.js';
import {MemoryPipeline} from '../apps/server/src/memory-pipeline.js';
import {MaintenanceWorker} from '../apps/server/src/maintenance.js';
const root=process.argv[2],out=process.argv[3];
if(!root||!out||!root.includes('local-copy'))throw Error('Usage: benchmark-local-archive.ts PRIVATE_LOCAL_COPY OUTPUT_JSON; use a copy, not the active archive');
const directory=resolve(root);
const before=await offlineDigest(directory);
const started=performance.now(),store=await Store.open(directory,{databaseUrl:''}),memories=new MemoryStore(store),conversations=new Conversations(store);
const pipeline=new MemoryPipeline({store,memories,models:{configured:()=>false,model:()=>''},phases:{query:async()=>{throw Error('No model calls permitted in read benchmark');}}});
const startupMs=Math.round(performance.now()-started),after=await originalDigest(store.db);
if(JSON.stringify(before)!==JSON.stringify(after)){await store.close();throw Error('Startup changed original observations');}
let rawReads=0;memories.readEvidence=()=>{rawReads++;throw Error('Overview attempted to read original evidence');};
const worker=new MaintenanceWorker(store);
const cases:Record<string,()=>unknown>={status:()=>store.stats(),captures:()=>store.list({limit:20}),memoryOverview:()=>memories.page({limit:20}),conversations:()=>conversations.list({limit:20}),jobs:()=>pipeline.list(30),segments:()=>store.archive.page({limit:20})};
const first=(await conversations.list({limit:1})).items[0];if(first)cases.conversationTurns=()=>conversations.page(first.id);
const results:Record<string,unknown>={};
try{
 for(const [name,run] of Object.entries(cases)){
  const ms:number[]=[],bytes:number[]=[];
  for(let i=0;i<30;i++){await new Promise(r=>setTimeout(r,15));const start=performance.now(),value=await run();ms.push(performance.now()-start);bytes.push(Buffer.byteLength(JSON.stringify(value)));}
  ms.sort((a,b)=>a-b);results[name]={samples:ms.length,medianMs:+ms[Math.floor(ms.length/2)].toFixed(2),p95Ms:+ms[Math.ceil(ms.length*.95)-1].toFixed(2),maxMs:+ms.at(-1)!.toFixed(2),maxResponseBytes:Math.max(...bytes)};
 }
 const report={originalsUnchanged:true,captures:after.count,startupMs,rawReads,results,worker:worker.snapshot(),scope:'Existing local archive copy; maintenance backfill concurrent; no new screenshots; no model calls; no original content in report'};
 writeFileSync(out,JSON.stringify(report,null,2)+'\n',{mode:0o600});console.info(JSON.stringify(report,null,2));
}finally{await worker.close();await pipeline.close();await store.close();}
