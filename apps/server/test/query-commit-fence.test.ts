import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {buildApp,type QueryAgent} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {admitQueryRun,runQuery,waitQueryRun} from './helpers/query-run.js';
const token='generated-query-fence-owner',headers={authorization:`Bearer ${token}`};
const cfg=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});
const result=()=>({answer:'Generated result must not survive a revoked grant',citations:[],trace:[],runId:randomUUID()});
for(const outcome of ['answer','failure','uncooperative'] as const)test(`a second owner request cancels ${outcome} work without a late conversation write or stranded close`,async t=>{
 const root=mkdtempSync(join(tmpdir(),'mote-query-grant-'));let started!:()=>void,release!:()=>void,operationId='';
 const entered=new Promise<void>(r=>started=r),held=new Promise<void>(r=>release=r);
 const agent:QueryAgent={configured:true,close:async()=>{},query:async input=>{operationId=input.traceContext!.operationId!;started();await held;if(outcome==='failure')throw Error('Generated failure after cancellation');return result();}};
 const node=await buildApp(cfg(root),{agent});
 t.after(async()=>{release();await node.app.close();rmSync(root,{recursive:true,force:true});});
 const admitted=await admitQueryRun(node.app,headers,{question:'Generated question'});
 assert.equal(admitted.response.statusCode,202,admitted.response.body);await entered;
 // Interactive queries own their AbortController independently of background jobs.
 const cancelled=await node.app.inject({method:'POST',url:'/api/query-runs/'+operationId.slice(6)+'/cancel',headers});
 assert.equal(cancelled.statusCode,200,cancelled.body);assert.equal(cancelled.json().status,'cancelled');
 if(outcome!=='uncooperative'){release();await new Promise(resolve=>setImmediate(resolve));}
 const settled=await Promise.race([waitQueryRun(node.app,headers,admitted.id,2000),new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error('Cancelled query did not settle')),2000);timer.unref();})]);
 assert.equal(settled.status,'cancelled');assert.equal((await node.store.db.get('SELECT count(*) n FROM conversations'))!.n,0);
 const run=(await node.app.inject({url:'/api/query-runs/'+operationId.slice(6),headers})).json();assert.equal(run.status,'cancelled');
 release();await node.app.close();
});
test('conversation result and query receipt roll back together when final receipt commit fails',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mote-query-atomic-')),node=await buildApp(cfg(root),{agent:{configured:true,close:async()=>{},query:async()=>result()}});
 t.after(async()=>{await node.app.close();rmSync(root,{recursive:true,force:true});});
 await node.store.db.exec("CREATE FUNCTION reject_query_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.json->>'status'='completed' THEN RAISE EXCEPTION 'Generated final receipt failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER reject_query_receipt BEFORE UPDATE ON query_runs FOR EACH ROW EXECUTE FUNCTION reject_query_receipt();");
 const settled=await runQuery(node.app,headers,{question:'Generated rollback question'});assert.equal(settled.admitted.statusCode,202,settled.admitted.body);assert.equal(settled.run?.status,'failed');
 const run=(await node.app.inject({url:'/api/query-runs',headers})).json().items[0];assert.equal(run.status,'failed');
 const conversation=await node.conversations.get(run.conversationId);
 assert.equal(conversation.turns.length,1);assert.equal(conversation.turns[0].question,'Generated rollback question');
 assert.equal(conversation.turns[0].status,'failed');assert.equal(conversation.turns[0].result,undefined);
 assert.ok(!JSON.stringify(conversation).includes(result().answer));
});
