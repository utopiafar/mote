import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {parseAnswer} from '@mote/agent';
import {uiPageText,type UiPageV3} from '@mote/shared';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {buildApp} from '../src/app.js';
import {contextIndex} from '../src/context-index.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {sourceScopedReader} from '../src/query-source-scope.js';
import {searchSessionEpisodePage,searchSessionEpisodes,type SessionEpisodeOptions} from '../src/session-episode-folder.js';
import {SourceStore} from '../src/sources.js';

const at=(seconds:number)=>new Date(Date.UTC(2026,8,18)+Math.round(seconds*1000)).toISOString();
const range={after:at(0),before:at(86400)};
const directory={path:'/context/episodes',...range};
const phone='generated-phone';
const pixel=async()=>(await sharp({create:{width:8,height:8,channels:3,background:'#467a91'}}).png().toBuffer()).toString('base64');

async function fixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-generated-sessions-'));
  const store=await openTestStore(dir,{maintenance:false});
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  return store;
}

function base(second:number,appId:string,deviceId=phone){
  return {id:randomUUID(),deviceId,deviceName:'Generated device',platform:'android' as const,
    capturedAt:at(second),appId,appName:'Generated '+appId,durationMs:0,windowTitle:'',ocrText:'',privacy:{collection:'content' as const,mode:'local' as const}};
}
function activity(second:number,appId:string,durationMs:number,deviceId=phone){
  return {...base(second,appId,deviceId),source:'activity',durationMs,privacy:{collection:'activity',mode:'none'}};
}
function page(second:number,appId:string,text:string,deviceId=phone,activityName='generated.DetailActivity'){
  const capturedAt=at(second);
  const uiPage:UiPageV3={version:3,scope:'visible_window',adapterId:'generated.fields',adapterVersion:'1',
    appVersion:'1.0',activity:activityName,status:'ok',truncated:false,observations:{firstAt:capturedAt,lastAt:capturedAt,count:1},
    objects:[{kind:'article',fields:[{name:'body',values:[{text,source:'text'}]}]}]};
  return {...base(second,appId,deviceId),source:'ui_page',ocrText:uiPageText(uiPage),
    metadata:{version:1,observedAt:capturedAt,collector:{method:'accessibility'},uiPage}};
}
function screen(second:number,appId:string,text:string,imageBase64?:string){
  return {...base(second,appId),source:'screen',ocrText:text,
    ...(imageBase64?{imageMime:'image/png',imageBase64,ocr:{status:text?'completed':'pending'}}:{})};
}

