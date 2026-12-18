import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import type {AppLayoutParseInput,CaptureInput,OcrBox,Transcript} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ContextItemView} from '../src/context-read-service.js';
import {contextItemToNormalizedFact,FactStreamReader,type NormalizedFact} from '../src/fact-stream.js';
import {polygonToBBox,extractKeyValueRows,groupOcrLines,isCenteredTimestampPill} from '../src/mobile-layout-parsers/geometry.js';
import {AppLayoutParserRegistry,defaultAppLayoutParserRegistry,structuredMobileFactFields} from '../src/mobile-layout-parsers/registry.js';
import {publishMobileLayoutOutputs} from '../src/mobile-layout-parsers/outputs.js';
import {createQueryAgentSpendingRunner,deterministicSpendingDraft} from '../src/plugins/spending-ledger/analyzer.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileProcessing} from '../src/file-processing.js';
import {ImageProcessing} from '../src/image-processing.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MaterialStore} from '../src/materials.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {installCaptureMemoryIntake} from '../src/capture-memory-intake.js';
import {testScope} from './fixtures/plugin-scope.js';

const box=(text:string,x:number,y:number,w:number,h=0.035):OcrBox=>({text,bbox:{x,y,w,h}});
const input=(packageName:string,ocrBoxes:OcrBox[],extra:Partial<AppLayoutParseInput>={}):AppLayoutParseInput=>({packageName,screenWidth:1080,screenHeight:2400,ocrBoxes,...extra});

test('geometry normalizes polygons, groups lines, detects timestamp pills and aligned key-values',()=>{
  const bbox=polygonToBBox([[100,200],[500,200],[500,280],[100,280]],1000,2000);
  assert.deepEqual(bbox,{x:0.1,y:0.1,w:0.4,h:0.04});
  const lines=groupOcrLines([box('10:20',0.45,0.1,0.1,0.025),box('商户全称：',0.08,0.3,0.2),box('示例商户',0.42,0.3,0.3)]);
  assert.equal(lines.length,2);
  assert.equal(isCenteredTimestampPill(lines[0]!),true);
  assert.deepEqual(extractKeyValueRows([box('商户全称：',0.08,0.3,0.2),box('示例商户',0.42,0.3,0.3)])[0]?.value,'示例商户');
});

test('parser registry supports in-place deterministic parser registration',()=>{
  const registry=new AppLayoutParserRegistry([]),fact={kind:'notification_event' as const,app:'fixture.app',body:'Generated notification'};
  const returned=registry.register({id:'fixture-parser',version:'1',parse:()=>({matched:true,parserId:'fixture-parser',parserVersion:'1',confidence:0.99,fact})});
  assert.equal(returned,registry);
  assert.deepEqual(registry.parse(input('fixture.app',[])).fact,fact);
});

test('WeChat OCR preserves peer, owner and group sender bubbles while excluding input chrome',()=>{
  const result=defaultAppLayoutParserRegistry.parse(input('com.tencent.mm',[
    box('项目讨论群(3)',0.3,0.035,0.42),box('10:20',0.45,0.14,0.1,0.025),
    box('小林',0.055,0.2,0.12,0.025),box('设计稿已更新',0.055,0.245,0.36,0.05),box('请查收',0.055,0.305,0.22,0.04),
    box('收到，我来看一下',0.58,0.4,0.34,0.05),box('输入消息',0.35,0.91,0.3),
  ]));
  assert.equal(result.matched,true);
  assert.equal(result.fact?.kind,'chat_session');
  if(result.fact?.kind!=='chat_session')assert.fail('chat fact expected');
  assert.equal(result.fact.chatTitle,'项目讨论群(3)');
  assert.equal(result.fact.isGroup,true);
  assert.deepEqual(result.fact.messages.map(message=>({sender:message.sender,isOwner:message.isOwner,text:message.text,timestamp:message.timestamp})),[
    {sender:'小林',isOwner:false,text:'设计稿已更新\n请查收',timestamp:'10:20'},
    {sender:undefined,isOwner:true,text:'收到，我来看一下',timestamp:undefined},
  ]);
  assert.ok(!structuredMobileFactFields(result.fact).message?.includes('输入消息'));
});

