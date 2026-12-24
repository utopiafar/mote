import {setAgentView} from './fixtures/agent-view.js';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {buildApp} from '../src/app.js';
import {EvidenceStore} from '../src/evidence-store.js';

test('Central activates Cordis and serves owner reads from a generated PostgreSQL profile',async t=>{
  const dataDir=await mkdtemp('/tmp/mote-pg-central-');
  const store=await EvidenceStore.open(dataDir,{databaseUrl:''});
  let close:(()=>Promise<void>)|undefined;
  t.after(async()=>{try{await close?.();}finally{await store.close();await rm(dataDir,{recursive:true,force:true});}});
  const token=randomUUID(),headers={authorization:'Bearer '+token};
  const {app}=await buildApp({path:dataDir+'/mote.yaml',privateCredential:{token,tokenPath:dataDir+'/generated'},
    initialDocument:{version:1,revision:0,storage:{dataDir,maxExportBytes:1000000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0}}},
    {store,webRoot:dataDir+'/web',backgroundWorker:false,deferBackgroundStart:true,
      agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Unexpected model request');}}});
  close=()=>app.close();
  await app.ready();
  assert.equal((await app.inject({url:'/api/export'})).statusCode,401);
  const scope={kind:'all'};
  for(const url of [
    '/api/status','/api/materials','/api/materials/status','/api/library/descriptor','/api/library/catalog','/api/library/browse','/api/hotwords','/api/audio-auxiliary-asr','/api/audio-refinement/settings','/api/context-trees','/api/context-trees/topics/nodes/personal','/api/memory-settings','/api/memory-jobs','/api/memories','/api/operations','/api/todos','/api/imports','/api/model-authorization','/api/export','/api/owner-identity',
    '/api/owner-identity/reprocess-candidates','/api/nav-state',
    '/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify(scope)}),
    '/api/assistant/goals?'+new URLSearchParams({group:'matter',scope:JSON.stringify(scope)}),
    '/api/assistant/workbench?'+new URLSearchParams({request:JSON.stringify({template:'project',scope})}),
  ]){
    const response=await app.inject({url,headers});
    assert.equal(response.statusCode,200,url+' '+response.body);
    assert.ok(response.json());
  }
  for(const [url,field] of [['/api/processing','archive'],['/api/action-capabilities','providers'],['/api/actions','connectorTargets'],['/api/connections/services','revision']]){
    const response=await app.inject({url,headers});
    assert.equal(response.statusCode,200,url+' '+response.body);
    const value=response.json()[field];
    assert.ok(value&&typeof value==='string'||Array.isArray(value)||field==='archive'&&Object.keys(value??{}).length>0,url+' '+response.body.slice(0,160));
  }
  for(const [url,field] of [
    ['/api/facts/stream','items'],['/api/facts/windows','windows'],
    ['/api/assistant/commitments?'+new URLSearchParams({scope:JSON.stringify(scope)}),'items'],
  ]){
    const response=await app.inject({url,headers});
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(response.json()[field],[],url);
  }
  const execution=await app.inject({url:'/api/execution-settings',headers});
  assert.equal(execution.statusCode,200,execution.body);
  assert.equal(execution.json().queues.delegated.background.waiting,0);
  const {AssistantMatters}=await import('../src/assistant-matters.js');
  const matter=await new AssistantMatters(store).command({type:'create',requestId:randomUUID(),goal:'Generated project',scope,evidenceIds:[]},
    {currentTask:()=>undefined,currentEvidence:()=>[]});
  const request={template:'project',scope,matterId:matter.id};
  const read=async()=>app.inject({url:'/api/assistant/workbench?'+new URLSearchParams({request:JSON.stringify(request)}),headers});
  const view=(await read()).json();
  assert.equal(view.data.goal,'Generated project');
  const command=view.commands.find((value:{id:string})=>value.id==='matter.edit');
  assert.ok(command);
  const edit=()=>app.inject({url:'/api/assistant/workbench/commands',method:'POST',headers,payload:{request,command,input:{goal:'Updated project'}}});
  const saved=await edit();
  assert.equal(saved.statusCode,200,saved.body);
  assert.equal((await read()).json().data.goal,'Updated project');
  assert.equal((await edit()).statusCode,409);
  const source={id:'generated-source',name:'Generated',deviceId:'generated',kind:'upload',platform:'import',retention:'archive',enabled:true};
  const register=await app.inject({url:'/api/sources',method:'POST',headers,payload:source});
  assert.equal(register.statusCode,200,register.body);
  assert.equal(register.json().id,source.id);
  const sources=await app.inject({url:'/api/sources',headers});
  assert.equal(sources.statusCode,200,sources.body);
  assert.ok(sources.json().items.some((item:{id:string})=>item.id===source.id));
  const layers=await app.inject({url:'/api/layers',headers});
  assert.equal(layers.statusCode,200,layers.body);
  assert.equal(layers.json().memories,0);
  const sourceUrl='/api/sources/'+source.id;
  const annotationPath='/api/annotations/source/'+source.id;
  const annotation=await app.inject({method:'PUT',url:annotationPath,headers,payload:{note:'Generated note',reprocessExisting:true}});
  assert.equal(annotation.statusCode,200,annotation.body);
  assert.equal(annotation.json().annotation.note,'Generated note');
  assert.equal((await app.inject({url:annotationPath,headers})).json().note,'Generated note');
  const item={externalId:'record',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'generated body'};
  const put=()=>app.inject({url:sourceUrl+'/items',method:'PUT',headers,payload:item});
  const savedItem=await put();
  assert.equal(savedItem.statusCode,200,savedItem.body);
  const head=await app.inject({url:sourceUrl+'/item?externalId=record',headers});
  assert.equal(head.json().item.revision,item.revision);
  const originalView=await app.inject({url:'/api/library/source-view',method:'POST',headers,payload:{after:'2026-01-01T00:00:00Z',before:'2027-01-01T00:00:00Z',
    stream:'originals',candidates:[{sourceId:source.id,deviceId:source.deviceId,externalId:item.externalId,revision:item.revision}]}});
  assert.equal(originalView.statusCode,200,originalView.body);
  assert.equal(originalView.json().matches[0].state,'readable');
  assert.equal(originalView.json().matches[0].original.captureId,savedItem.json().id);
  const bytes=Buffer.from('generated recording');
  const manifest={sourceId:source.id,previousRevision:null,item:{externalId:'generated.wav',revision:'1',
    observedAt:'2026-01-01T00:00:00.000Z',title:'Generated audio',text:'',kind:'file',layer:'original',mimeType:'audio/wav',
    deleted:false},sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),relativePath:'generated.wav'};
  const begin=await app.inject({url:'/api/file-sync/v1/uploads',method:'POST',headers,payload:manifest});
  assert.equal(begin.statusCode,200,begin.body);
  const upload='/api/file-sync/v1/uploads/'+begin.json().uploadId;
  const part=await app.inject({url:upload+'/parts/0',method:'PUT',headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});
  assert.equal(part.statusCode,200,part.body);
  const commit=await app.inject({url:upload+'/commit',method:'POST',headers});
  assert.equal(commit.statusCode,200,commit.body);
  const path='/api/files/'+commit.json().id;
  for(const url of [path,path+'/view',path+'/chunks',path+'/reviews','/api/files','/api/file-processing']){
    const res=await app.inject({url,headers});
    assert.equal(res.statusCode,200,url+' '+res.body);
  }
  const playback=await app.inject({url:path+'/playback',method:'POST',headers});
  assert.equal(playback.statusCode,200,playback.body);
  const cookie=String(playback.headers['set-cookie']).split(';')[0];
  const stream=()=>app.inject({url:path+'/content',headers:{cookie,range:'bytes=0-8'}});
  const partial=await stream();
  assert.equal(partial.statusCode,206,partial.body);
  assert.equal(partial.body,'generated');
  const paused=await app.inject({url:sourceUrl,method:'PATCH',headers,payload:{enabled:false}});
  assert.equal(paused.statusCode,200,paused.body);
  assert.equal(paused.json().enabled,false);
  assert.equal((await put()).statusCode,409);
  const hidden=await stream();
  assert.ok([401,403,404].includes(hidden.statusCode),hidden.body);
  assert.doesNotMatch(hidden.body,/generated recording/);
  const captureId=randomUUID(),deviceId='generated-device',at='2026-10-12T00:00:00.000Z';
  await store.ingest({id:captureId,deviceId,deviceName:'Generated',platform:'import',source:'note',capturedAt:at,durationMs:0,ocrText:'Generated original'});
  const range={after:'2026-10-11T00:00:00Z',before:'2026-10-13T00:00:00Z'};
  for(const url of ['/api/notes/'+captureId,'/api/captures/'+captureId,'/api/capture-browser/'+captureId]){
    const response=await app.inject({url,headers});
    assert.equal(response.statusCode,200,url+' '+response.body);
    assert.equal(response.json().ocrText,'Generated original');
    if(url.startsWith('/api/capture-browser'))assert.match(response.json().libraryVersion,/^[a-f0-9]{64}$/);
  }
  for(const url of ['/api/notes','/api/capture-browser','/api/devices','/api/devices/first-data','/api/capture-browser/updates?deviceId='+deviceId]){
    const response=await app.inject({url,headers});
    assert.equal(response.statusCode,200,url+' '+response.body);
    if(url.endsWith('first-data'))assert.equal(response.json().state,'waiting');
    else assert.ok(Array.isArray(response.json().items),url);
  }
  const deviceView=await app.inject({url:'/api/library/device-view',method:'POST',headers,payload:{...range,candidates:[{id:captureId,deviceId},{id:captureId,deviceId:'other'}]}});
  assert.equal(deviceView.statusCode,200,deviceView.body);
  assert.deepEqual(deviceView.json().matches.map((m:{state:string})=>m.state),['readable','unavailable']);
  assert.equal(deviceView.json().items[0].libraryVersion,deviceView.json().matches[0].libraryVersion);
  const text='A'.repeat(4000)+'B'.repeat(4000),id='a'.repeat(64),revision='b'.repeat(64);
  await store.archive.save(id,id,revision,{kind:'segment',text,metadata:{complete:true}},
    [{id:captureId,fingerprint:(await store.archive.fingerprint(captureId))!}],'generated','1','generated');
  const ref=`artifact:${id}:${revision}`,url='/api/agent-view/segments?id='+encodeURIComponent(ref);
  const readSegments=async(suffix='')=>app.inject({url:url+suffix,headers});
  assert.notEqual((await readSegments()).statusCode,200);
  await setAgentView(app,headers);
  assert.equal((await app.inject({url})).statusCode,401);
  const segments=await readSegments('&deviceId='+deviceId+'&offset=4000');
  assert.equal(segments.statusCode,200,segments.body);
  assert.equal(segments.json().items[0].text,text.slice(4000));
  assert.deepEqual(segments.json().items[0].textRange,{offset:4000,total:8000,nextOffset:null});
  assert.deepEqual((await readSegments('&deviceId=other')).json().items,[]);
  const raw=await app.inject({url:'/api/agent-view/evidence?id='+captureId,headers});
  assert.equal(raw.statusCode,200,raw.body);
  assert.equal(raw.json().items[0].ocrText,'Generated original');
  const get=store.archive.get.bind(store.archive);
  let stopped=false;
  store.archive.get=async key=>{
    const row=await get(key);
    if(!stopped){stopped=true;await setAgentView(app,headers,false);}
    return row;
  };
  const revoked=await readSegments();
  assert.ok(stopped);
  assert.equal(revoked.statusCode,503);
  assert.doesNotMatch(revoked.body,/AAAAAA/);
  store.archive.get=get;
  await setAgentView(app,headers);
  const itemAnnotation=await app.inject({method:'PUT',url:'/api/annotations/item/'+captureId,headers,payload:{note:'Generated item note'}});
  assert.equal(itemAnnotation.statusCode,200,itemAnnotation.body);
  assert.equal(itemAnnotation.json().reprocessedJobIds.length,1);
  const replay=await app.inject({method:'PUT',url:'/api/annotations/item/'+captureId,headers,payload:{note:'Generated item note'}});
  assert.equal(replay.statusCode,200,replay.body);
  assert.deepEqual(replay.json().reprocessedJobIds,[]);
  const retry=await app.inject({method:'POST',url:'/api/memory-jobs/retry-failed',headers,payload:{limit:3}});
  assert.equal(retry.statusCode,202,retry.body);
  assert.deepEqual(retry.json(),{retried:0,skipped:0,jobIds:[],skippedReasons:{}});
  const extract=()=>app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:[captureId]}});
  const created=await extract();
  assert.equal(created.statusCode,202,created.body);
  const jobUrl='/api/memory-jobs/'+created.json().id;
  const detail=await app.inject({url:jobUrl,headers});
  assert.equal(detail.statusCode,200,detail.body);
  assert.equal(detail.json().id,created.json().id);
  const cancel=await app.inject({url:jobUrl+'/cancel',method:'POST',headers});
  assert.equal(cancel.statusCode,200,cancel.body);
  await store.forget(captureId);
  assert.equal((await extract()).statusCode,409);
  assert.deepEqual((await readSegments()).json().items,[]);
  await setAgentView(app,headers,false);
  assert.notEqual((await readSegments()).statusCode,200);
});