test('720 generated fragments fold into 24 bounded sessions with exact scroll and screenshot provenance',async t=>{
  const store=await fixture(t),image=await pixel();
  const rows:{id:string}[]=[],expected:{id:string}[][]=[];
  const repeated='合成列车通知显示车次变更后可以在线办理改签';
  const system=['com.android.launcher3','com.android.systemui','com.miui.home','com.android.keyguard','com.google.android.inputmethod.latin','com.android.settings','com.android.permissioncontroller','com.apple.springboard'];
  for(let visit=0;visit<24;visit++){
    const start=visit*240+10,app='generated.app.'+(visit%3);
    const noise=[
      activity(start-5,system[visit%system.length],4000),
      page(start-4,'generated.noise','合成授权提示',phone,'generated.GrantPermissionsActivity'),
      screen(start-3,'com.android.systemui','合成通知栏'),
      activity(start-2,app,0),activity(start-1,app,0),page(start,app,'首页 推荐 更多'),
    ];
    const active=Array.from({length:10},(_,i)=>activity(start+i*2,app,4000));
    const scroll=Array.from({length:12},(_,i)=>page(start+i*2+1,app,[
      '首页','返回',i%2?repeated+'。':repeated,'合成行程 '+visit,'合成分段 '+i,'更多',
    ].join('\n')));
    const shown=[...active,...scroll,screen(start+24,app,'合成站台 4\n'+repeated,image),screen(start+25,app,'',image)];
    rows.push(...noise,...shown);
    expected.push(shown.sort((a,b)=>a.capturedAt.localeCompare(b.capturedAt)));
  }
  for(let i=0;i<rows.length;i+=300)await store.ingestBatch(rows.slice(i,i+300).reverse());
  // PostgreSQL rejects database writes at execution and reports even temp-table writes.
  await store.db.transaction(async tx=>{
    await tx.run('SET TRANSACTION READ ONLY');
    // Pending backend statistics may still include the ingest transaction.
    const mutations=async ()=>(await tx.get('SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::bigint n FROM pg_stat_xact_user_tables'))!.n;
    const before=await mutations();
    const result=await searchSessionEpisodePage(store,{...range,limit:100});
    assert.equal(result.scannedCaptures,720);
    assert.equal(result.scanTruncated,false);
    assert.equal(result.hasMore,false);
    assert.equal(result.episodes.length,24);
    assert.equal(result.episodes.reduce((n,e)=>n+e.memberCount,0),576);
    for(const [visit,episode] of [...result.episodes].reverse().entries()){
      const ids=expected[visit].map(row=>row.id);
      assert.equal(episode.deviceId,phone);
      assert.equal(episode.appId,'generated.app.'+(visit%3));
      assert.equal(episode.firstAt,at(visit*240+10));
      assert.equal(episode.lastAt,at(visit*240+35));
      assert.equal(episode.durationMs,22000,'overlapping four-second samples at two-second intervals');
      assert.deepEqual(episode.memberIds,ids);
      assert.equal(episode.memberCount,24);
      assert.equal(episode.membersTruncated,false);
      assert.deepEqual(episode.screenCaptureIds,ids.slice(-2));
      assert.equal(episode.screenshotCount,2);
      assert.equal(episode.hasBlindSpotScreenshots,true);
      assert.equal(episode.contentMemberIds.length,13);
      assert.ok(episode.contentMemberIds.includes(ids.at(-2)!));
      assert.equal(episode.contentMemberIds.includes(ids.at(-1)!),false);
      const lines=episode.dedupedText.split('\n');
      assert.equal(lines.filter(line=>line.includes(repeated)).length,1);
      assert.equal(lines.filter(line=>line.startsWith('合成分段 ')).length,12);
      assert.ok(lines.includes('合成站台 4'));
      assert.deepEqual(lines.filter(line=>line.startsWith('合成行程 ')),['合成行程 '+visit]);
      assert.doesNotMatch(episode.preview,/首页|返回|推荐|更多|合成授权提示|合成通知栏/);
      assert.match(episode.episodeId,/^ep_[a-f0-9]{32}$/);
    }
    assert.deepEqual(await searchSessionEpisodes(store,range),result.episodes.slice(0,20));
    assert.equal(await mutations(),before,'no inserts, updates or deletes during folding or ranking');
  });
  t.diagnostic('720 captures → 24 sessions (30:1, 96.67% fewer), 576 members, 48 screenshots, 24 blind spots');
});

test('gap equality, device/app isolation, state series, interval union and [after,before) boundaries',async t=>{
  const store=await fixture(t),app='generated.reader';
  const first=page(10,app,'合成段落开端'),edge=page(190,app,'合成边界命中'),later=page(370.001,app,'另一次访问');
  const state={...activity(400,app,0),stateSeries:{version:1,samples:[
    {at:at(400),durationMs:0},{at:at(405),durationMs:4000},{at:at(410),durationMs:10000},{at:at(450),durationMs:40000},
  ]}};
  const secondary=page(60,'generated.other','合成其他应用'),other=page(20,app,'合成其他设备','generated-tablet');
  const nested=activity(409,app,2000);
  await store.ingestBatch([first,other,secondary,edge,later,state,nested,activity(430,app,0),page(440,app,'窗外内容')]);
  const scope={after:at(10),before:at(440)};
  const all=await searchSessionEpisodes(store,scope);
  assert.equal(all.length,4);
  const selected=await searchSessionEpisodes(store,{...scope,appId:app,deviceId:phone});
  assert.deepEqual(selected.map(e=>e.memberIds),[[later.id,state.id,nested.id],[first.id,edge.id]]);
  assert.equal(selected[0].durationMs,10000);
  assert.equal(selected[0].lastAt,at(410));
  assert.equal(selected[1].durationMs,0,'elapsed browsing time is not attributed as measured activity');
  assert.deepEqual(selected,all.filter(e=>e.appId===app&&e.deviceId===phone));
  assert.equal((await searchSessionEpisodes(store,{...scope,appId:app,deviceId:phone,gapMs:179999})).length,3);
  assert.deepEqual((await searchSessionEpisodes(store,{...scope,collection:'activity'})).map(e=>e.memberIds),[[state.id,nested.id]]);
  assert.deepEqual(await searchSessionEpisodes(store,{after:at(400),before:at(405)}),[]);
  assert.deepEqual(await searchSessionEpisodes(store,{...scope,sourceIds:[]}),[]);
  assert.deepEqual(await searchSessionEpisodes(store,{...scope,source:'note'}),[]);
  assert.deepEqual(await searchSessionEpisodes(store,{...scope,sourceId:'unrelated'}),[]);
  await assert.rejects(async ()=>await searchSessionEpisodes(store,{before:at(1)} as SessionEpisodeOptions),/after/);
  await assert.rejects(async ()=>await searchSessionEpisodes(store,{after:at(1)} as SessionEpisodeOptions),/before/);
  await assert.rejects(async ()=>await searchSessionEpisodes(store,{after:at(1),before:at(1)}),/before must be later than after/);
  await assert.rejects(async ()=>await searchSessionEpisodes(store,{...range,gapMs:-1}),/gapMs/);
});

