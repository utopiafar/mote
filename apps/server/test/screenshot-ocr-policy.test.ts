import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {uiPageText,type UiPageV3} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {COMPANION_MIN_TEXT_LENGTH,COMPANION_WINDOW_MS,evaluateScreenshotOcrPolicy,findScreenshotTextCompanion} from '../src/screenshot-ocr-policy.js';
import {structuredObject} from './fixtures/structured-page.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';

const androidChat={platform:'android',appId:'com.tencent.mm',appName:'WeChat',windowTitle:'合成聊天对象'};

test('system launcher, SystemUI, lock screen, input method, settings and permission surfaces are cold stored',()=>{
  for(const appId of ['com.miui.home','com.android.systemui','com.android.settings','com.android.keyguard','com.google.android.inputmethod.latin','com.android.permissioncontroller','com.huawei.android.launcher','com.oppo.launcher','com.apple.springboard','com.apple.dock']){
    const decision=evaluateScreenshotOcrPolicy({platform:'android',appId,appName:'Generated'});
    assert.equal(decision.shouldRunOcr,false,appId);
    assert.equal(decision.priority,'cold_store');
    assert.equal(decision.reason,'system_surface');
  }
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,appName:'锁屏'}).reason,'system_surface');
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,activityName:'com.example.launcher.Launcher'}).reason,'system_surface');
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,activityName:'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity'}).reason,'system_surface');
});

test('payment password, verification code and credential manager screens are cold stored',()=>{
  for(const windowTitle of ['请输入支付密码','短信验证码','Verification code','输入密码']){
    const decision=evaluateScreenshotOcrPolicy({...androidChat,windowTitle});
    assert.equal(decision.shouldRunOcr,false,windowTitle);
    assert.equal(decision.reason,'sensitive_surface');
  }
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,appId:'com.x8bit.bitwarden',windowTitle:'Vault'}).reason,'sensitive_surface');
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,clientOcrText:'您的验证码是 482913'}).reason,'sensitive_surface');
  // Bills and payment results stay in the blind spot.
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,windowTitle:'支付成功'}).priority,'blindspot');
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,windowTitle:'账单'}).priority,'blindspot');
});

test('sufficient client OCR text and dense accessibility companions skip redundant OCR',()=>{
  const client=evaluateScreenshotOcrPolicy({...androidChat,clientOcrText:'合成的端侧识别正文，长度已经足够覆盖当前页面的内容，无需再次解析。'});
  assert.deepEqual(client,{shouldRunOcr:false,priority:'cold_store',reason:'client_ocr_sufficient'});
  const companion=evaluateScreenshotOcrPolicy({...androidChat,companion:{textLength:COMPANION_MIN_TEXT_LENGTH,deltaMs:COMPANION_WINDOW_MS}});
  assert.deepEqual(companion,{shouldRunOcr:false,priority:'cold_store',reason:'accessibility_text_coverage'});
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,companion:{textLength:COMPANION_MIN_TEXT_LENGTH,deltaMs:COMPANION_WINDOW_MS+1}}).priority,'blindspot','companions outside the window do not cover this screenshot');
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,clientOcrText:'太短'}).priority,'blindspot');
});