test('startup dispatch, configuration observers and file sweeps finish inside the lifetime of their PostgreSQL host',async t=>{
  const dataDir=await mkdtemp('/tmp/mote-pg-dispatch-');
  const store=await EvidenceStore.open(dataDir,{databaseUrl:''});
  const token=randomUUID(),headers={authorization:'Bearer '+token};
  let close:(()=>Promise<void>)|undefined;
  t.after(async()=>{try{await close?.();}finally{await store.close();await rm(dataDir,{recursive:true,force:true});}});
  const host=await buildApp({path:dataDir+'/mote.yaml',privateCredential:{token,tokenPath:dataDir+'/generated'},
    initialDocument:{version:1,revision:0,storage:{dataDir,maxExportBytes:1000000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0}}},
    {store,webRoot:dataDir+'/web',backgroundWorker:false,deferBackgroundStart:true,
      agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Unexpected model request');}}});
  close=()=>host.app.close();
  await host.app.ready();
  host.startBackgroundWork();
  host.startBackgroundWork();
  await host.assistantChanges.tick();
  await host.sourcePipelines.tick();
  await host.materialOrganizer.tick(200);
  const response=await host.app.inject({url:'/api/status',headers});
  assert.equal(response.statusCode,200,response.body);
  let observed=0;
  const unsubscribe=host.configService.onChange(async()=>{
    await store.db.get('SELECT 1');
    observed++;
  });
  await host.configService.reload();
  unsubscribe();
  assert.equal(observed,1);
  const sweeper=host.filesPlatform.assemblyForRoutes().files;
  const sweep=sweeper.sweep.bind(sweeper);
  let swept=0;
  t.mock.method(sweeper,'sweep',async()=>{await sweep();swept++;});
  await host.filesPlatform.sweep();
  assert.equal(swept,1);
  const accepted=host.filesPlatform.sweep();
  await host.app.close();
  close=undefined;
  assert.equal(swept,2);
  await accepted;
  assert.equal((await store.db.get('SELECT 1 AS alive'))?.alive,1);
});

test('Central owns its generated PostgreSQL 18 cluster through restart and replays the original HTTP receipt',async t=>{
  const dataDir=await mkdtemp('/tmp/mote-pg-owned-');
  const token=randomUUID(),headers={authorization:'Bearer '+token};
  const previous=process.env.MOTE_DATABASE_URL;
  process.env.MOTE_DATABASE_URL='';
  t.after(async()=>{
    if(previous===undefined)delete process.env.MOTE_DATABASE_URL;
    else process.env.MOTE_DATABASE_URL=previous;
    await rm(dataDir,{recursive:true,force:true});
  });
  const {access}=await import('node:fs/promises');
  const payload={id:randomUUID(),title:'Generated restart receipt'};
  let receipt:unknown;
  for(const boot of [1,2]){
    const {app,store}=await buildApp({path:dataDir+'/mote.yaml',privateCredential:{token,tokenPath:dataDir+'/generated'},
      initialDocument:{version:1,revision:0,storage:{dataDir,maxExportBytes:1000000},
        server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0}}},
      {webRoot:dataDir+'/web',backgroundWorker:false,deferBackgroundStart:true,
        agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Unexpected model request');}}});
    try{
      await app.ready();
      assert.equal(store.directory,dataDir);
      assert.equal((await store.db.get("SELECT current_setting('server_version_num')::int / 10000 AS major"))?.major,18);
      await access(dataDir+'/pgdata/postmaster.pid');
      const before=await app.inject({url:'/api/todos',headers});
      assert.equal(before.statusCode,200,before.body);
      assert.deepEqual(before.json().items,boot===1?[]:[receipt]);
      const write=await app.inject({method:'POST',url:'/api/todos',headers,payload});
      assert.equal(write.statusCode,201,write.body);
      if(boot===1)receipt=write.json();
      assert.deepEqual(write.json(),receipt);
      assert.equal((await store.db.get('SELECT count(*) AS n FROM todos'))?.n,1);
    }finally{await app.close();}
    await assert.rejects(store.db.get('SELECT 1'));
    await assert.rejects(access(dataDir+'/pgdata/postmaster.pid'),{code:'ENOENT'});
    await assert.rejects(access(dataDir+'/mote.sqlite'),{code:'ENOENT'});
  }
});