test('stable ID includes omitted members, preserves blind spots, clips Unicode and refreshes current OCR',async t=>{
  const store=await fixture(t),app='generated.long',image=await pixel();
  const text=page(100,app,'甲'.repeat(599)+'🚆'+'乙'.repeat(2398)+'🌊尾部');
  const burst=Array.from({length:80},(_,i)=>activity(10+i,app,1000));
  const blind=screen(101,app,'',image);
  await store.ingestBatch([...burst,text,blind]);
  const [initial]=await searchSessionEpisodes(store,range);
  assert.equal(initial.memberCount,82);
  assert.equal(initial.memberIds.length,64);
  assert.equal(initial.membersTruncated,true);
  assert.ok(initial.memberIds.includes(text.id));
  assert.ok(initial.memberIds.includes(blind.id));
  assert.deepEqual(initial.screenCaptureIds,[blind.id]);
  assert.equal(initial.preview,'甲'.repeat(599));
  assert.equal(initial.dedupedText,'甲'.repeat(599)+'🚆'+'乙'.repeat(2398));
  await store.delete(burst[78].id);
  const [updated]=await searchSessionEpisodes(store,range);
  assert.deepEqual(updated.memberIds,initial.memberIds);
  assert.notEqual(updated.episodeId,initial.episodeId);
  const onlyScreen={...range,source:'screen' as const};
  const [pending]=await searchSessionEpisodes(store,onlyScreen);
  assert.equal(pending.dedupedText,'');
  assert.ok(pending.hasBlindSpotScreenshots);
  assert.deepEqual(await searchSessionEpisodes(store,{...onlyScreen,query:'登机'}),[]);
  await store.savePerception(blind.id,'ocr',{id:randomUUID(),text:'合成登机提示',fingerprint:'a'.repeat(64)});
  const [recognized]=await searchSessionEpisodes(store,{...onlyScreen,query:'登机'});
  assert.equal(recognized.episodeId,pending.episodeId);
  assert.equal(recognized.hasBlindSpotScreenshots,false);
  assert.deepEqual(recognized.contentMemberIds,[blind.id]);
  assert.equal(recognized.preview,'合成登机提示');
});

test('scrolling replaces clipped paragraphs, keeps different prices and excludes private or shadowed records',async t=>{
  const store=await fixture(t),app='generated.books';
  const clipped='合成图书的详细信息涵盖装帧与目录';
  const first=page(10,app,clipped+'…\n首页 | 搜索 | 我的\n预估价格 19.90 元');
  const next=page(12,app,'新版'+clipped+'说明\n预估价格 19.99 元');
  const hidden=page(13,app,'影子正文'),privateRow=page(14,app,'已排除正文');
  await store.ingestBatch([first,next,hidden,privateRow]);
  await store.db.run('UPDATE items SET canonical_item_id=$1 WHERE id=$2', [first.id,hidden.id]);
  await store.db.run('UPDATE items SET privacy_excluded=true WHERE id=$1', [privateRow.id]);
  const [session]=await searchSessionEpisodes(store,range);
  assert.deepEqual(session.memberIds,[first.id,next.id]);
  assert.equal(session.dedupedText,'新版'+clipped+'说明\n预估价格 19.90 元\n预估价格 19.99 元');
  assert.deepEqual(await searchSessionEpisodes(store,{...range,query:'正文'}),[]);
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('background-model-authorization',$1)", [JSON.stringify({state:'on',excludedSourceIds:['device:'+phone]})]);
  assert.deepEqual(await searchSessionEpisodes(store,range),[]);
});