test('mobile screens without text coverage and thin Flutter pages run OCR first',()=>{
  assert.deepEqual(evaluateScreenshotOcrPolicy(androidChat),{shouldRunOcr:true,priority:'blindspot',reason:'no_text_coverage'});
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,companion:{textLength:12,deltaMs:1500}}).reason,'thin_accessibility_text');
  assert.equal(evaluateScreenshotOcrPolicy({...androidChat,appId:'com.taobao.idlefish',appName:'闲鱼',activityName:'com.idlefish.flutterbridge.flutterboost.boost.FishFlutterBoostActivity'}).reason,'flutter_or_canvas_surface');
  assert.equal(evaluateScreenshotOcrPolicy({platform:'ios',appId:'com.example.generated',appName:'Generated',windowTitle:'合成聊天'}).priority,'blindspot');
  assert.deepEqual(evaluateScreenshotOcrPolicy({platform:'macos',appId:'com.example.generated',appName:'Generated',windowTitle:'Generated'}),{shouldRunOcr:true,priority:'normal',reason:'desktop_screen_no_coverage'});
  // Ordinary generated fixtures without system, sensitive or companion signals keep running OCR.
  for(const input of [{},{platform:'android',appId:'generated.screen',appName:'Generated screen'},{platform:'android',appId:'com.example.archive',appName:'Archive App'},{platform:'macos',appId:'com.apple.Safari',appName:'Safari'}]){
    const decision=evaluateScreenshotOcrPolicy(input);
    assert.equal(decision.shouldRunOcr,true,JSON.stringify(input));
    assert.ok(['blindspot','normal'].includes(decision.priority));
  }
});

function page(body:string[],at:string):UiPageV3{
  return {version:3,scope:'visible_window',adapterId:'generated.fields',adapterVersion:'1',appVersion:'1.0',activity:'fixture.ArticleActivity',status:'ok',truncated:false,
    observations:{firstAt:at,lastAt:at,count:1},objects:[structuredObject({kind:'article',title:'Generated article',author:'Generated author',body:body.map(text=>({text}))})]};
}

test('companion lookup is bounded to the same device and app within the window',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-ocr-companion-'));
  const node=await buildApp(config(directory),{agent,backgroundWorker:false});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const at='2026-12-20T08:00:00.000Z',screenId=randomUUID(),headers={authorization:`Bearer ${node.configurationBootstrap.owner.token}`};
  const ingestPage=(body:string[],capturedAt:string,deviceId:string,appId:string)=>node.app.inject({method:'POST',url:'/api/captures',headers,payload:{id:randomUUID(),deviceId,deviceName:'Generated phone',platform:'android',source:'ui_page',appId,appName:'Generated App',capturedAt,durationMs:0,ocrText:uiPageText(page(body,capturedAt)),privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},metadata:{version:1,observedAt:capturedAt,collector:{method:'accessibility'},uiPage:page(body,capturedAt)}}});
  const dense=Array.from({length:6},(_,index)=>`Generated dense paragraph ${index} with enough accessibility text to cover the page.`);
  assert.equal((await ingestPage(dense,at,'companion-phone','com.tencent.mm')).statusCode,201);
  assert.equal((await ingestPage(dense,'2026-12-20T08:00:30.000Z','companion-phone','com.tencent.mm')).statusCode,201,'outside window');
  assert.equal((await ingestPage(dense,at,'other-phone','com.tencent.mm')).statusCode,201,'other device');
  assert.equal((await ingestPage(dense,at,'companion-phone','com.example.other')).statusCode,201,'other app');
  const found=await findScreenshotTextCompanion(node.store.db,{deviceId:'companion-phone',appId:'com.tencent.mm',capturedAt:at,excludeId:screenId});
  assert.ok(found);
  assert.ok(found!.textLength>=COMPANION_MIN_TEXT_LENGTH);
  assert.equal(found!.deltaMs,0);
  assert.equal(await findScreenshotTextCompanion(node.store.db,{deviceId:'companion-phone',appId:'com.example.missing',capturedAt:at}),null);
});

const agent={configured:false,query:async()=>{throw Error('No live model in generated fixtures');},close:async()=>{}};
function config(dir:string):ConfigurationPlatformOptions{return {path:join(dir,'mote.yaml'),privateCredential:{token:'generated-ocr-policy-owner-token-0123456',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},diagnostics:{enabled:false},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};}

