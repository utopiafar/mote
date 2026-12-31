import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {QueryScope} from '@mote/shared';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {AssistantWorkbench} from '../src/assistant-workbench.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {createLocalMemoryOwnerPublication} from '../src/features/memory/publication.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {openTestStore} from './helpers/pg-test-harness.js';

test('a cold project workbench assembles file details only for displayed files, at most once each',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mote-workbench-files-'));
  const store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources);
  const reader=new EvidenceReader(store,sources,files);
  t.after(async()=>{reader.dispose();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  const workbench=new AssistantWorkbench(store,reader,new AssistantMatters(store),new AssistantCommitments(store,reader),
    createLocalMemoryOwnerPublication(reader.memories));

  for(const [id,retention] of [['links','reference'],['recordings','archive'],['paused','reference']]){
    await sources.register({id,name:'Generated '+id,kind:'local-files',deviceId:'generated',platform:'macos',retention});
  }
  const at=(minute:number)=>new Date(Date.UTC(2025,0,1,0,minute)).toISOString();
  const reference=async(sourceId:string,minute:number)=>(await files.revision({sourceId,sizeBytes:12,item:{
    externalId:'file-'+minute,revision:'v1',observedAt:at(minute),kind:'file',layer:'reference',
    title:'Generated link '+minute,uri:'file:///generated/'+minute,
  }},()=>{})).id;
  const {id:recording}=await files.transcriptRevision('recordings',{
    externalId:'recording',kind:'file',title:'Generated recording',observedAt:at(20),deleted:false,
  },'Generated export',{durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'Generated transcript'}]},()=>{});
  const links:string[]=[];
  for(let i=0;i<20;i++)links.push(await reference('links',i));
  const paused=await reference('paused',21);
  await sources.update('paused',{enabled:false});

  // Each scope has a fresh cache key. Selection must reach the oldest link before applying the display limit.
  const check=(scope:QueryScope,shown:string[],limited:boolean)=>t.test(scope.kind,async t=>{
    const detail=t.mock.method(files,'detail'),fileView=t.mock.method(files,'fileView');
    const view=await workbench.read({template:'project',scope});
    detail.mock.restore();
    fileView.mock.restore();

    const rows=view.data.files;
    assert.ok(Array.isArray(rows));
    assert.ok(view.spec.components.some(c=>c.type==='list'&&c.itemKey==='files'));
    assert.deepEqual(rows.map(row=>row.id),shown);
    assert.deepEqual(view.spec.components.flatMap(c=>c.type==='status'?[c.textKey]:[]),limited?['limited']:[]);
    assert.deepEqual(rows.slice(0,2).map(row=>[row.original,row.extraction]),[[true,'ready'],[false,'unsupported']]);
    // Compare both retention modes with canonical FileViews outside the measured read.
    for(const [index,id] of shown.slice(0,2).entries()){
      const {item,sourceId,retention,canOpenOriginal,originMissing,coverage}=await files.fileView(id);
      assert.deepEqual(rows[index],{id,title:item.title,source:sourceId,retention,original:canOpenOriginal,originMissing,
        extraction:coverage.extraction.status,semantic:coverage.semantic.status,embedding:coverage.embedding.status,
        reason:coverage.extraction.reason??null,coverage});
    }
    for(const [name,spy] of [['detail',detail],['fileView',fileView]] as const){
      const ids=spy.mock.calls.map(call=>call.arguments[0]);
      assert.deepEqual({undisplayed:ids.filter(id=>!shown.includes(id)).length,repeated:ids.length-new Set(ids).size},
        {undisplayed:0,repeated:0},name+' should run at most once per displayed file and never for other candidates');
    }
  });
  await check({kind:'all'},[recording,...links.slice(1).reverse()],true);
  await check({kind:'selection',evidenceIds:[links[0],paused,recording]},[recording,links[0]],false);
});