test('BM25 ranks body text before limiting and never uses app labels, including Chinese bigrams and questions',async t=>{
  const store=await fixture(t);
  const pairs=[
    ['价格','降噪耳机价格 329 元'],['退票','高铁退票手续费按票价计算'],
    ['我昨天看的高铁退票手续费是多少？','高铁退票手续费按票价计算'],
    ['请问降噪耳机的价格是多少','降噪耳机价格 329 元'],
    ['露营','周末露营地点在合成森林公园'],['报销','差旅报销材料待整理'],
    ['之前讨论的会议纪要在哪里','合成会议纪要已归档'],['我上周的快递取件时间是什么时候','快递取件时间为周五下午'],
  ];
  const targets=[...new Set(pairs.map(([,text])=>text))].map((text,i)=>page(10+i,'generated.topic.'+i,text));
  const related=[
    '价格趋势报告涵盖十个地区过去一年的家庭用品价格指数变化情况，附录给出抽样方法和各期统计数据',
    '退票窗口业务暂停公告，查询营业时间请留意大厅广播及入口处的通知牌，人工窗口暂时没有恢复日期',
    '降噪耳机维修预约','合成高铁车次表','机场手续费说明','会议室纪要摘要','快递业务时间变更',
  ].map((text,i)=>page(25+i,'generated.related.'+i,text));
  const labelOnly=Array.from({length:105-related.length},(_,i)=>({...page(60+i,'generated.feed.'+i,'合成无关记录 '+i),appName:'价格退票助手'}));
  await store.ingestBatch([...targets,...related,...labelOnly]);
  assert.equal((await searchSessionEpisodes(store,{...range,limit:999})).length,100);
  const ranks=await Promise.all(pairs.map(async ([query,body])=>{
    const target=targets.find(row=>row.ocrText===body)!;
    const hits=await searchSessionEpisodes(store,{...range,query,limit:8});
    const rank=hits.findIndex(e=>e.memberIds.includes(target.id))+1;
    assert.ok(rank>=1&&rank<=3,query+' ranked '+rank);
    return rank;
  }));
  assert.deepEqual(await searchSessionEpisodes(store,{...range,query:'助手'}),[]);
  assert.deepEqual(await searchSessionEpisodes(store,{...range,query:'价格 退票'}),[]);
  assert.deepEqual((await searchSessionEpisodes(store,{...range,query:'价格'})).map(e=>e.memberIds),[[targets[0].id],[related[0].id]]);
  assert.deepEqual(await searchSessionEpisodes(store,{...range,appId:labelOnly[0].appId,query:'价格'}),[]);
  assert.deepEqual((await searchSessionEpisodes(store,{...range,appId:targets[0].appId,query:'价格'})).map(e=>e.memberIds),[[targets[0].id]]);
  t.diagnostic('Generated BM25 ranks among 111 sessions ['+ranks.join(', ')+'], Recall@8 = '+ranks.filter(rank=>rank>0&&rank<=8).length+'/'+pairs.length);
});

test('RRF uses normalized in-scope vectors, rejects weak lexical misses and fuses both channels',async t=>{
  const store=await fixture(t);
  const older=page(1,'generated.train','退票流程'),newer=page(10,'generated.plane','退票入口'),noise=page(20,'generated.map','合成地图');
  await store.ingestBatch([older,newer,noise]);
  const episodes=await searchSessionEpisodes(store,range);
  const [map,plane,train]=episodes.map(e=>e.episodeId);
  const search=async (query:string,vectors:Map<string,number[]|Float32Array>,appId?:string)=>(await searchSessionEpisodes(store,{
    ...range,query,appId,queryVector:new Float32Array([2,0]),episodeVectors:vectors,
  })).map(e=>e.episodeId);
  assert.deepEqual(await search('退票',new Map()),[plane,train]);
  assert.deepEqual(await search('火星大气',new Map([[map,[1,3]],[train,[0,0]],[plane,[NaN,0]],['ep_foreign',[2,0]]])),[]);
  assert.deepEqual(await search('行程泡汤咋办',new Map([[train,new Float32Array([7,1])],[map,[1,4]],[plane,[1]]])),[train]);
  assert.deepEqual(await search('行程泡汤咋办',new Map([[train,[7,1]]]),noise.appId),[]);
  assert.deepEqual(await search('退票',new Map([[train,[8,1]],[map,[1,4]]])),[train,plane,map]);
});

