import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import sharp from 'sharp';
import {captureSchema,type AppLayoutParseInput,type CaptureInput,type OcrBox,type Transcript} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {FeatureScope} from '../src/features/index.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ContextItemView} from '../src/context-read-service.js';
import {contextItemToNormalizedFact,FactStreamReader,type NormalizedFact} from '../src/fact-stream.js';
import {polygonToBBox,extractKeyValueRows,groupOcrLines,isCenteredTimestampPill} from '../src/mobile-layout-parsers/geometry.js';
import {AppLayoutParserRegistry,defaultAppLayoutParserRegistry,structuredMobileFactFields} from '../src/mobile-layout-parsers/registry.js';
import {MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD,publishMobileLayoutOutputs} from '../src/mobile-layout-parsers/outputs.js';
import {createQueryAgentSpendingRunner,deterministicSpendingDraft} from '../src/plugins/spending-ledger/analyzer.js';
import {createSpendingLedgerPlugin} from '../src/plugins/spending-ledger/index.js';
import {createMoteContextPort} from '../src/plugins/plugin-context-service.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {evaluateScreenshotOcrPolicy} from '../src/screenshot-ocr-policy.js';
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
const pixelInput=(packageName:string,activityName:string,children:AppLayoutParseInput['rawUiTree'][]):AppLayoutParseInput=>({packageName,activityName,appVersionName:'generated',screenWidth:1200,screenHeight:2608,rawUiTree:{className:'android.widget.FrameLayout',bounds:{x:0,y:0,w:1200,h:2608},children:children.filter(Boolean)}});
const pixelNode=(text:string,x:number,y:number,w:number,h=54,extra:Record<string,unknown>={})=>({text,className:'android.widget.TextView',bounds:{x,y,w,h},...extra});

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

test('XHS note detail uses calibrated wide-text geometry and strips comments and input chrome',()=>{
  const result=defaultAppLayoutParserRegistry.parse(pixelInput('com.xingin.xhs','com.xingin.matrix.notedetail.NoteDetailActivity',[
    pixelNode('合成作者',270,202,180,54,{viewId:'com.xingin.xhs:id/nickNameTV'}),
    pixelNode('合成笔记标题',45,1498,1110,59,{viewId:'com.xingin.xhs:id/0_resource_name_obfuscated'}),
    pixelNode('用于回归验证的合成正文，包含足够的文本长度与 #合成话题 标签。',45,1587,1110,180),
    pixelNode('合成评论内容',183,2100,900,73),pixelNode('输入评论',45,2410,555,108),{contentDesc:'点赞 128',bounds:{x:636,y:2380,w:180,h:168}},
  ]));
  assert.equal(result.parserId,'xhs-layout');assert.equal(result.channel,'ui_tree');
  assert.deepEqual(result.fact,{kind:'content_view',app:'com.xingin.xhs',title:'合成笔记标题',author:'合成作者',bodyPreview:'用于回归验证的合成正文，包含足够的文本长度与 #合成话题 标签。',pageKind:'note',tags:['合成话题'],stats:{likes:'128'}});
});

test('XHS recommendation OCR returns separate two-column card summaries',()=>{
  const result=defaultAppLayoutParserRegistry.parse(input('com.xingin.xhs',[
    box('合成卡片标题甲',0.04,0.35,0.4,0.05),box('合成作者甲',0.04,0.43,0.2),box('12',0.4,0.43,0.06),
    box('合成卡片标题乙',0.55,0.35,0.4,0.05),box('合成作者乙',0.55,0.43,0.2),box('24',0.9,0.43,0.06),box('首页',0.04,0.95,0.1),
  ],{activityName:'com.xingin.xhs.index.v2.IndexActivityV2',screenWidth:1200,screenHeight:2608}));
  assert.equal(result.channel,'ocr');
  if(result.fact?.kind!=='content_feed')assert.fail('feed fact expected');
  assert.deepEqual(result.fact.items.map(item=>item.title),['合成卡片标题甲','合成卡片标题乙']);
  assert.deepEqual(result.fact.items.map(item=>item.interaction),['12','24']);
});

test('Zhihu answer detail keeps leading wide paragraphs and removes actions and recommendations',()=>{
  const result=defaultAppLayoutParserRegistry.parse(pixelInput('com.zhihu.android','com.zhihu.android.mix.activity.ContentMixProfileActivity',[
    pixelNode('合成问题标题',48,195,1104,100),pixelNode('合成答主',48,110,300,50,{viewId:'com.zhihu.android:id/author'}),
    pixelNode('第一段合成回答正文，长度足以被确定性正文规则识别。',48,429,1104,150),pixelNode('第二段合成回答正文，继续保留版面顺序与段落边界。',48,744,1104,180),
    pixelNode('赞同',648,1497,315,54),pixelNode('合成相关推荐',48,1884,540,114,{clickable:true}),
  ]));
  assert.equal(result.parserId,'zhihu-layout');
  assert.deepEqual(result.fact,{kind:'content_view',app:'com.zhihu.android',title:'合成问题标题',author:'合成答主',bodyPreview:'第一段合成回答正文，长度足以被确定性正文规则识别。\n第二段合成回答正文，继续保留版面顺序与段落边界。',pageKind:'qa'});
  const feed=defaultAppLayoutParserRegistry.parse(pixelInput('com.zhihu.android','com.zhihu.android.app.ui.activity.MainActivity',[
    pixelNode('合成信息流问题标题甲',48,600,1000,80),pixelNode('合成信息流问题标题乙',48,1000,1000,80),pixelNode('搜索',800,150,250,60),
  ]));
  assert.equal(feed.fact?.kind,'content_feed');
  if(feed.fact?.kind==='content_feed')assert.equal(feed.fact.items.length,2);
});