for(const packageName of ['com.tencent.mm','com.eg.android.AlipayGphone'])test(`${packageName} payment receipt extracts deterministic amount, merchant and transaction fields`,()=>{
  const result=defaultAppLayoutParserRegistry.parse(input(packageName,[
    box('支付成功',0.38,0.08,0.24),box('¥1,299.50',0.3,0.18,0.4,0.06),
    box('商户全称：',0.08,0.36,0.2),box('示例科技（北京）有限公司',0.42,0.36,0.5),
    box('付款方式：',0.08,0.44,0.2),box('零钱',0.42,0.44,0.25),
    box('交易时间：',0.08,0.52,0.2),box('2026年12月19日 12:30:45',0.42,0.52,0.5),
    box('交易单号：',0.08,0.6,0.2),box('2026121920004001110001',0.42,0.6,0.5),
  ],{capturedAt:'2026-12-19T12:40:00+08:00'}));
  assert.equal(result.matched,true,JSON.stringify(result));
  assert.deepEqual(result.fact,{kind:'payment_receipt',app:packageName,amount:1299.5,currency:'CNY',merchant:'示例科技（北京）有限公司',paymentMethod:'零钱',orderId:'2026121920004001110001',status:'支付成功',occurredAt:'2026-12-19T04:30:45.000Z'});
});

test('article parser accepts raw UI trees and positioned OCR with title, author, URL and body',()=>{
  const raw=defaultAppLayoutParserRegistry.parse({packageName:'com.xingin.xhs',screenWidth:1080,screenHeight:2400,rawUiTree:{children:[
    {viewId:'note_title',text:'Generated mobile parsing guide'},{viewId:'author_name',text:'Generated Author'},{viewId:'note_content',text:'A sufficiently detailed generated body for deterministic article extraction.'},{viewId:'url',text:'https://example.com/generated'},
  ]}});
  assert.equal(raw.fact?.kind,'content_view');
  if(raw.fact?.kind!=='content_view')assert.fail('content fact expected');
  assert.equal(raw.fact.author,'Generated Author');
  assert.equal(raw.fact.url,'https://example.com/generated');
  const ocr=defaultAppLayoutParserRegistry.parse(input('com.zhihu.android',[
    box('离线移动解析的架构边界',0.08,0.12,0.76,0.055),box('作者：示例作者',0.08,0.22,0.35),box('确定性几何规则先覆盖高置信度页面。',0.08,0.34,0.82,0.05),box('https://example.com/mobile-layout',0.08,0.44,0.76),
  ]));
  assert.equal(ocr.matched,true);
  assert.equal(ocr.fact?.kind,'content_view');
  if(ocr.fact?.kind!=='content_view')assert.fail('OCR content fact expected');
  assert.equal(ocr.fact.pageKind,'qa');
  assert.equal(ocr.fact.author,'示例作者');
});

test('Clean v2 context projection retains fields, page metadata, app version and structured fact',()=>{
  const fact={kind:'payment_receipt' as const,app:'com.tencent.mm',amount:42.5,currency:'CNY',merchant:'Generated Merchant',occurredAt:'2026-12-19T04:30:45.000Z'};
  const item={
    id:'item-1',modality:'event',sourceKind:'screen',payload:{kind:'screen',appId:'com.tencent.mm',appName:'WeChat',appVersionName:'8.0.50'},contentText:'Generated receipt',title:'',uri:null,
    outputs:[{id:'output-1',itemId:'item-1',kind:'structured_fact',revision:'1',contentText:'Generated receipt',current:true,createdAt:'2026-12-19T04:00:00Z',updatedAt:'2026-12-19T04:00:00Z',metadata:{fact,fields:{amount:['42.5'],merchant:['Generated Merchant'],occurredAt:[fact.occurredAt]},structuredKind:'payment_receipt',appVersion:'8.0.50',confidence:0.96}}],
  } as unknown as ContextItemView;
  const normalized=contextItemToNormalizedFact(item);
  assert.equal(normalized.structuredKind,'payment_receipt');
  assert.equal(normalized.appVersion,'8.0.50');
  assert.equal(normalized.fields?.amount?.[0],'42.5');
  assert.deepEqual(normalized.structuredFact,fact);
  assert.equal(normalized.structuredConfidence,0.96);
});