test('context-index HTTP and the synchronous directory retain archived segments, with bounded capture summaries on the first page',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-generated-episode-directory-'));
  const token='generated-episode-owner-token-012345';
  const node=await buildApp({path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:join(dir,'token')},
    initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},diagnostics:{enabled:false},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},
    {backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  const store=node.store,appId='generated.booking',image=await pixel();
  const body=page(10,appId,'合成高铁退票手续费\n'+'甲'.repeat(1000)),blind=screen(12,appId,'',image);
  const earlier=page(2,'generated.editor','合成早期编辑内容');
  await store.ingestBatch([earlier,body,blind]);
  for(const [i,record] of [earlier,body].entries())await store.archive.save('generated-segment-'+i,'generated-group-'+i,'1',
    {kind:'segment',text:'Generated segment '+i,metadata:{complete:true}},[{id:record.id,fingerprint:(await store.archive.fingerprint(record.id))!}],'fixture','1','config');
  const read=async(args:Record<string,string>)=>{
    const response=await node.app.inject({url:'/api/context-index?'+new URLSearchParams(args),headers:{authorization:'Bearer '+token}});
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  };
  const prior=await read({path:directory.path,limit:'1'});
  assert.equal('captureEpisodes' in prior,false,'unbounded navigation keeps the archive-only contract');
  assert.equal(prior.entries.length,1);
  assert.ok(prior.nextCursor);
  const result=await read({...directory,limit:'1'});
  assert.deepEqual(result.entries,prior.entries);
  assert.equal(result.entries[0].expand,'segments');
  assert.ok(result.nextCursor);
  assert.equal(result.captureEpisodes.length,1);
  assert.equal(result.coverage.moreCaptureEpisodes,true);
  assert.equal(result.coverage.captureScanTruncated,false);
  const [summary]=result.captureEpisodes;
  assert.equal(summary.appName,body.appName);
  assert.equal(summary.firstAt,at(10));
  assert.equal(summary.lastAt,at(12));
  assert.equal(summary.durationMs,0);
  assert.equal(summary.preview.length,600);
  assert.equal(summary.screenshotCount,1);
  assert.equal(summary.hasBlindSpotScreenshots,true);
  assert.deepEqual(summary.memberIds,[body.id,blind.id]);
  assert.deepEqual(summary.screenCaptureIds,[blind.id]);
  assert.equal(summary.expand,'evidence');
  assert.doesNotMatch(JSON.stringify(summary),/dedupedText|ocrText|imageBase64|rawUiTree|disclosureDependencies/);
  const query=await read({...directory,query:'退票'});
  assert.deepEqual(query.captureEpisodes,[summary]);
  const agentPage=await node.featureServices.archiveReader.catalog!({...directory,query:'退票'}) as typeof query;
  assert.deepEqual(agentPage.captureEpisodes,[summary],'the Cordis reader exposes the same scoped session');
  assert.deepEqual((await read({...directory,appId:'generated.absent'})).captureEpisodes,[]);
  const sync=await contextIndex(store,{page:()=>{throw Error('no memory reads');}},node.sources,{...directory,limit:1});
  assert.ok('captureEpisodes' in sync);
  assert.deepEqual(JSON.parse(JSON.stringify(sync.captureEpisodes)),[summary]);
  assert.ok(sync.nextCursor);
  const second=await contextIndex(store,{page:()=>{throw Error('no memory reads');}},node.sources,{...directory,limit:1,cursor:sync.nextCursor});
  assert.equal('captureEpisodes' in second,false);
  assert.equal(second.entries.length,1);
  assert.notDeepEqual(second.entries,sync.entries);
});

