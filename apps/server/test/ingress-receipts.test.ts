import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

test('receipts promise recoverable input before Coding publication and remain idempotent',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'mote-ingress-receipts-'));
  const token='generated-ingress-owner-token';
  const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No live model');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
  const headers={authorization:`Bearer ${token}`};
  const source={id:'generated-coding',name:'Generated Coding',kind:'coding-agent',deviceId:'fixture-device',platform:'macos'};
  assert.equal((await node.app.inject({method:'POST',url:'/api/sources',headers,payload:source})).statusCode,200);
  const invitation=await node.app.inject({method:'POST',url:'/api/connections/invitations',headers,payload:{serverUrl:'https://fixture.invalid',label:'Generated collector',deviceId:'fixture-device'}});
  const redeem=await node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.json().invitation.code,deviceId:'fixture-device',deviceName:'Generated',platform:'macos'}});
  assert.equal(redeem.statusCode,200,redeem.body);
  const collectorHeaders={authorization:`Bearer ${redeem.json().token}`};
  const item={externalId:'event-1',revision:'1',observedAt:'2026-09-24T01:00:00Z',kind:'message',layer:'snapshot',text:'Generated decision',document:{contentRole:'transcript',coding:{version:1,provider:'codex',sessionId:'generated-session',projectKey:'generated-project',eventId:'000001',role:'user',attribution:'human',part:0,parts:2}}};
  const send=()=>node.app.inject({method:'PUT',url:'/api/sources/generated-coding/items',headers,payload:item});
  const first=await send();assert.equal(first.statusCode,200,first.body);
  assert.deepEqual(first.json().receipt,{version:2,id:first.json().id,kind:'source-item',state:'received',duplicate:false,sourceId:source.id,externalId:item.externalId,revision:item.revision});
  // Coding creates the session shell synchronously. The first part is
  // recoverable before the conversation can be published as complete.
  const sessions=(await node.materials.list()).items;
  assert.equal(sessions.length,1);
  assert.equal(sessions[0].kind,'mote.coding-session');
  assert.deepEqual(sessions[0].coverage,{state:'partial',reason:'missing_event_parts'});
  const stored=await node.store.db.get('SELECT item_json::text AS item_json FROM coding_session_events WHERE source_id=$1 AND external_id=$2 AND revision=$3', [source.id,item.externalId,item.revision]);
  assert.equal(JSON.parse(String(stored?.item_json)).text,item.text);
  const retry=await send();assert.equal(retry.statusCode,200,retry.body);
  assert.deepEqual(retry.json().receipt,{...first.json().receipt,duplicate:true});
  const second={...item,externalId:'event-2',text:'continued',document:{...item.document,coding:{...item.document.coding,part:1}}};
  const oldClient=await node.app.inject({method:'PUT',url:'/api/sources/generated-coding/items',headers:collectorHeaders,payload:second});
  // Full clients share the root Token's acceptance; v2 receipt semantics still apply.
  assert.equal(oldClient.statusCode,200,oldClient.body);
  assert.equal(oldClient.json().receipt.state,'received');
  assert.equal(oldClient.json().receipt.duplicate,false);
  assert.deepEqual((await node.materials.list()).items.map(m=>m.coverage),[{state:'complete'}]);
  const upgraded=await node.app.inject({method:'PUT',url:'/api/sources/generated-coding/items',headers:{...collectorHeaders,'x-mote-ingress-version':'2'},payload:second});
  assert.equal(upgraded.statusCode,200,upgraded.body);
  assert.equal(upgraded.json().receipt.state,'received');
  assert.equal(upgraded.json().receipt.duplicate,true);
  const capture={id:randomUUID(),deviceId:'fixture-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-09-24T01:00:00Z',durationMs:0,ocrText:'Generated note'};
  const note=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:capture});
  assert.equal(note.statusCode,201,note.body);
  assert.deepEqual(note.json().receipt,{version:2,id:capture.id,kind:'capture',state:'received',duplicate:false});
});