test('automatic screenshot OCR skips system, sensitive and covered screens while blind spots, explicit retries and file images still run',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-ocr-policy-'));
  const node=await buildApp(config(directory),{agent,backgroundWorker:false});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  await node.processing.saveImageDefault({endpoint:'http://127.0.0.1:9012/ocr'});
  let ocrCalls=0;
  node.processing.runtime.registry.get('image.http').process=async()=>{
    ocrCalls++;
    return {durationMs:0,segments:[{startMs:0,endMs:0,text:`Central PP-OCRv5 text #${ocrCalls}`}]};
  };
  await authorizeFixtureModels(node);
  const headers={authorization:`Bearer ${node.configurationBootstrap.owner.token}`};
  const pngs=['#556677','#667788','#778899','#8899aa','#99aabb','#aabbcc'].map(background=>sharp({create:{width:24,height:24,channels:3,background}}).png().toBuffer().then(buffer=>buffer.toString('base64')));
  const nextPng=pngs[Symbol.iterator]();
  const screen=async(input:{deviceId:string;appId:string;appName:string;capturedAt:string;windowTitle?:string})=>{
    const entry=nextPng.next();assert.ok(!entry.done,'each screen uses distinct generated pixels');const id=randomUUID(),imageBase64=await entry.value;
    const response=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:{id,deviceId:input.deviceId,deviceName:'Generated phone',platform:'android',source:'screen',capturedAt:input.capturedAt,durationMs:0,appId:input.appId,appName:input.appName,...(input.windowTitle?{windowTitle:input.windowTitle}:{}),ocrText:'',ocr:{status:'disabled'},privacy:{excluded:false,redacted:false,mode:'local'},imageMime:'image/png',imageBase64}});
    assert.equal(response.statusCode,201,response.body);
    return id;
  };
  const at=(seconds:number)=>new Date(Date.parse('2026-12-20T09:00:00Z')+seconds*1000).toISOString();
  const launcher=await screen({deviceId:'policy-phone',appId:'com.miui.home',appName:'Launcher',capturedAt:at(0)});
  const sensitive=await screen({deviceId:'policy-phone',appId:'com.example.pay',appName:'Generated Pay',capturedAt:at(1),windowTitle:'请输入支付密码'});
  const covered=await screen({deviceId:'policy-phone',appId:'com.xingin.xhs',appName:'Xiaohongshu',capturedAt:at(2)});
  const companionId=randomUUID(),body=Array.from({length:6},(_,index)=>`Generated dense note paragraph ${index} covering the Xiaohongshu page.`);
  const companionResponse=await node.app.inject({method:'POST',url:'/api/captures',headers,payload:{id:companionId,deviceId:'policy-phone',deviceName:'Generated phone',platform:'android',source:'ui_page',appId:'com.xingin.xhs',appName:'Xiaohongshu',capturedAt:at(3),durationMs:0,ocrText:uiPageText(page(body,at(3))),privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},metadata:{version:1,observedAt:at(3),collector:{method:'accessibility'},uiPage:page(body,at(3))}}});
  assert.equal(companionResponse.statusCode,201,companionResponse.body);
  const chat=await screen({deviceId:'policy-phone',appId:'com.tencent.mm',appName:'WeChat',capturedAt:at(4),windowTitle:'合成聊天对象'});
  const flutter=await screen({deviceId:'policy-phone',appId:'com.taobao.idlefish',appName:'闲鱼',capturedAt:at(5),windowTitle:'合成商品详情'});
  await node.perception.tick();
  assert.deepEqual({launcher:(await node.perception.detail(launcher)).jobs.find(job=>job.name==='ocr')?.state,sensitive:(await node.perception.detail(sensitive)).jobs.find(job=>job.name==='ocr')?.state,covered:(await node.perception.detail(covered)).jobs.find(job=>job.name==='ocr')?.state},{launcher:'cancelled',sensitive:'cancelled',covered:'cancelled'});
  for(const id of [launcher,sensitive,covered])assert.equal((await node.perception.detail(id)).jobs.find(job=>job.name==='ocr')?.error,'screenshot_ocr_cold_store');
  assert.deepEqual({chat:(await node.perception.detail(chat)).products.length,flutter:(await node.perception.detail(flutter)).products.length},{chat:1,flutter:1},'blind spots run OCR: '+JSON.stringify({chat:(await node.perception.detail(chat)).jobs,flutter:(await node.perception.detail(flutter)).jobs}));
  assert.equal(ocrCalls,2);
  // An explicit owner retry overrides the automatic cold-store decision.
  assert.equal((await node.perception.retry(sensitive,true,false)).queued,true);
  await node.perception.tick();
  const retried=await node.perception.detail(sensitive);
  assert.equal(retried.jobs.find(job=>job.name==='ocr')?.state,'succeeded');
  assert.equal(retried.products.length,1);
  assert.equal(ocrCalls,3);
});