test('a delivered session permits only shown anchors, requires evidence before pixels, and never grants a raw UUID across runs',async t=>{
  const store=await fixture(t),sources=new SourceStore(store),reader=new EvidenceReader(store,sources);
  const diagnostics=new ServerDiagnostics({directory:join(store.directory,'logs'),enabled:false});
  await diagnostics.init();
  const appId='generated.chat',image=await pixel();
  const burst=Array.from({length:72},(_,i)=>activity(10+i,appId,500));
  const body=page(85,appId,'合成话题\n明天交付样品'),blind=screen(90,appId,'',image);
  const foreign=page(100,'generated.private','UNSHOWN_BODY','generated-other');
  await store.ingestBatch([...burst,body,blind,foreign]);
  let allowScreens=true;
  const assertions:string[][]=[];
  const agent=reader.agent({diagnostics,allowQueryImages:()=>true,assertEvidence:ids=>assertions.push([...ids]),
    exposurePolicy:new EvidenceExposurePolicy([],context=>allowScreens||context.sourceKind!=='screen')});
  const bridge=await startBridge(agent,{question:'Generated episode',hostContextToolMode:'all-native',deviceId:phone,...range},30);
  t.after(async()=>{await bridge.close();await diagnostics.close();reader.dispose();});
  const stage=(name:string,args:Record<string,unknown>)=>bridge.prepareDelivery(name,args,new AbortController().signal);
  const deliver=async(name:string,args:Record<string,unknown>)=>{
    const result=await stage(name,args);
    result.confirm();
    return result.value as {data:any;image?:{data:string};imageView?:{original:{sha256:string}}};
  };
  const args={path:directory.path,query:'样品'};
  const skipped=await stage('context_index',args);
  skipped.discard();
  assert.deepEqual(bridge.evidenceDependencies.ids,[]);
  await assert.rejects(stage('evidence',{ids:[blind.id]}),/Discover originals/);
  const discovery=await deliver('context_index',args);
  assert.doesNotMatch(JSON.stringify(discovery),/UNSHOWN_BODY|disclosureDependencies|dedupedText/);
  const [summary]=discovery.data.captureEpisodes;
  assert.deepEqual(summary.screenCaptureIds,[blind.id]);
  assert.ok(summary.memberIds.includes(body.id));
  assert.equal(summary.membersTruncated,true);
  const omitted=burst.at(-1)!.id;
  assert.equal(summary.memberIds.includes(omitted),false);
  assert.equal(bridge.evidenceDependencies.complete,true);
  const allMembers=[...burst,body,blind].map(row=>row.id);
  assert.deepEqual(new Set(bridge.evidenceDependencies.ids),new Set(allMembers));
  assert.deepEqual(assertions.at(-1),allMembers);
  assert.equal(bridge.records.size,0,'a preview never supplies original evidence');
  const cite=()=>parseAnswer(JSON.stringify({answer:'Generated answer',citationIds:[body.id]}),bridge.records);
  assert.throws(cite,/not retrieved/);
  await assert.rejects(stage('evidence',{ids:[omitted]}),/Discover originals/);
  await assert.rejects(stage('evidence',{ids:[foreign.id]}),/Discover originals/);
  await assert.rejects(stage('read_image',{id:blind.id}),/Expand derived evidence/);
  const expanded=await deliver('evidence',{ids:[body.id,blind.id]});
  assert.deepEqual(expanded.data.map((r:{id:string})=>r.id),[body.id,blind.id]);
  assert.equal(expanded.data[0].ocrText,body.ocrText);
  assert.equal(expanded.data[1].ocrText,'');
  assert.equal(cite().citations[0].id,body.id);
  assert.equal(bridge.imageReadReceipts.length,0);
  const pixels=await deliver('read_image',{id:blind.id});
  assert.equal(pixels.image?.data,image);
  assert.equal(bridge.imageReadReceipts.length,1);
  assert.equal(bridge.imageReadReceipts[0].id,blind.id);
  assert.deepEqual(await agent.evidence({ids:[blind.id]}),[],'no ambient permission from prior discovery');
  await assert.rejects(agent.readImage!({id:blind.id}),/Image not found/);
  const scoped=sourceScopedReader(agent,()=>[]);
  assert.deepEqual((await scoped.catalog!(directory) as any).captureEpisodes,[]);
  allowScreens=false;
  assert.deepEqual((await deliver('evidence',{ids:[blind.id]})).data,[]);
  await assert.rejects(stage('read_image',{id:blind.id,view:'metadata'}),/outside scope|deleted/);
  const denied=await deliver('context_index',args);
  assert.deepEqual(denied.data.captureEpisodes,[]);
  allowScreens=true;
  await store.delete(blind.id);
  assert.deepEqual((await deliver('evidence',{ids:[blind.id]})).data,[]);
});

