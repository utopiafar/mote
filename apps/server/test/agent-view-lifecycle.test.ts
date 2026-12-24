import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {FeatureInventory,PluginBuildView} from '@mote/shared';
import {AGENT_VIEW_BUILD_ID,AGENT_VIEW_PLUGIN_ID} from '@mote/shared/agent-view';
import {buildApp} from '../src/app.js';
import {PLUGIN_BUILDS_REVISION,readProjectionRevision} from '../src/projection-revisions.js';
import {setAgentView} from './fixtures/agent-view.js';

test('Agent View is optional, owner-only, hot-switchable and restored independently of core services',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-agent-lifecycle-')),token=randomUUID(),headers={authorization:'Bearer '+token};
  const boot=()=>buildApp({path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
    version:1,revision:0,storage:{dataDir:directory},server:{host:'127.0.0.1',port:0},execution:{insightIntervalHours:0},
  }},{backgroundWorker:false});
  let node=await boot();
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const get=async(url:string)=>{
    const response=await node.app.inject({url,headers});
    assert.equal(response.statusCode,200,url+' '+response.body);
    return response.json();
  };
  const id=randomUUID();
  const note=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{
    id,deviceId:'generated-device',deviceName:'Generated',platform:'import',capturedAt:new Date().toISOString(),text:'Generated inspector note',
  }});
  assert.equal(note.statusCode,201,note.body);
  await node.materialOrganizer.tick(100);
  const material=(await node.materials.list({kind:'mote.note'})).items.find(value=>value.origin.externalId===id)!;
  assert.ok(material);
  const paths=[
    'catalog','materials','material-read?ref='+encodeURIComponent(material.ref),'memories',
    'source-items?sourceId='+encodeURIComponent(material.origin.sourceId),'segments','startup','evidence?id='+id,'runs','read','events',
  ];
  const {invitation}=node.connections.invite({serverUrl:'https://generated.invalid',label:'Generated collector'},'collector');
  const collector=await node.connections.redeem({code:invitation.code,deviceId:'generated-collector',deviceName:'Generated collector',platform:'android'});
  const projection=async ()=>await readProjectionRevision(node.store.db,PLUGIN_BUILDS_REVISION);
  async function check(enabled:boolean){
    const builds=await get('/api/plugin-builds') as PluginBuildView[];
    const build=builds.find(row=>row.id===AGENT_VIEW_BUILD_ID)!;
    assert.equal(build.observed,enabled?'active':'stopped');
    assert.equal(Boolean(build.active),enabled);
    assert.equal(build.sourceConnector,false);
    assert.deepEqual(build.capabilities,[{id:'ui.page',state:'verified'}]);
    const pages=(await get('/api/ui/plugin-pages')).pages;
    const page=pages.find((entry:{pageId:string})=>entry.pageId==='agentView');
    if(enabled){
      assert.equal(page.enabled,true);
      assert.equal(page.route,'#/connections/access/agent');
      assert.equal(page.group,'system');
      assert.equal(page.pinnable,false);
    }else assert.equal(page,undefined);
    const inventory=await get('/api/features') as FeatureInventory;
    const state=enabled?'active':'unavailable';
    assert.equal(inventory.features.find(feature=>feature.id===AGENT_VIEW_PLUGIN_ID)?.state,state);
    const capabilities=inventory.capabilities.filter(capability=>capability.featureId===AGENT_VIEW_PLUGIN_ID);
    assert.ok(capabilities.every(capability=>capability.state===state&&capability.version==='1'));
    for(const path of paths){
      const url='/api/agent-view/'+path;
      const payload=path==='read'?{ref:material.ref}:path==='startup'?{}:undefined;
      const request={url,...(payload?{method:'POST' as const,payload}:{method:'GET' as const})};
      assert.ok(capabilities.some(capability=>capability.id==='http:'+request.method+':'+url.split('?')[0]),url);
      assert.equal((await node.app.inject(request)).statusCode,401,url);
      if(enabled)assert.equal((await node.app.inject({...request,headers:{authorization:'Bearer '+collector.token}})).statusCode,403,url);
      const response=await node.app.inject({...request,headers});
      assert.equal(response.statusCode,enabled?200:503,url+' '+response.body);
      if(enabled&&path==='startup')assert.equal(response.json().modelCalls,0);
      if(enabled&&path==='read')assert.match(response.json().text,/Generated inspector note/);
    }
    for(const url of ['/api/health','/api/materials','/api/work-activity','/api/conversations/main','/api/memories','/api/connections','/api/connections/mcp/calendar'])await get(url);
  }
  await check(false);
  const before=await projection();
  await setAgentView(node.app,headers);
  assert.ok(await projection()>before);
  await check(true);
  await node.app.close();
  node=await boot();
  await check(true);
  await node.diagnostics.configure({enabled:true,debug:false,traceEnabled:true,level:'info'});
  const restored=await projection();
  await setAgentView(node.app,headers,false);
  assert.ok(await projection()>restored);
  await check(false);
  const runId=randomUUID();
  node.diagnostics.agentTrace({type:'run.started',runId,payload:{generated:true}});
  assert.ok(node.diagnostics.snapshot().agentTrace.enabled);
  await setAgentView(node.app,headers);
  assert.equal((await get('/api/agent-view/runs')).items[0].runId,runId);
});