const factForAnalyzer=(structuredFact:NormalizedFact['structuredFact']):NormalizedFact=>({
  id:'fact-payment',deviceId:'device',deviceName:'Phone',platform:'android',source:'screen',capturedAt:'2026-12-19T04:30:45.000Z',occurredAt:'2026-12-19T04:30:45.000Z',eventEnd:'2026-12-19T04:30:45.000Z',eventTimeBasis:'observed',eventTimeSource:'capture',durationMs:0,appId:'com.tencent.mm',appName:'WeChat',windowTitle:'',text:'Generated payment evidence',structuredKind:structuredFact?.kind,structuredConfidence:structuredFact?0.98:undefined,structuredFact,fields:structuredFact?structuredMobileFactFields(structuredFact):undefined,
});

test('spending ledger uses zero-LLM deterministic entries and only falls back for unstructured facts',async()=>{
  let calls=0;
  const runner=createQueryAgentSpendingRunner(async()=>{calls++;throw new Error('LLM must not be called');});
  const drafts=await runner({date:'2026-12-19',timeZone:'Asia/Shanghai',locale:'zh-CN',facts:[factForAnalyzer({kind:'payment_receipt',app:'com.tencent.mm',amount:48.5,currency:'CNY',merchant:'Generated Restaurant',occurredAt:'2026-12-19T04:30:45.000Z'})],signal:new AbortController().signal});
  assert.equal(calls,0);
  assert.equal(drafts.length,1);
  assert.equal(drafts[0]?.merchant,'Generated Restaurant');
  assert.equal(drafts[0]?.amount,48.5);
  assert.equal(drafts[0]?.occurredAt,'2026-12-19T04:30:45.000Z');

  const fallback=createQueryAgentSpendingRunner(async input=>{
    calls++;
    assert.equal(input.evidenceIds?.includes('fact-payment'),false);
    return {answer:JSON.stringify({transactions:[{evidenceId:'plain-text',merchant:'Generated Fallback',amount:10,currency:'CNY',category:'other',channel:'Note'}]}),citations:[],trace:[],runId:randomUUID()};
  });
  const mixed=await fallback({date:'2026-12-19',timeZone:'Asia/Shanghai',locale:'zh-CN',facts:[factForAnalyzer({kind:'order_record',app:'fixture.shop',merchant:'Generated Shop',items:['Generated item'],amount:20,currency:'CNY',occurredAt:'2026-12-19T04:30:45.000Z'}),{...factForAnalyzer(undefined),id:'plain-text',structuredKind:undefined,structuredConfidence:undefined,fields:undefined}],signal:new AbortController().signal});
  assert.equal(calls,1);
  assert.deepEqual(mixed.map(draft=>draft.merchant).sort(),['Generated Fallback','Generated Shop']);
});