const coveredAndroid={
  platform:'android',screenWidth:1000,screenHeight:2000,
  companion:{textLength:500,deltaMs:-3000},
};
const larkScreen={...coveredAndroid,appId:'com.ss.android.lark'};
const syntheticChat=(text='')=>({children:[
  {viewId:'group_name',text:'Generated group'},
  {viewId:'chat_message_list_view',children:[{children:[
    {viewId:'bubble_layout_content_slot',bounds:{x:90,y:500,w:740,h:300},children:[
      {viewId:'reply_group',text:'Generated quotation '.repeat(8)},
      {viewId:'message',text,bounds:{x:110,y:620,w:690,h:140}},
    ]},
  ]}]},
  {viewId:'input_shrink',text:'Generated suggestion '.repeat(8),bounds:{x:0,y:1600,w:1000,h:220}},
]});

test('current empty Lark bubbles override a nearby inbox even without activity, after privacy and client OCR checks',()=>{
  const chat={...larkScreen,rawUiTree:syntheticChat()};
  assert.deepEqual(evaluateScreenshotOcrPolicy(chat),{shouldRunOcr:true,priority:'blindspot',reason:'chat_body_missing'});
  assert.equal(evaluateScreenshotOcrPolicy({...chat,windowTitle:'输入密码'}).reason,'sensitive_surface');
  assert.equal(evaluateScreenshotOcrPolicy({...chat,clientOcrText:'Generated OCR covering this whole message'}).reason,'client_ocr_sufficient');
  for(const change of [{rawUiTree:syntheticChat('Generated body')},{rawUiTree:undefined},{screenHeight:undefined},{appId:'fixture.other'},{platform:'ios'}])
    assert.equal(evaluateScreenshotOcrPolicy({...chat,...change}).reason,'accessibility_text_coverage');
});

test('Lark loading screens stay cold, unresolved web bodies override dense companions and readable DOM keeps normal routing',()=>{
  const web={...larkScreen,activityName:'fixture.WebContainerFullScreenOptActivity'};
  const icon={className:'android.widget.Image',text:'synthetic_asset_'.repeat(12),bounds:{x:10,y:440,w:60,h:60}};
  const tab={className:'android.widget.TextView',text:'我的',bounds:{x:60,y:1810,w:100,h:48}};
  const body=(text:string)=>({className:'android.widget.TextView',text,bounds:{x:100,y:830,w:800,h:60}});
  const tree=(text:string)=>({children:[{className:'android.webkit.WebView',bounds:{x:0,y:200,w:1000,h:1700},children:[
    {className:'android.webkit.WebView'}, {viewId:'root',children:[icon,tab,body(text)]},
  ]}]});
  assert.deepEqual(evaluateScreenshotOcrPolicy({...web,rawUiTree:tree('')}),{shouldRunOcr:true,priority:'blindspot',reason:'webview_body_missing'});
  for(const text of ['加载中...','登录中…','Loading']){
    assert.deepEqual(evaluateScreenshotOcrPolicy({...web,companion:null,rawUiTree:tree(text)}),{shouldRunOcr:false,priority:'cold_store',reason:'webview_loading'});
  }
  const progress={viewId:'web_load_progressbar'};
  assert.equal(evaluateScreenshotOcrPolicy({...web,rawUiTree:{children:[progress,tree('')]}}).reason,'webview_loading');
  assert.equal(evaluateScreenshotOcrPolicy({...web,rawUiTree:{children:[progress,tree('Generated article body '.repeat(6))]}}).reason,'accessibility_text_coverage');
  assert.equal(evaluateScreenshotOcrPolicy({...web,rawUiTree:tree('Generated page'),companion:null}).shouldRunOcr,true);
  assert.equal(evaluateScreenshotOcrPolicy({...web,rawUiTree:tree(''),appId:'fixture.browser'}).reason,'accessibility_text_coverage');
  assert.equal(evaluateScreenshotOcrPolicy({...web,activityName:'fixture.OtherActivity',rawUiTree:tree('')}).reason,'accessibility_text_coverage');
});