test('Bilibili video detail extracts UP author and bounded engagement without recommendation cards',()=>{
  const result=defaultAppLayoutParserRegistry.parse(pixelInput('tv.danmaku.bili','com.bilibili.ship.theseus.detail.UnitedBizDetailsActivity',[
    pixelNode('1.2万',36,950,150,50,{viewId:'tv.danmaku.bili:id/views'}),pixelNode('36',192,950,100,50,{viewId:'tv.danmaku.bili:id/danmakus'}),
    {viewId:'tv.danmaku.bili:id/author_layout',bounds:{x:36,y:1040,w:600,h:70},children:[pixelNode('合成UP主',100,1050,250,50)]},
    pixelNode('合成视频标题',36,1140,900,60,{viewId:'tv.danmaku.bili:id/title'}),pixelNode('合成视频简介与 #合成标签',36,1240,1100,100,{viewId:'tv.danmaku.bili:id/desc'}),
    {viewId:'tv.danmaku.bili:id/frame_like',bounds:{x:36,y:1400,w:180,h:70},children:[pixelNode('128',60,1410,100,50)]},
    {viewId:'tv.danmaku.bili:id/frame_coin',bounds:{x:240,y:1400,w:180,h:70},children:[pixelNode('24',260,1410,100,50)]},
    pixelNode('合成推荐视频标题',36,1900,900,60,{viewId:'tv.danmaku.bili:id/title'}),
  ]));
  assert.deepEqual(result.fact,{kind:'media_view',app:'tv.danmaku.bili',title:'合成视频标题',author:'合成UP主',bodyPreview:'合成视频简介与 #合成标签',tags:['合成标签'],stats:{views:'1.2万',danmaku:'36',likes:'128',coins:'24'},pageKind:'video'});
});

test('Bilibili OCR refuses comment-only screens without video evidence',()=>{
  const result=defaultAppLayoutParserRegistry.parse(input('tv.danmaku.bili',[box('合成评论与讨论内容',0.04,0.4,0.8),box('合成评论回复正文',0.14,0.5,0.7)],{activityName:'com.bilibili.ship.theseus.detail.UnitedBizDetailsActivity',screenWidth:1200,screenHeight:2608}));
  assert.equal(result.matched,false);
});

test('Idlefish native and Flutter listings produce product facts rather than payments',()=>{
  const native=defaultAppLayoutParserRegistry.parse(pixelInput('com.taobao.idlefish','com.taobao.idlefish.detail.DetailActivity',[
    {viewId:'com.taobao.idlefish:id/desc_root_layout',bounds:{x:36,y:500,w:1128,h:800},children:[pixelNode('合成商品标题\n价格 42.50\n几乎全新',36,500,1128,300)]},
    pixelNode('合成卖家',150,900,250,60,{viewId:'com.taobao.idlefish:id/user_info_nick'}),pixelNode('合成地区',800,900,250,60,{viewId:'com.taobao.idlefish:id/user_info_aoi_info'}),
  ]));
  assert.deepEqual(native.fact,{kind:'product_listing',app:'com.taobao.idlefish',title:'合成商品标题',price:42.5,currency:'CNY',seller:'合成卖家',location:'合成地区',condition:'几乎全新',description:'合成商品标题\n价格 42.50\n几乎全新'});
  const flutter=defaultAppLayoutParserRegistry.parse(input('com.taobao.idlefish',[box('合成 Flutter 商品',0.04,0.28,0.7),box('¥88.00',0.04,0.38,0.3),box('卖家：合成卖家',0.04,0.48,0.35)],{activityName:'com.idlefish.flutterbridge.flutterboost.boost.FishFlutterBoostActivity',screenWidth:1200,screenHeight:2608}));
  assert.equal(flutter.channel,'ocr');assert.equal(flutter.fact?.kind,'product_listing');
  const home=defaultAppLayoutParserRegistry.parse(input('com.taobao.idlefish',[box('合成推荐商品',0.04,0.28,0.7),box('¥88.00',0.04,0.38,0.3)],{activityName:'com.taobao.idlefish.maincontainer.activity.MainActivity',screenWidth:1200,screenHeight:2608}));
  assert.equal(home.matched,false);
});

test('Idlefish Flutter detail and inquiry pages without native view ids fall back to semantic text outlines',()=>{
  const flutterActivity='com.idlefish.flutterbridge.flutterboost.boost.FishFlutterBoostActivity';
  const semantic=(lines:string[],activityName?:string,extra:Partial<AppLayoutParseInput>={})=>pixelInput('com.taobao.idlefish',activityName??'',lines.map((text,index)=>({text,className:index%2?'android.view.View':'android.widget.TextView',bounds:{x:40,y:200+index*60,w:900,h:48},...(index%2?{contentDesc:text}:{})})),extra);
  const detail=defaultAppLayoutParserRegistry.parse(semantic(['返回','分享','合成九成新机械键盘 几乎全新','¥128.00','想要 12','浏览 345','我想要','立即购买','包邮','卖家 合成卖家','卖家回应及时','成色 九成新','发货地 浙江杭州','合成宝贝描述：办公室闲置，功能完好，包邮出。'],flutterActivity));
  assert.equal(detail.matched,true,JSON.stringify(detail));
  assert.equal(detail.parserVersion,'1.2.0');
  assert.equal(detail.channel,'ui_tree');
  assert.ok(detail.confidence>=MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD);
  assert.deepEqual(detail.fact,{kind:'product_listing',app:'com.taobao.idlefish',title:'合成九成新机械键盘 几乎全新',price:128,currency:'CNY',seller:'合成卖家',location:'浙江杭州',condition:'九成新',description:'合成九成新机械键盘 几乎全新\n¥128.00\n想要 12\n浏览 345\n我想要\n立即购买\n包邮\n卖家 合成卖家\n卖家回应及时\n成色 九成新\n发货地 浙江杭州\n合成宝贝描述：办公室闲置，功能完好，包邮出。'});
  const inquiry=defaultAppLayoutParserRegistry.parse(semantic(['卖家昵称 合成卖家','在线','合成聊单商品 全新未拆封','¥45','我想要','发送','你好，这个还在吗？'],flutterActivity));
  assert.equal(inquiry.matched,true,JSON.stringify(inquiry));
  assert.ok(inquiry.confidence>=MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD);
  assert.deepEqual(inquiry.fact,{kind:'product_listing',app:'com.taobao.idlefish',title:'合成聊单商品 全新未拆封',price:45,currency:'CNY',seller:'合成卖家',condition:'全新未拆封',description:'卖家昵称 合成卖家\n在线\n合成聊单商品 全新未拆封\n¥45\n我想要\n发送\n你好，这个还在吗？'});
  // A yuan-denominated price is still a price.
  const yuan=defaultAppLayoutParserRegistry.parse(semantic(['合成 元计价商品','260 元','包邮自提','我想要'],undefined));
  assert.equal(yuan.fact?.price,260);
  assert.equal(yuan.fact?.title,'合成 元计价商品');
  // Recommendation feeds keep several listings or lack the detail call to action.
  const feed=defaultAppLayoutParserRegistry.parse(semantic(['首页','搜索','合成推荐商品甲','¥88.00','12人想要','包邮','超赞','合成推荐商品乙','¥66.00','3人想要','包邮','合成推荐商品丙','¥199','8人想要','包邮'],flutterActivity));
  assert.equal(feed.matched,false,JSON.stringify(feed));
  const twoCards=defaultAppLayoutParserRegistry.parse(semantic(['首页','搜索','合成推荐商品甲','¥88.00','12人想要','包邮','超赞','合成推荐商品乙','¥66.00','3人想要','包邮']));
  assert.equal(twoCards.matched,false,JSON.stringify(twoCards));
  const pricedOnly=defaultAppLayoutParserRegistry.parse(semantic(['合成只有价格的页面','¥88.00','浏览 12'],flutterActivity));
  assert.equal(pricedOnly.matched,false);
  assert.ok(pricedOnly.diagnostics?.includes('product_title_or_price_missing'));
  assert.equal(defaultAppLayoutParserRegistry.parse(semantic(['合成推荐商品甲','¥88.00','12人想要','包邮','超赞'],'com.taobao.idlefish.maincontainer.activity.MainActivity')).matched,false);
});