test('spending HTTP analysis accepts fully structured receipts without a configured model',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-zero-llm-'));
  const config:ConfigurationPlatformOptions={path:join(directory,'mote.yaml'),privateCredential:{token:'generated-zero-llm-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const node=await buildApp(config,{backgroundWorker:false});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  const id=randomUUID();
  await node.store.ingest({id,deviceId:'generated-phone',deviceName:'Generated Phone',platform:'android',source:'screen',capturedAt:'2026-12-19T04:30:45.000Z',durationMs:0,appId:'com.tencent.mm',appName:'WeChat',ocrText:'Generated payment receipt',privacy:{excluded:false,redacted:false,mode:'local'}});
  const fact={kind:'payment_receipt' as const,app:'com.tencent.mm',amount:48.5,currency:'CNY',merchant:'Generated Zero-LLM Merchant',occurredAt:'2026-12-19T04:30:45.000Z'};
  publishMobileLayoutOutputs(node.store.db,id,input('com.tencent.mm',[]),{matched:true,parserId:'generated-fixture',parserVersion:'1',confidence:0.98,fact});
  const dayFacts=new FactStreamReader(node.store).queryDay({date:'2026-12-19',timeZone:'Asia/Shanghai'}).dated;
  assert.equal(dayFacts.length,1);
  assert.ok(deterministicSpendingDraft(dayFacts[0]!),JSON.stringify(dayFacts[0]));
  const analyzed=await node.app.inject({method:'POST',url:'/api/plugins/spending-ledger/analyze',headers:{authorization:'Bearer generated-zero-llm-owner'},payload:{date:'2026-12-19',timeZone:'Asia/Shanghai'}});
  assert.equal(analyzed.statusCode,200,analyzed.body);
  assert.equal(analyzed.json().entriesAdded,1);
  const summary=await node.app.inject({method:'GET',url:'/api/plugins/spending-ledger/summary?from=2026-12-19&to=2026-12-19&tz=Asia/Shanghai',headers:{authorization:'Bearer generated-zero-llm-owner'}});
  assert.equal(summary.statusCode,200,summary.body);
  assert.equal(summary.json().modelConfigured,false);
  assert.equal(summary.json().entries[0].merchant,'Generated Zero-LLM Merchant');
});

async function imagePipelineFixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-layout-image-')),store=new Store(directory),materials=new MaterialStore(store);
  let clock=Date.now();
  const memoryWork=new MaterialMemoryWork(store,materials,()=>clock,()=>true),sources=new SourceStore(store,undefined,memoryWork.inputs),files=new FileStore(store,sources),engine=new ExecutionEngine(store);
  const processing=new FileProcessing(testScope(t),files,undefined,undefined,{executor:engine});
  await processing.runtime.ready;
  const transcript=paymentTranscript();
  processing.runtime.registry.get('image.http').process=async()=>transcript;
  const disposeIntake=installCaptureMemoryIntake(store,memoryWork),images=new ImageProcessing(store,processing,engine,{materials,probeOcr:async()=>true}),organizer=new MaterialOrganizerRuntime(store,materials,[],engine,memoryWork);
  t.after(async()=>{disposeIntake();await engine.close();await images.close();await organizer.close();await processing.close();await files.close();store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,materials,images,organizer};
}

function paymentTranscript():Transcript{
  const segment=(text:string,x:number,y:number,w:number,h=84)=>({startMs:0,endMs:0,text,imageLocation:{width:1080,height:2400,polygon:[[x,y],[x+w,y],[x+w,y+h],[x,y+h]] as [number,number][]}});
  return {durationMs:0,segments:[
    segment('支付成功',410,190,260),segment('¥48.50',350,420,380,140),
    segment('商户全称：',86,850,230),segment('示例餐饮有限公司',450,850,480),
    segment('付款方式：',86,1040,230),segment('余额宝',450,1040,260),
    segment('交易时间：',86,1230,230),segment('2026年12月19日 12:30:45',450,1230,540),
    segment('交易单号：',86,1420,230),segment('2026121920004001110001',450,1420,540),
  ]};
}

test('polygon OCR publishes Clean v2 outputs and reaches FTS and Memory inputs',async t=>{
  const f=await imagePipelineFixture(t),bytes=await sharp({create:{width:16,height:16,channels:3,background:'#aabbcc'}}).png().toBuffer(),id=randomUUID();
  await f.store.ingest({id,deviceId:'generated-android',deviceName:'Generated Phone',platform:'android',source:'screen',capturedAt:'2026-12-19T12:40:00+08:00',durationMs:0,appId:'com.eg.android.AlipayGphone',appName:'Alipay',ocrText:'',ocr:{status:'disabled'},privacy:{excluded:false,redacted:false,mode:'local'},imageMime:'image/png',imageBase64:bytes.toString('base64')});
  await f.images.tick();
  const outputs=f.store.db.prepare("SELECT kind,content_text FROM item_outputs WHERE item_id=? AND kind IN ('ocr_layout','structured_fact') AND current=1").all(id) as Array<{kind:string;content_text:string}>;
  assert.deepEqual(outputs.map(output=>output.kind).sort(),['ocr_layout','structured_fact']);
  const evidence=f.store.evidence([id])[0]!;
  assert.ok(evidence.ocrText.includes('¥48.50'));
  assert.ok(evidence.ocrText.includes('示例餐饮有限公司 CNY 48.5'));
  assert.ok(f.store.search({query:'示例餐饮'}).some(item=>item.id===id));
  const fact=new FactStreamReader(f.store).query({appIds:['com.eg.android.AlipayGphone']})[0]!;
  assert.equal(fact.structuredKind,'payment_receipt');
  assert.equal(fact.fields?.amount?.[0],'48.5');
  for(let i=0;i<30;i++)if(await f.organizer.tick(100)===0)break;
  const texts=f.materials.list({}).items.map(material=>f.materials.read(material.ref).text);
  assert.ok(texts.some(text=>text.includes('示例餐饮有限公司')),'OCR text must reach the Material/Memory extraction input');
});

test('raw UI tree ingress publishes structured output without bypassing unified FactStream',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-tree-')),store=new Store(directory);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const id=randomUUID();
  await store.ingest({id,deviceId:'generated-android',deviceName:'Generated Phone',platform:'android',source:'screen',capturedAt:'2026-12-19T04:00:00Z',durationMs:0,appId:'com.zhihu.android',appName:'Zhihu',ocrText:'Generated raw tree text',privacy:{excluded:false,redacted:false,mode:'local'},metadata:{version:1,observedAt:'2026-12-19T04:00:00Z',collector:{method:'accessibility'},screenWidth:1080,screenHeight:2400,appVersionName:'10.0',appVersionCode:1000,activityName:'fixture.ArticleActivity',rawUiTree:{children:[{viewId:'title',text:'Generated raw tree article'},{viewId:'author',text:'Generated Author'},{viewId:'content',text:'Generated raw UI article body with enough detail for deterministic extraction.'},{viewId:'url',text:'https://example.com/raw-tree'}]}}});
  const fact=new FactStreamReader(store).query({appIds:['com.zhihu.android']})[0]!;
  assert.equal(fact.structuredKind,'content_view');
  assert.equal(fact.pageKind,'qa');
  assert.equal(fact.url,'https://example.com/raw-tree');
  assert.equal(fact.appVersion,'10.0');
  assert.equal(fact.fields?.title?.[0],'Generated raw tree article');
});