test('only confirmed empty XHS feeds and empty visible Idlefish price regions override adequate text coverage',()=>{
  const tabs=[{text:'发现',bounds:{x:460,y:130,w:80,h:60}},{text:'首页',bounds:{x:60,y:1870,w:80,h:60}}];
  const feed={...coveredAndroid,appId:'com.xingin.xhs',activityName:'fixture.IndexActivityV2',rawUiTree:{children:tabs}};
  assert.equal(evaluateScreenshotOcrPolicy(feed).reason,'feed_body_missing');
  assert.equal(evaluateScreenshotOcrPolicy({...feed,activityName:undefined}).reason,'feed_body_missing');
  assert.equal(evaluateScreenshotOcrPolicy({...feed,activityName:'fixture.NoteDetailActivity'}).reason,'accessibility_text_coverage');
  assert.equal(evaluateScreenshotOcrPolicy({...feed,rawUiTree:{children:[...tabs,{text:'Generated card',bounds:{x:100,y:690,w:400,h:80}}]}}).reason,'accessibility_text_coverage');
  const price={viewId:'fixture:id/detail_price_layout',bounds:{x:0,y:320,w:1000,h:160}};
  const listing={...coveredAndroid,appId:'com.taobao.idlefish',activityName:'fixture.DetailActivity',rawUiTree:{children:[price]}};
  assert.equal(evaluateScreenshotOcrPolicy(listing).reason,'listing_price_missing');
  for(const change of [{activityName:'fixture.MainActivity'},{rawUiTree:{children:[{...price,children:[{text:'¥21'}]}]}},
    {rawUiTree:{children:[{...price,bounds:{...price.bounds,y:2500}}]}}])
    assert.equal(evaluateScreenshotOcrPolicy({...listing,...change}).reason,'accessibility_text_coverage');
});

test('only Xiaomi update lists and the auto-update prompt are maintenance surfaces, maps remain OCR eligible',()=>{
  const market={platform:'android',appId:'com.xiaomi.market',activityName:'fixture.MarketTabActivity'};
  const prompt={children:[{viewId:'fixture:id/auto_update_via_wifi_checkbox'}]};
  assert.equal(evaluateScreenshotOcrPolicy({...market,rawUiTree:prompt}).reason,'system_surface');
  assert.equal(evaluateScreenshotOcrPolicy({...market,activityName:'fixture.UpdateListActivity'}).reason,'system_surface');
  for(const other of [market,{...market,activityName:'fixture.DetailActivity',rawUiTree:prompt},{...market,appId:'fixture.store',activityName:'fixture.UpdateListActivity'}])
    assert.equal(evaluateScreenshotOcrPolicy(other).priority,'blindspot');
  assert.equal(evaluateScreenshotOcrPolicy({...coveredAndroid,appId:'com.autonavi.minimap',activityName:'fixture.NewMapActivity',
    rawUiTree:{className:'android.view.SurfaceView'},companion:{textLength:12,deltaMs:0}}).priority,'blindspot');
});