test('Lark chat tree separates owner bubbles and MainActivity projects conversation rows',()=>{
  const chat=defaultAppLayoutParserRegistry.parse(pixelInput('com.ss.android.lark','com.ss.android.lark.chatwindow.ChatWindowActivity',[
    pixelNode('合成项目群(3)',366,154,288,64,{viewId:'com.ss.android.lark:id/group_name'}),
    {viewId:'com.ss.android.lark:id/msg_swipe_view',bounds:{x:60,y:500,w:500,h:180},children:[pixelNode('合成成员',100,510,150,35),pixelNode('合成对方消息',100,560,350,55)]},
    {viewId:'com.ss.android.lark:id/msg_swipe_view',bounds:{x:720,y:760,w:420,h:100},children:[pixelNode('合成本人消息',760,780,300,55)]},
    pixelNode('输入消息',300,2440,400,60),
  ]));
  assert.equal(chat.channel,'ui_tree');
  if(chat.fact?.kind!=='chat_session')assert.fail('chat fact expected');
  assert.deepEqual(chat.fact.messages,[{isOwner:false,text:'合成对方消息',sender:'合成成员'},{isOwner:true,text:'合成本人消息'}]);
  const list=defaultAppLayoutParserRegistry.parse(pixelInput('com.ss.android.lark','com.ss.android.lark.main.app.MainActivity',[
    {viewId:'com.ss.android.lark:id/rv_inbox',bounds:{x:0,y:600,w:1200,h:1753},children:[
      {bounds:{x:0,y:600,w:1200,h:180},children:[pixelNode('合成会话甲',180,620,300,55),pixelNode('合成消息预览甲',180,690,700,55),pixelNode('10:20',1000,620,120,55)]},
      {bounds:{x:0,y:800,w:1200,h:180},children:[pixelNode('合成会话乙',180,820,300,55),pixelNode('合成消息预览乙',180,890,700,55)]},
    ]},
  ]));
  if(list.fact?.kind!=='chat_session')assert.fail('chat list fact expected');
  assert.equal(list.fact.chatTitle,'消息列表');assert.deepEqual(list.fact.messages.map(message=>message.sender),['合成会话甲','合成会话乙']);
});

const lark='com.ss.android.lark';
const webContainer='fixture.WebContainerFullScreenOptActivity';
const webCard=(title:string,y:number)=>({children:[
  pixelNode('fixture-icon',80,y,120,120,{className:'android.widget.ImageButton',clickable:true}),
  pixelNode(title,310,y,540,60,{clickable:true}),pixelNode('右栏信息',950,y,140,56),
  pixelNode('合成说明',310,y+80,450),pixelNode('合成副标题',310,y+150,450,56,{clickable:true}),
  pixelNode('合成按钮',940,y+80,150,60,{clickable:true}),
]});
const webHeader=pixelNode('合成卡片页',450,100,300,72);
const webBody=(children:AppLayoutParseInput['rawUiTree'][])=>
  ({className:'android.webkit.WebView',bounds:{x:0,y:240,w:1200,h:2160},children:[{viewId:'root',children:children.filter(Boolean)}]});

test('Lark WebView extracts only sibling DOM cards with aligned detail and a native heading',()=>{
  const cards=[webCard('测试卡片一',540),webCard('测试卡片二',990)];
  const web=webBody([...cards,webCard('屏幕外卡片',2800),pixelNode('占位',0,2300,200)]);
  const page=pixelInput(lark,webContainer,[web,webHeader,pixelNode('浮动控件',100,2300,120,80,{viewId:'fab'})]);
  const parsed=defaultAppLayoutParserRegistry.parse(page);
  assert.equal(parsed.channel,'ui_tree');
  assert.deepEqual(parsed.fact,{kind:'content_feed',app:lark,title:'合成卡片页',pageKind:'web_cards',items:[
    {title:'测试卡片一',summary:'合成说明\n合成副标题'},{title:'测试卡片二',summary:'合成说明\n合成副标题'},
  ]});
  for(const invalid of [
    {...page,activityName:'fixture.OtherActivity'},{...page,packageName:'fixture.unrelated'},
    pixelInput(lark,webContainer,[web]),pixelInput(lark,webContainer,[webHeader,...cards]),
    pixelInput(lark,webContainer,[webHeader,webBody([cards[0]])]),
    pixelInput(lark,webContainer,[webHeader,webBody([pixelNode('入口导航',90,700,400),pixelNode('切换页面',760,700,400)])]),
    pixelInput(lark,webContainer,[webHeader,webBody([pixelNode('加载中',510,1200,180)])]),
  ])assert.equal(defaultAppLayoutParserRegistry.parse(invalid).matched,false);
});

