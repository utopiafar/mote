import test from 'node:test';
import assert from 'node:assert/strict';
import {access,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {buildApp} from '../../src/app.js';
import type {ConfigurationPlatformOptions} from '../../src/config.js';
import type {ModelAgentFactory} from '../../src/model-agent.js';
import {appCleanup} from './app-cleanup.js';
import {admitQueryRun,readQueryTurn,waitQueryRun} from '../helpers/query-run.js';

const [directory,report]=process.argv.slice(2),closed:string[]=[];
test('a generated assertion failure still closes the restarted app and its held query',async t=>{
  const cleanup=appCleanup(t,directory);
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-cleanup-owner',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://fixture.invalid/v1',apiKey:'generated-key',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:true}}};
  let release!:()=>void,started!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;}),began=new Promise<void>(resolve=>{started=resolve;});
  const factory:ModelAgentFactory=async()=>({configured:true,close:async()=>{},query:async()=>{
    started();await held;return {answer:'Generated answer',citations:[],trace:[],runId:'generated-run'};
  }});
  const start=async(label:string)=>{
    const node=cleanup.own(await buildApp(config,{backgroundWorker:false,createModelAgent:factory}));
    node.app.addHook('onClose',async()=>{
      // The profile must remain intact until each app has actually closed.
      await access(join(directory,'mote.yaml'));
      closed.push(label);await writeFile(report,JSON.stringify(closed));
    });
    return node;
  };
  const original=await start('original');await original.app.ready();await original.app.close();
  const restarted=await start('restarted');
  const headers={authorization:`Bearer ${config.privateCredential!.token}`};
  let runId='';
  cleanup.beforeClose(async()=>{
    release();
    const settled=await waitQueryRun(restarted.app,headers,runId);
    const result=await readQueryTurn(restarted.app,headers,settled);
    assert.equal(result.answer,'Generated answer');
    closed.push('query-settled');await writeFile(report,JSON.stringify(closed));
  });
  const admitted=await admitQueryRun(restarted.app,headers,{question:'Generated held query'});
  assert.equal(admitted.response.statusCode,202,admitted.response.body);
  runId=admitted.id;
  await began;
  assert.fail('Generated cleanup regression assertion');
});
