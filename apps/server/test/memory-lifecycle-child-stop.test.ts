import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

// Real Central owner controls and its default lifecycle extraction extension.
// Only the semantic provider and its already-completed generated artifact are
// fixtures; this does not claim actual model interpretation or native service QA.
test('owner immediate stop cancels the default automatic lifecycle failed child across restart while preserving independent manual work',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-lifecycle-child-stop-')),owner='generated-owner-'+randomUUID();
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:owner,tokenPath:join(directory,'owner-token')},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1024*1024},server:{host:'127.0.0.1',port:0,profile:'test',allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',provider:'custom',protocol:'openai-completions',baseUrl:'https://generated.invalid/v1',apiKey:'generated-only',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'},connectors:{directory:join(directory,'connectors'),mcpEnabled:false,mcpWriteEnabled:false}}};
  let calls=0;
  const agent={configured:true,async query(){calls++;throw new ProviderFailure({category:'permanent',code:'generated_provider_failure'});},async close(){}};
  let node=await buildApp(config,{backgroundWorker:false,agent});await authorizeFixtureModels(node);
  t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
  const headers={authorization:'Bearer '+owner},sourceId=randomUUID(),text='Generated source with no personal data.';
  const received=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id:sourceId,deviceId:'generated-device',deviceName:'Generated',platform:'import',capturedAt:new Date().toISOString(),text}});
  assert.equal(received.statusCode,201,received.body);
  const artifactId='a'.repeat(64);
  await node.store.archive.save(artifactId,artifactId,artifactId,{kind:'semantic',text:'Generated previously completed interpretation',metadata:{complete:true,evidenceRanges:[{id:sourceId,offset:0,length:text.length}]}},[{id:sourceId,fingerprint:(await node.store.archive.fingerprint(sourceId))!}],'generated','1','generated');
  const settings=node.lifecycle.settings();settings.extraction.minChanges=1;
  for(const id of ['consolidation','insights','working'] as const)settings[id].enabled=false;
  await node.lifecycle.save({revision:node.configService.revision,settings});await node.lifecycle.tick();
  const extraction=(await node.lifecycle.view()).extensions.find(extension=>extension.id==='extraction')!,window=extraction.active!;
  assert.equal(window.manual,false);assert.ok(window.checkpoint);
  const child=await node.memoryPipeline.get(window.checkpoint!);
  assert.equal(child.status,'failed');assert.equal(child.importJobId,'lifecycle:'+window.id);
  assert.equal(child.automaticGrant,undefined);assert.equal(child.automaticGrants,undefined);
  assert.equal(calls,1);
  const manual=await node.memoryPipeline.create({evidenceIds:[sourceId],importJobId:'lifecycle:generated-independent-import'});
  const continuation=await node.memoryPipeline.create({evidenceIds:[sourceId]});
  // Generated host metadata models a separately authorized owner reply. The
  // owner-question journey tests verify how the real reply creates this link.
  await node.store.db.run("UPDATE memory_jobs SET json=jsonb_set(json,'{continuationOf}',to_jsonb($1::text)) WHERE id=$2", [child.id,continuation.id]);
  const manualWindowId=await node.lifecycle.request('consolidation',[randomUUID()],'generated-explicit-manual-checkpoint');
  const before=(await node.app.inject({method:'GET',url:'/api/memory-spaces/default/binding',headers})).json();
  const stopped=await node.app.inject({method:'POST',url:'/api/memory-spaces/default/binding/stop',headers,payload:{operationId:randomUUID(),expectedRevision:before.revision}});
  assert.equal(stopped.statusCode,200,stopped.body);
  assert.equal((await node.memoryPipeline.get(child.id)).status,'cancelled');
  assert.equal((await node.memoryPipeline.get(child.id)).cancellationCause,'authority');
  assert.equal((await node.memoryPipeline.get(manual.id)).status,'queued');
  assert.equal((await node.memoryPipeline.get(continuation.id)).status,'queued','automatic stop does not revoke a later explicit owner continuation');
  assert.equal((await node.lifecycle.view()).extensions.find(extension=>extension.id==='extraction')!.active!.checkpoint,child.id);
  assert.equal((await node.lifecycle.view()).extensions.find(extension=>extension.id==='consolidation')!.active!.id,manualWindowId);
  assert.notEqual((await node.lifecycle.view()).extensions.find(extension=>extension.id==='consolidation')!.status,'cancelled');
  // Upgrade regression: the earlier host persisted the cancelled parent but
  // had already removed its child abort listener after failure. Recreate only
  // that generated old child row; startup must reconcile the saved checkpoint.
  const legacyChild=JSON.parse(String((await node.store.db.get('SELECT json::text AS json FROM memory_jobs WHERE id=$1', [child.id]))!.json));
  legacyChild.status='failed';delete legacyChild.cancellationCause;
  await node.store.db.run('UPDATE memory_jobs SET json=$1 WHERE id=$2', [JSON.stringify(legacyChild),child.id]);
  await node.app.close();node=await buildApp(config,{backgroundWorker:false,agent});
  assert.equal((await node.memoryPipeline.get(child.id)).status,'cancelled');
  assert.equal((await node.memoryPipeline.get(child.id)).cancellationCause,'authority');
  assert.equal((await node.memoryPipeline.get(manual.id)).status,'queued');
  assert.equal((await node.memoryPipeline.get(continuation.id)).status,'queued');
  assert.equal((await node.lifecycle.view()).extensions.find(extension=>extension.id==='extraction')!.active!.checkpoint,child.id,'restart replays cancellation without losing the durable child identity');
  assert.equal(calls,1,'restart cancellation needs no model call');
});