const larkTitle=pixelNode('合成会话',480,160,240,64,{viewId:'group_name'});
const chatList=(children:AppLayoutParseInput['rawUiTree'][])=>({viewId:'chat_message_list_view',bounds:{x:0,y:140,w:1200,h:1760},children:children.filter(Boolean)});
const chatSlot=(y:number,text='',x=180)=>({viewId:'bubble_layout_content_slot',bounds:{x,y,w:420,h:180},children:[
  pixelNode(text,x+30,y+50,350,100,{viewId:'message',clickable:true}),
]});

test('Lark compact chat uses per-bubble OCR with missing activity and preserves real text, sender and time',()=>{
  const page=pixelInput(lark,'',[
    larkTitle,pixelNode('合成群组',520,223,160,42,{viewId:'group_num'}),
    {viewId:'id_tab_recyclerview',bounds:{x:0,y:280,w:1200,h:120}},
    chatList([
      {children:[chatSlot(220)]},
      {children:[pixelNode('合成成员甲',180,480,175),pixelNode('合成状态',370,480,400,48,{viewId:'tv_desc'}),chatSlot(550,'树中消息')]},
      {children:[
        {viewId:'bubble_layout_content_slot',bounds:{x:180,y:920,w:830,h:330},children:[
          {viewId:'reply_group',children:[pixelNode('引用的用户',200,940,200,50,{viewId:'reply_name'}),pixelNode('引用内容',420,940,500)]},
          pixelNode('',210,1030,750,180,{viewId:'message'}),
        ]},
        {className:'android.view.View',clickable:true,bounds:{x:1020,y:1190,w:60,h:60}},
      ]},
      {children:[chatSlot(1420),{className:'android.view.View',clickable:true,bounds:{x:620,y:1400,w:60,h:60}}]},
      {children:[chatSlot(1750)]},
    ]),
    {viewId:'input_shrink',bounds:{x:0,y:1760,w:1200,h:240},children:[pixelNode('合成输入建议',200,1810,640)]},
  ]);
  const tree=defaultAppLayoutParserRegistry.parse(page);
  assert.equal(tree.channel,'ui_tree');
  if(tree.fact?.kind!=='chat_session')assert.fail('chat expected');
  assert.deepEqual(tree.fact.messages,[{text:'树中消息',sender:'合成成员甲',isOwner:false}]);
  const full=defaultAppLayoutParserRegistry.parse({...page,ocrBoxes:[
    box('导航标签',0.2,0.11,0.24),box('不要覆盖已有消息',0.18,0.23,0.24),
    box('11:24',0.45,0.3,0.1,0.016),box('引用文字',0.21,0.36,0.5,0.018),
    box('第一句',0.18,0.4,0.28,0.019),box('浮动按钮',0.88,0.4,0.1,0.019),
    box('第二句',0.18,0.435,0.22,0.019),box('回复计数',0.16,0.49,0.23),
    box('对方新消息',0.18,0.57,0.25,0.02),box('输入区域',0.2,0.7,0.18,0.02),
  ]});
  assert.equal(full.channel,'hybrid');
  assert.deepEqual(full.fact,{kind:'chat_session',app:lark,chatTitle:'合成会话',isGroup:true,messages:[
    {text:'树中消息',sender:'合成成员甲',isOwner:false},{text:'第一句\n第二句',timestamp:'11:24',isOwner:true},{text:'对方新消息',isOwner:false},
  ]});
});

test('Lark post and bot cards skip clickable fragments, quoted previews and out-of-bounds OCR',()=>{
  const page=pixelInput(lark,'fixture.NexusBotActivity',[larkTitle,chatList([
    {viewId:'msg_swipe_view',children:[{viewId:'chat_msg_group',bounds:{x:120,y:370,w:880,h:540},children:[
      {viewId:'content',bounds:{x:150,y:410,w:800,h:460},children:[pixelNode('合成操作',200,500,300,52,{clickable:true})]},
    ]}]},
    {viewId:'msg_swipe_view',children:[{viewId:'chat_msg_group',bounds:{x:140,y:1050,w:860,h:290},children:[
      {viewId:'content',children:[pixelNode('',200,1100,680,140,{viewId:'message'}),{viewId:'preview_root_view',children:[pixelNode('合成链接标签',200,1290,220)]}]},
    ]}]},
    {children:[{viewId:'bubble_layout_content_slot',bounds:{x:650,y:1410,w:500,h:300},children:[
      {viewId:'chat_post',children:[{viewId:'post_content',bounds:{x:670,y:1440,w:440,h:200},children:[pixelNode('合成详情按钮',680,1580,220,48,{clickable:true})]}]},
    ]}]},
  ])]);
  assert.equal(defaultAppLayoutParserRegistry.parse(page).matched,false);
  const outside=[box('顶部栏',0.2,0.12,0.5),box('链接预览',0.2,0.49,0.5,0.015),box('底部操作',0.2,0.83,0.5)];
  assert.equal(defaultAppLayoutParserRegistry.parse({...page,ocrBoxes:outside}).matched,false);
  const full=defaultAppLayoutParserRegistry.parse({...page,ocrBoxes:[...outside,box('合成卡片正文',0.2,0.22,0.5),box('合成消息',0.2,0.43,0.3),box('合成富文本',0.6,0.57,0.27)]});
  assert.equal(full.channel,'hybrid');
  if(full.fact?.kind!=='chat_session')assert.fail('chat expected');
  assert.deepEqual(full.fact.messages,[{text:'合成卡片正文',isOwner:false},{text:'合成消息',isOwner:false},{text:'合成富文本',isOwner:true}]);
});