test('catalog discovery respects the app filter, per-run grants and post-discovery privacy changes',async t=>{
  const store=await fixture(t),reader=new EvidenceReader(store,new SourceStore(store));
  const diagnostics=new ServerDiagnostics({directory:join(store.directory,'logs'),enabled:false});
  await diagnostics.init();
  const appId='generated.detail',image=await pixel();
  const body=page(1,appId,'合成详情'),blind=screen(2,appId,'',image),other=page(3,'generated.second','合成详情');
  await store.ingestBatch([body,blind,other]);
  const agent=reader.agent({diagnostics,allowQueryImages:()=>true});
  const input={question:'Generated catalog',hostContextToolMode:'catalog' as const,deviceId:phone};
  const bridge=await startBridge(agent,input,20),independent=await startBridge(agent,input,10);
  t.after(async()=>{await independent.close();await bridge.close();await diagnostics.close();reader.dispose();});
  const call=async(name:string,args:Record<string,unknown>)=>{
    const prepared=await bridge.prepareDelivery(name,args,new AbortController().signal);
    prepared.confirm();
    return prepared.value as {data:any;image?:{data:string}};
  };
  const name='context_index',definition=await call('capability_discover',{name});
  const discovery=await call('capability_execute',{name,version:definition.data.version,argumentsJson:JSON.stringify({...directory,appId,query:'详情'})});
  assert.deepEqual(discovery.data.captureEpisodes.map((episode:{memberIds:string[]})=>episode.memberIds),[[body.id,blind.id]]);
  assert.equal(bridge.evidenceDependencies.ids.includes(other.id),false);
  await assert.rejects(independent.prepareDelivery('evidence',{ids:[blind.id]},new AbortController().signal),/Discover originals/);
  assert.equal((await call('evidence',{ids:[blind.id]})).data[0].id,blind.id);
  assert.equal((await call('read_image',{id:blind.id})).image?.data,image);
  await store.db.run('UPDATE items SET privacy_excluded=true WHERE id=$1', [body.id]);
  await store.db.run('UPDATE items SET canonical_item_id=$1 WHERE id=$2', [other.id,blind.id]);
  assert.deepEqual((await call('evidence',{ids:[body.id,blind.id]})).data,[]);
  await assert.rejects(call('read_image',{id:blind.id,view:'metadata'}),/outside scope|deleted/);
});

test('the latest 10,000 capture ceiling is observable and independent of the result limit',async t=>{
  const store=await fixture(t);
  const older=page(0,'generated.earlier','超出候选范围的合成事件');
  const prefix=[older,...Array.from({length:1774},(_,i)=>activity(i+1,'generated.idle',0))];
  const start=1800,after=at(start),before=at(start+26.5*3600);
  const rows=Array.from({length:8226},(_,i)=>{
    const visit=Math.floor(i/18),index=i%18,time=start+visit*208+index;
    const app='generated.news.'+(visit%4);
    if(index===0)return activity(time,'com.android.systemui',1000);
    if(index<13)return activity(time,app,index%3?1000:0);
    if(index===17)return screen(time,app,'合成截图 '+visit);
    return page(time,app,'合成滚动正文\n话题编号 '+visit+'\n合成段落 '+index+(i===13?'\n早期深蓝锚点':''));
  });
  const all=[...prefix,...rows];
  for(let i=0;i<all.length;i+=500)await store.ingestBatch(all.slice(i,i+500));
  const report=await searchSessionEpisodePage(store,{after,before,limit:1});
  assert.equal(report.scannedCaptures,8226);
  assert.equal(report.matchedCount,457);
  assert.equal(report.hasMore,true);
  assert.equal(report.episodes.length,1);
  assert.equal(report.scanTruncated,false);
  const full=await searchSessionEpisodePage(store,{after:at(0),before,query:'早期深蓝锚点',limit:1});
  assert.equal(full.scannedCaptures,10000);
  assert.equal(full.scanTruncated,true);
  assert.equal(full.matchedCount,1);
  assert.ok(full.episodes[0].memberIds.includes(rows[13].id),'a late rank pass retains matches beyond the first result page');
  const clipped=await searchSessionEpisodePage(store,{after:at(0),before,query:'超出候选范围'});
  assert.deepEqual(clipped.episodes,[]);
  assert.equal(clipped.scanTruncated,true);
  assert.deepEqual((await searchSessionEpisodes(store,{after:at(0),before:after,query:'超出候选范围'}))[0].memberIds,[older.id]);
  t.diagnostic('Generated 26.5 h window: 8,226 captures → 457 sessions (18:1, 94.44% fewer). Wider window: 10,000 of 10,001 candidates scanned.');
});