test('automatic image processing forwards the current tree, runs OCR over a stale inbox and publishes only the message body',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-chat-routing-'));
  const node=await buildApp(config(directory),{agent,backgroundWorker:false});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  await node.processing.saveImageDefault({endpoint:'http://127.0.0.1:9012/ocr'});
  await authorizeFixtureModels(node);
  let calls=0;
  const segment=(text:string,y:number)=>({startMs:0,endMs:0,text,imageLocation:{width:500,height:1000,polygon:[[90,y],[330,y],[330,y+36],[90,y+36]] as [number,number][]}});
  node.processing.runtime.registry.get('image.http').process=async()=>{
    calls++;
    return {durationMs:0,segments:[segment('Generated body',320),segment('Generated input',850)]};
  };
  const capturedAt='2026-10-11T07:35:00.000Z',id=randomUUID();
  const common={deviceId:'fixture-chat',deviceName:'Generated device',appId:larkScreen.appId,appName:'Generated app',platform:'android' as const,durationMs:0,
    privacy:{excluded:false,redacted:true,mode:'local' as const,collection:'content' as const}};
  const at='2026-10-11T07:34:57.000Z',uiPage=page(['Generated inbox content '.repeat(10)],at);
  await node.store.ingest({...common,id:randomUUID(),source:'ui_page',capturedAt:at,ocrText:uiPageText(uiPage),metadata:{version:1,observedAt:at,collector:{method:'accessibility'},uiPage}});
  const imageBase64=(await sharp({create:{width:20,height:40,channels:3,background:'#234567'}}).png().toBuffer()).toString('base64');
  await node.store.ingest({...common,id,source:'screen',capturedAt,ocrText:'',ocr:{status:'disabled'},imageBase64,imageMime:'image/png',
    metadata:{version:1,observedAt:capturedAt,screenWidth:1000,screenHeight:2000,rawUiTree:syntheticChat()}});
  assert.ok((await findScreenshotTextCompanion(node.store.db,{...common,capturedAt}))!.textLength>=COMPANION_MIN_TEXT_LENGTH);
  await node.perception.tick();
  assert.equal(calls,1);
  const row=await node.store.db.get("SELECT metadata_json FROM item_outputs WHERE item_id=$1 AND kind='structured_fact' AND current=true", [id]);
  assert.ok(row);
  assert.deepEqual(row.metadata_json.fact.messages,[{text:'Generated body',isOwner:false}]);
  // Re-run the same geometry with legacy inline metadata and distinct pixels
  // so the second screenshot cannot reuse the first OCR product.
  const db=node.store.db,legacyId=randomUUID();
  assert.ok(await db.get("SELECT 1 FROM item_cold_payloads WHERE item_id=$1 AND kind='raw_ui_tree'", [id]));
  const legacyImage=await sharp({create:{width:20,height:40,channels:3,background:'#765432'}}).png().toBuffer();
  await node.store.ingest({...common,id:legacyId,source:'screen',capturedAt,ocrText:'',ocr:{status:'disabled'},
    imageBase64:legacyImage.toString('base64'),imageMime:'image/png',
    metadata:{version:1,observedAt:capturedAt,screenWidth:1000,screenHeight:2000,rawUiTree:syntheticChat()}});
  await db.run(`UPDATE items SET payload_json=jsonb_set(payload_json #- '{metadata,rawUiTreeCold}',
    '{metadata,rawUiTree}',$1::jsonb) WHERE id=$2`, [JSON.stringify(syntheticChat()),legacyId]);
  await db.run('DELETE FROM item_cold_payloads WHERE item_id=$1', [legacyId]);
  await node.perception.tick();
  assert.equal(calls,2);
  const outputs=async (itemId:string)=>await db.all(`SELECT kind,revision,content_text,metadata_json FROM item_outputs
    WHERE item_id=$1 AND kind IN ('structured_fact','ocr_layout') AND current=true ORDER BY kind`, [itemId]);
  assert.deepEqual((await outputs(id)).map(output=>output.kind),['ocr_layout','structured_fact']);
  assert.deepEqual(await outputs(id),await outputs(legacyId));
  for(const itemId of [id,legacyId]){
    const policy=await db.get("SELECT (metadata_json#>>'{ocr_policy}') AS priority FROM pipeline_work_queue WHERE kind='image_input' AND item_id=$1", [itemId]);
    assert.equal(policy?.priority,'blindspot');
  }
});