test('Lark scoped rows do not fall back to full-screen OCR for a missing title, quote, image or link preview',()=>{
  const ocrBoxes=[box('Generated header',0.32,0.06,0.36),box('Generated overlay',0.12,0.26,0.38)];
  const missingTitle=pixelInput(lark,'fixture.ChatWindowActivity',[chatList([{children:[chatSlot(600)]}])]);
  assert.equal(defaultAppLayoutParserRegistry.parse({...missingTitle,ocrBoxes}).matched,false);
  for(const viewId of ['preview_root_view','round_container','reply_group']){
    const slot={viewId:viewId==='reply_group'?'bubble_layout_content_slot':'chat_msg_group',bounds:{x:120,y:450,w:860,h:500},
      children:[{viewId,children:[pixelNode('Generated placeholder',160,530,640)]}]};
    const page=pixelInput(lark,'fixture.ChatWindowActivity',[larkTitle,chatList([{viewId:'msg_swipe_view',children:[slot]}])]);
    assert.equal(defaultAppLayoutParserRegistry.parse({...page,ocrBoxes}).matched,false);
  }
});

test('Lark inbox finds an unlabelled recycler, separates calendar dates and skips a clipped last row',()=>{
  const page=pixelInput(lark,'',[{viewId:'fixture:id/rv_inbox',children:[
    {bounds:{x:0,y:440,w:1200,h:190},children:[
      pixelNode('6',55,440,48,40,{viewId:'unread_badge'}),pixelNode('合成列表项',200,460,500),
      pixelNode('5月18日',945,461,180),pixelNode('短句',200,546,120),
    ]},
    {bounds:{x:0,y:2200,w:1200,h:80},children:[pixelNode('合成末项',200,2210,440),pixelNode('昨天',960,2210,120)]},
  ]}]);
  const result=defaultAppLayoutParserRegistry.parse(page);
  if(result.fact?.kind!=='chat_session')assert.fail('inbox expected');
  assert.deepEqual(result.fact.messages,[{sender:'合成列表项',text:'短句',timestamp:'5月18日',isOwner:false}]);
});

test('XHS canvas feed ignores cover text, joins two-line captions and keeps the columns independent',()=>{
  const shell=pixelInput('com.xingin.xhs','',[pixelNode('关注',240,180,90),pixelNode('首页',45,2460,96)]);
  const tabs=[box('关注 发现 同城',0.18,0.07,0.5),box('首页 消息',0.04,0.93,0.8)];
  assert.equal(defaultAppLayoutParserRegistry.parse({...shell,ocrBoxes:tabs}).matched,false);
  const result=defaultAppLayoutParserRegistry.parse({...shell,ocrBoxes:[...tabs,
    box('封面内部的一行小字',0.03,0.32,0.42,0.009),box('合成左列',0.04,0.37,0.4,0.02),
    box('第二行',0.04,0.395,0.22,0.02),box('合成甲',0.1,0.43,0.18,0.015),box('22',0.42,0.43,0.04,0.015),
    box('合成右列标题',0.54,0.39,0.35,0.02),box('合成乙',0.6,0.43,0.18,0.015),box('36',0.9,0.43,0.05,0.015),
    box('缺少署名的插图',0.54,0.52,0.45,0.02),
  ]});
  assert.equal(result.channel,'ocr');
  if(result.fact?.kind!=='content_feed')assert.fail('feed expected');
  assert.deepEqual(result.fact.items,[{title:'合成左列第二行',author:'合成甲',interaction:'22'},{title:'合成右列标题',author:'合成乙',interaction:'36'}]);
});

test('XHS combined title, tags and body survive while a scrolled comment thread cannot masquerade as an article',()=>{
  const note=(text:string)=>pixelInput('com.xingin.xhs','fixture.NoteDetailActivity',[
    pixelNode('合成署名',230,200,250,48,{viewId:'nickNameTV'}),pixelNode(text,44,1650,1100,530),
  ]);
  const body='#示例标签\n这是一段用于验证合成笔记解析的正文。';
  const result=defaultAppLayoutParserRegistry.parse(note('合成独立标题\n'+body));
  assert.deepEqual(result.fact,{kind:'content_view',app:'com.xingin.xhs',title:'合成独立标题',bodyPreview:body,author:'合成署名',tags:['示例标签'],pageKind:'note'});
  assert.equal(defaultAppLayoutParserRegistry.parse(note('合成首段内容\n这是无标题文本的第二段，不能推断为独立标题。')).matched,false);
  const comments=pixelInput('com.xingin.xhs','fixture.NoteDetailActivity',[pixelNode('共 3 条评论',40,650,250,60,{clickable:true}),pixelNode('合成回复',190,1030,910)]);
  assert.equal(defaultAppLayoutParserRegistry.parse({...comments,ocrBoxes:[box('合成评论区域',0.05,0.22,0.7),box('一段合成的评论内容足以触发通用规则。',0.09,0.45,0.77)]}).matched,false);
});