test('Owner calibration routes persist isolated samples without touching items or memories',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-calibration-'));
  const config:ConfigurationPlatformOptions={path:join(directory,'mote.yaml'),privateCredential:{token:'generated-mobile-calibration-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const node=await buildApp(config,{backgroundWorker:false});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  const headers={authorization:'Bearer generated-mobile-calibration-owner'},counts=()=>({items:Number(node.store.db.prepare('SELECT count(*) n FROM items').get()!.n),memories:Number(node.store.db.prepare('SELECT count(*) n FROM memories').get()!.n)}),before=counts();
  const payload={sampleId:'sample-001',capturedAt:'2026-12-19T04:00:00Z',deviceId:'generated-phone',platform:'android',packageName:'com.tencent.mm',activityName:'fixture.ChatActivity',appVersionName:'8.0.50',appVersionCode:8050,screenWidth:1080,screenHeight:2400,densityDpi:440,rawUiTree:{className:'android.widget.FrameLayout',children:[{text:'Generated sample'}]},screenshotBase64:Buffer.from('generated-screenshot').toString('base64'),screenshotMime:'image/png',notes:'Generated calibration only'};
  assert.equal((await node.app.inject({method:'POST',url:'/api/dev/calibration-samples',payload})).statusCode,401);
  const created=await node.app.inject({method:'POST',url:'/api/dev/calibration-samples',headers,payload});
  assert.equal(created.statusCode,201,created.body);
  assert.equal(created.json().ok,true);
  assert.equal(created.json().sampleId,'sample-001');
  assert.ok(existsSync(join(directory,'calibration-samples','sample-001.json')));
  assert.ok(existsSync(join(directory,'calibration-samples','sample-001.png')));
  const document=JSON.parse(readFileSync(join(directory,'calibration-samples','sample-001.json'),'utf8'));
  assert.equal(document.rawUiTree.children[0].text,'Generated sample');
  assert.equal('screenshotBase64' in document,false);
  const listed=await node.app.inject({method:'GET',url:'/api/dev/calibration-samples',headers});
  assert.equal(listed.statusCode,200,listed.body);
  assert.equal(listed.json().total,1);
  assert.equal(listed.json().items[0].sampleId,'sample-001');
  assert.equal(listed.json().items[0].hasScreenshot,true);
  assert.equal('rawUiTree' in listed.json().items[0],false);
  assert.equal('screenshotBase64' in listed.json().items[0],false);
  assert.deepEqual(counts(),before);
});