test('Idlefish fills only the missing native price from OCR and declines a pinned inquiry header without a listing title',()=>{
  const page=pixelInput('com.taobao.idlefish','fixture.DetailActivity',[
    {viewId:'detail_price_layout',bounds:{x:60,y:460,w:1080,h:180}},
    {viewId:'desc_root_layout',children:[pixelNode('合成折叠桌\n几乎全新',40,780,1100,310)]},
    pixelNode('合成卖家',100,315,220,48,{viewId:'user_info_nick'}),
  ]);
  const outside=[box('¥99',0.15,0.09,0.3),box('合成搜索提示',0.04,0.34,0.7)];
  assert.equal(defaultAppLayoutParserRegistry.parse({...page,ocrBoxes:outside}).matched,false);
  const hybrid=defaultAppLayoutParserRegistry.parse({...page,ocrBoxes:[...outside,box('¥45.50',0.1,0.19,0.25)]});
  assert.equal(hybrid.channel,'hybrid');
  assert.deepEqual(hybrid.fact,{kind:'product_listing',app:page.packageName,title:'合成折叠桌',price:45.5,currency:'CNY',seller:'合成卖家',condition:'几乎全新',description:'合成折叠桌\n几乎全新'});
  const inquiry=pixelInput(page.packageName,'',['¥\u200b1\u200b2','运\u200b费 1 元','立即购买'].map((contentDesc,index)=>({contentDesc,bounds:{x:200,y:260+index*65,w:380,h:50}})));
  const rejected=defaultAppLayoutParserRegistry.parse({...inquiry,ocrBoxes:[box('¥12',0.2,0.1,0.3),box('含运费 1 元',0.2,0.16,0.3),box('合成咨询文字',0.2,0.23,0.5)]});
  assert.equal(rejected.matched,false);
  assert.ok(rejected.diagnostics?.includes('inquiry_title_missing'));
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

test('Clean v2 projects media, feed and product facts without legacy tables',()=>{
  const facts:NormalizedFact['structuredFact'][]=[
    {kind:'media_view',app:'fixture.video',title:'Generated video',author:'Generated Creator',stats:{views:'12',coins:'2'},pageKind:'video'},
    {kind:'content_feed',app:'fixture.social',title:'Generated feed',items:[{title:'Generated card',interaction:'12'}],pageKind:'recommendations'},
    {kind:'product_listing',app:'fixture.market',title:'Generated listing',price:42.5,currency:'CNY',seller:'Generated Seller'},
  ];
  for(const fact of facts){
    const item={id:'item-generated',modality:'event',sourceKind:'screen',payload:{kind:'screen',appId:fact!.app},contentText:'Generated structured content',title:'',uri:null,outputs:[{id:'output-generated',itemId:'item-generated',kind:'structured_fact',revision:'1',contentText:'Generated structured content',current:true,createdAt:'2026-12-19T04:00:00Z',updatedAt:'2026-12-19T04:00:00Z',metadata:{fact,fields:structuredMobileFactFields(fact!),structuredKind:fact!.kind,pageKind:'pageKind' in fact!?fact!.pageKind:undefined,confidence:0.96}}]} as unknown as ContextItemView;
    const normalized=contextItemToNormalizedFact(item);
    assert.deepEqual(normalized.structuredFact,fact);assert.equal(normalized.structuredKind,fact!.kind);
    assert.equal(normalized.fields?.title?.[0],fact!.title);
    if(fact!.kind==='media_view'){assert.equal(normalized.pageKind,'video');assert.equal(normalized.fields?.views?.[0],'12');}
    if(fact!.kind==='content_feed'){assert.equal(normalized.pageKind,'recommendations');assert.equal(normalized.fields?.itemTitle?.[0],'Generated card');}
    if(fact!.kind==='product_listing')assert.equal(normalized.fields?.price?.[0],'42.5');
  }
});

const factForAnalyzer=(structuredFact:NormalizedFact['structuredFact']):NormalizedFact=>({
  id:'fact-payment',deviceId:'device',deviceName:'Phone',platform:'android',source:'screen',capturedAt:'2026-12-19T04:30:45.000Z',occurredAt:'2026-12-19T04:30:45.000Z',eventEnd:'2026-12-19T04:30:45.000Z',eventTimeBasis:'observed',eventTimeSource:'capture',durationMs:0,appId:'com.tencent.mm',appName:'WeChat',windowTitle:'',text:'Generated payment evidence',structuredKind:structuredFact?.kind,structuredConfidence:structuredFact?0.98:undefined,structuredFact,fields:structuredFact?structuredMobileFactFields(structuredFact):undefined,
});

test('spending ledger uses zero-LLM deterministic entries and only falls back for unstructured facts',async()=>{
  let calls=0;
  const runner=createQueryAgentSpendingRunner(async()=>{calls++;throw new Error('LLM must not be called');});
  const drafts=await runner({date:'2026-12-19',timeZone:'Asia/Shanghai',locale:'zh-CN',facts:[factForAnalyzer({kind:'payment_receipt',app:'com.tencent.mm',amount:48.5,currency:'CNY',merchant:'Generated Restaurant',occurredAt:'2026-12-19T04:30:45.000Z'}),factForAnalyzer({kind:'product_listing',app:'com.taobao.idlefish',title:'Generated listing',price:88,currency:'CNY',seller:'Generated Seller'})],signal:new AbortController().signal});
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
  await publishMobileLayoutOutputs(node.store.db,id,input('com.tencent.mm',[]),{matched:true,parserId:'generated-fixture',parserVersion:'1',confidence:0.98,fact});
  const dayFacts=(await new FactStreamReader(node.store).queryDay({date:'2026-12-19',timeZone:'Asia/Shanghai'})).dated;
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

test('model-free receipts survive unrelated text and leave the day open for later model analysis',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-mixed-')),store=await openTestStore(directory),app=Fastify();
  const date='2026-12-19',noteId=randomUUID(),receiptId=randomUUID();
  let configured=false,calls=0;
  const plugin=createSpendingLedgerPlugin({
    store,facts:new FactStreamReader(store),owner:()=>{},isModelConfigured:()=>configured,
    queryAgent:async request=>{
      calls++;
      assert.deepEqual(request.evidenceIds,[noteId]);
      return {answer:JSON.stringify({transactions:[{evidenceId:noteId,merchant:'Generated cafe',amount:8}]}),citations:[],trace:[],runId:randomUUID()};
    },
  });
  t.after(async()=>{await app.close();await plugin.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  const scope=new FeatureScope();
  t.after(()=>scope.close());
  plugin.route.mount(app,scope);
  await plugin.build.enable();
  const analyze=(force=false)=>app.inject({method:'POST',url:'/api/plugins/spending-ledger/analyze',payload:{date,timeZone:'UTC',force}});
  const capture={deviceId:'generated-phone',deviceName:'Phone',platform:'android' as const,capturedAt:date+'T04:30:45.000Z',durationMs:0,privacy:{excluded:false,redacted:false,mode:'local' as const}};
  await store.ingest({...capture,id:noteId,source:'note',ocrText:'Generated cafe expense 8 CNY'});
  assert.equal((await analyze()).statusCode,409,'unstructured text alone still needs a model');
  await store.ingest({...capture,id:receiptId,source:'screen',appId:'com.tencent.mm',appName:'WeChat',ocrText:'Generated receipt'});
  const fact={kind:'payment_receipt' as const,app:'com.tencent.mm',amount:42,currency:'CNY',merchant:'Generated restaurant',occurredAt:capture.capturedAt};
  await publishMobileLayoutOutputs(store.db,receiptId,input(fact.app,[]),{matched:true,parserId:'generated',parserVersion:'1',confidence:0.98,fact});
  const local=await analyze();
  assert.equal(local.statusCode,200,local.body);
  assert.equal(local.json().entriesAdded,1);
  assert.equal(calls,0);
  assert.equal(await plugin.store.isDateAnalyzed(date),false);
  configured=true;
  assert.equal((await analyze()).json().entriesAdded,2);
  assert.equal(calls,1);
  assert.equal(await plugin.store.isDateAnalyzed(date),true);
  configured=false;
  assert.equal((await analyze(true)).json().entriesAdded,1);
  assert.equal(calls,1);
  const summary=await plugin.store.getSummary(date,date,'UTC');
  assert.deepEqual(summary.entries.map(entry=>entry.amount).sort((a,b)=>a-b),[8,42]);
});

test('plugin day facts batch current projections and hydrate before deduplicating in event order',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-day-')),store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const facts=new FactStreamReader(store),context=createMoteContextPort({db:store.db,facts});
  const receipt=async(second:number,amount:number)=>{
    const id=randomUUID(),capturedAt=new Date(Date.parse('2026-12-19T04:30:00Z')+second*1000).toISOString();
    const image=await sharp({create:{width:16,height:16,channels:3,background:{r:second,g:20,b:30}}}).png().toBuffer();
    await store.ingest({id,deviceId:'generated-phone',deviceName:'Generated Phone',platform:'android',source:'screen',capturedAt,durationMs:0,appId:'com.tencent.mm',appName:'WeChat',ocrText:'',ocr:{status:'disabled'},imageMime:'image/png',imageBase64:image.toString('base64'),privacy:{excluded:false,redacted:false,mode:'local'}});
    const fact={kind:'payment_receipt' as const,app:'com.tencent.mm',amount,currency:'CNY',merchant:'Generated Merchant'};
    await publishMobileLayoutOutputs(store.db,id,input(fact.app,[],{appVersionName:'8.0.50'}),{matched:true,parserId:'generated',parserVersion:'1',confidence:0.98,fact});
    return id;
  };
  const second=await receipt(20,25),duplicate=await receipt(30,25),first=await receipt(10,12);
  const query={date:'2026-12-19',timeZone:'UTC'};
  const expected=await facts.queryDay(query);
  await store.db.exec(`INSERT INTO item_outputs(id,item_id,kind)
    SELECT 'generated-output-'||i,'generated-other-'||i,'structured_fact' FROM generate_series(1,4000) i;
    ANALYZE item_outputs`);
  const queries=t.mock.method(store.db,'all');
  const day=await context.queryDayFacts(query);
  assert.deepEqual(day,expected);
  assert.equal(day.totalMatched,3);
  assert.deepEqual(day.dated.map(f=>[f.id,f.fields?.amount?.[0],f.appVersion,f.structuredConfidence]),[[first,'12','8.0.50',0.98],[second,'25','8.0.50',0.98]]);
  assert.match(day.dated[0]!.text,/Generated Merchant CNY 12/);
  const reads=queries.mock.calls.filter(call=>String(call.arguments[0]).includes('FROM item_outputs o')&&call.arguments[1]?.[1]==='structured_fact');
  assert.equal(reads.length,1,'one structured output query serves all three captures');
  const [sql,params]=reads[0]!.arguments;
  const plan=await store.db.all('EXPLAIN (ANALYZE, FORMAT JSON) '+sql,params);
  assert.match(JSON.stringify(plan),/"Index Name":"item_outputs_item"/);
  await store.db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='structured_fact'", [second]);
  const all=await context.queryDayFacts({...query,dedupeWindowMs:0});
  assert.deepEqual(all.dated.map(f=>f.id),[first,second,duplicate]);
  assert.equal(all.dated[1]!.structuredFact,undefined,'superseded receipt metadata cannot create a draft');
});

async function imagePipelineFixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-layout-image-')),store=await openTestStore(directory),materials=new MaterialStore(store);
  let clock=Date.now();
  const memoryWork=new MaterialMemoryWork(store,materials,()=>clock,()=>true),sources=new SourceStore(store,undefined,memoryWork.inputs),files=new FileStore(store,sources),engine=new ExecutionEngine(store);
  const processing=new FileProcessing(testScope(t),files,undefined,undefined,{executor:engine});
  await processing.runtime.ready;
  const transcript=paymentTranscript();
  processing.runtime.registry.get('image.http').process=async()=>transcript;
  const disposeIntake=installCaptureMemoryIntake(store,memoryWork),images=new ImageProcessing(store,processing,engine,{materials,probeOcr:async()=>true}),organizer=new MaterialOrganizerRuntime(store,materials,[],engine,memoryWork);
  t.after(async()=>{disposeIntake();await engine.close();await images.close();await organizer.close();await processing.close();await files.close();await store.close();rmSync(directory,{recursive:true,force:true});});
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
  const outputs=await f.store.db.all("SELECT kind,content_text FROM item_outputs WHERE item_id=$1 AND kind IN ('ocr_layout','structured_fact') AND current=true", [id]) as Array<{kind:string;content_text:string}>;
  assert.deepEqual(outputs.map(output=>output.kind).sort(),['ocr_layout','structured_fact']);
  const evidence=(await f.store.evidence([id]))[0]!;
  assert.ok(evidence.ocrText.includes('¥48.50'));
  assert.ok(evidence.ocrText.includes('示例餐饮有限公司 CNY 48.5'));
  assert.ok((await f.store.search({query:'示例餐饮'})).some(item=>item.id===id));
  const fact=(await new FactStreamReader(f.store).query({appIds:['com.eg.android.AlipayGphone']}))[0]!;
  assert.equal(fact.structuredKind,'payment_receipt');
  assert.equal(fact.fields?.amount?.[0],'48.5');
  for(let i=0;i<30;i++)if(await f.organizer.tick(100)===0)break;
  const texts=await Promise.all((await f.materials.list({})).items.map(async material=>(await f.materials.read(material.ref)).text));
  assert.ok(texts.some(text=>text.includes('示例餐饮有限公司')),'OCR text must reach the Material/Memory extraction input');
});

test('raw UI tree ingress publishes structured output without bypassing unified FactStream',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-tree-')),store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const id=randomUUID();
  await store.ingest({id,deviceId:'generated-android',deviceName:'Generated Phone',platform:'android',source:'screen',capturedAt:'2026-12-19T04:00:00Z',durationMs:0,appId:'com.zhihu.android',appName:'Zhihu',ocrText:'Generated raw tree text',privacy:{excluded:false,redacted:false,mode:'local'},metadata:{version:1,observedAt:'2026-12-19T04:00:00Z',collector:{method:'accessibility'},screenWidth:1080,screenHeight:2400,appVersionName:'10.0',appVersionCode:1000,activityName:'fixture.ArticleActivity',rawUiTree:{children:[{viewId:'title',text:'Generated raw tree article'},{viewId:'author',text:'Generated Author'},{viewId:'content',text:'Generated raw UI article body with enough detail for deterministic extraction.'},{viewId:'url',text:'https://example.com/raw-tree'}]}}});
  await store.flushLayoutOutputsAsync();
  const fact=(await new FactStreamReader(store).query({appIds:['com.zhihu.android']}))[0]!;
  assert.equal(fact.structuredKind,'content_view');
  assert.equal(fact.pageKind,'qa');
  assert.equal(fact.url,'https://example.com/raw-tree');
  assert.equal(fact.appVersion,'10.0');
  assert.equal(fact.fields?.title?.[0],'Generated raw tree article');
});

test('restarted layout queue publishes identical Clean v2 outputs from legacy inline and cold trees',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-layout-legacy-'));
  let store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const examples=[
    {kind:'chat_session',page:pixelInput(lark,'fixture.ChatWindowActivity',[larkTitle,chatList([
      {children:[chatSlot(520,'Generated message')]},
    ])])},
    {kind:'chat_session',page:pixelInput(lark,'fixture.main.app.MainActivity',[
      {viewId:'rv_inbox',bounds:{x:0,y:600,w:1200,h:1753},children:[
        {bounds:{x:0,y:600,w:1200,h:180},children:[pixelNode('合成会话甲',180,620,300),pixelNode('合成消息预览甲',180,690,700)]},
        {bounds:{x:0,y:800,w:1200,h:180},children:[pixelNode('合成会话乙',180,820,300),pixelNode('合成消息预览乙',180,890,700)]},
      ]},
    ])},
    {kind:'content_feed',page:pixelInput(lark,webContainer,[webHeader,webBody([webCard('测试卡片一',540),webCard('测试卡片二',990)])])},
    {kind:'content_view',page:pixelInput('com.android.chrome','fixture.ArticleActivity',[
      {viewId:'title',text:'Generated article headline'},{viewId:'content',text:'A generated article body with a complete paragraph.'},
      {viewId:'url',text:'https://example.com/generated'},
    ])},
    {kind:undefined,page:pixelInput('com.xiaomi.market','fixture.MarketTabActivity',[{viewId:'auto_update_via_wifi_checkbox'}])},
  ];
  const capturedAt='2026-12-19T04:00:00.000Z';
  const inline=examples.map(({page:{packageName,screenWidth,screenHeight,activityName,appVersionName,rawUiTree}})=>captureSchema.parse({
    id:randomUUID(),deviceId:'generated-android',deviceName:'Generated Phone',platform:'android',source:'screen',
    capturedAt,durationMs:0,appId:packageName,appName:'Generated',ocrText:'Generated screen',
    metadata:{version:1,observedAt:capturedAt,screenWidth,screenHeight,activityName,appVersionName,rawUiTree},
  }));
  store.deferLayoutOutputs();
  await store.ingestBatch(inline);
  // Preserve inline originals and pending jobs across PostgreSQL reopen.
  for(const input of inline)await store.db.run('UPDATE items SET payload_json=$1 WHERE id=$2', [JSON.stringify(input),input.id]);
  await store.db.run('DELETE FROM item_cold_payloads WHERE item_id=ANY($1)',[inline.map(item=>item.id)]);
  await store.close();
  store=await openTestStore(directory);
  const resume=store.deferLayoutOutputs();
  const split=inline.map(input=>({...input,id:randomUUID()}));
  await store.ingestBatch(split);
  const parse=t.mock.method(defaultAppLayoutParserRegistry,'parse');
  resume();await store.flushLayoutOutputsAsync();
  assert.equal(parse.mock.callCount(),2*examples.length);
  const outputs=async (id:string)=>await store.db.all(`SELECT kind,revision,content_text,metadata_json FROM item_outputs
    WHERE item_id=$1 AND kind IN ('ocr_layout','structured_fact') AND current=true ORDER BY kind`, [id]);
  for(const [index,{kind,page}] of examples.entries()){
    const a=inline[index]!,b=split[index]!;
    assert.equal(await store.db.get('SELECT 1 FROM item_cold_payloads WHERE item_id=$1', [a.id]),undefined);
    assert.ok(await store.db.get('SELECT 1 FROM item_cold_payloads WHERE item_id=$1', [b.id]));
    const expected=await outputs(a.id);
    assert.deepEqual(await outputs(b.id),expected,page.activityName);
    if(kind)assert.equal(expected[0]!.metadata_json.fact.kind,kind);
    else assert.deepEqual(expected,[]);
    const decisions=(await Promise.all([a.id,b.id].map(id=>store.layoutCapture(id)))).map(record=>{
      assert.ok(record);
      const {rawUiTree,screenWidth,screenHeight,activityName}=record.metadata!;
      assert.deepEqual(rawUiTree,page.rawUiTree);
      return evaluateScreenshotOcrPolicy({platform:record.platform,appId:record.appId,activityName,screenWidth,screenHeight,rawUiTree});
    });
    assert.deepEqual(decisions[0],decisions[1]);
    if(!kind)assert.equal(decisions[0]!.reason,'system_surface');
  }
});

test('Owner calibration routes persist isolated samples without touching items or memories',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-mobile-calibration-'));
  const config:ConfigurationPlatformOptions={path:join(directory,'mote.yaml'),privateCredential:{token:'generated-mobile-calibration-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const node=await buildApp(config,{backgroundWorker:false});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  const headers={authorization:'Bearer generated-mobile-calibration-owner'},counts=async ()=>({items:Number((await node.store.db.get('SELECT count(*) n FROM items'))!.n),memories:Number((await node.store.db.get('SELECT count(*) n FROM memories'))!.n)}),before=await counts();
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
  assert.deepEqual(await counts(),before);
});
