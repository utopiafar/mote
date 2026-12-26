import {openTestStore} from './helpers/pg-test-harness.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {AppLayoutParseInput,CaptureInput,StructuredMobileFact} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {queryActivitySummaryReadModel,queryCommitmentReadModel,querySpendingAndComparisonReadModel} from '../src/fact-read-models.js';
import {publishMobileLayoutOutputs} from '../src/mobile-layout-parsers/outputs.js';

const layoutInput=(packageName:string):AppLayoutParseInput=>({packageName,screenWidth:1080,screenHeight:2400});

async function insert(store:EvidenceStore,capturedAt:string,payload:Partial<CaptureInput>){
  const id=randomUUID();
  await store.ingest({
    id,deviceId:'generated-phone',deviceName:'Generated phone',platform:'android',capturedAt,durationMs:0,appId:'',appName:'',windowTitle:'',ocrText:'',
    privacy:{excluded:false,redacted:false,mode:'local',collection:'content'},
    ...(payload.source==='activity'?{ocrText:undefined,durationMs:Math.min(300_000,payload.durationMs??0),privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'}}:{}),
    ...payload,
  } as CaptureInput);
  return id;
}

async function structured(store:EvidenceStore,capturedAt:string,payload:Partial<CaptureInput>,fact:StructuredMobileFact,confidence=0.95){
  const id=await insert(store,capturedAt,{ocrText:'合成结构化页面文本',...payload});
  await publishMobileLayoutOutputs(store.db,id,layoutInput(fact.app),{matched:true,parserId:'generated-fixture',parserVersion:'1',confidence,fact});
  return id;
}

async function fixture(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-fact-read-models-'));
  const store=await openTestStore(dir);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const range={after:'2026-12-19T00:00:00.000Z',before:'2026-12-21T00:00:00.000Z',timeZone:'UTC'};
  const screen=(appId:string,appName:string)=>({source:'screen' as const,appId,appName});

  // Confirmed spending: a structured receipt, a structured order, a text-only payment screen,
  // and the same receipt arriving again as a notification three seconds later.
  const receipt:StructuredMobileFact={kind:'payment_receipt',app:'com.tencent.mm',amount:1299.5,currency:'CNY',merchant:'示例科技（北京）有限公司',paymentMethod:'零钱',status:'支付成功',occurredAt:'2026-12-19T04:30:45.000Z'};
  const receiptId=await structured(store,'2026-12-19T04:31:00.000Z',screen('com.tencent.mm','WeChat'),receipt);
  const receiptDuplicateId=await structured(store,'2026-12-19T04:31:03.000Z',{...screen('com.tencent.mm','WeChat'),ocrText:'微信支付 收款到账通知 示例科技（北京）有限公司 ¥1,299.50'},receipt,0.9);
  const refundId=await structured(store,'2026-12-19T05:00:00.000Z',screen('com.example.shop','Shop'),{kind:'payment_receipt',app:'com.example.shop',amount:20,currency:'CNY',merchant:'已退款商户',status:'退款成功',occurredAt:'2026-12-19T05:00:00.000Z'});
  const lowConfidenceId=await structured(store,'2026-12-19T05:10:00.000Z',screen('com.example.shop','Shop'),{kind:'payment_receipt',app:'com.example.shop',amount:99,currency:'CNY',merchant:'低置信商户',occurredAt:'2026-12-19T05:10:00.000Z'},0.5);
  const orderId=await structured(store,'2026-12-19T06:00:00.000Z',screen('com.example.shop','Shop'),{kind:'order_record',app:'com.example.shop',merchant:'示例商城',items:['合成商品甲','合成商品乙'],amount:266.6,currency:'CNY',status:'已完成',occurredAt:'2026-12-19T06:00:00.000Z'});
  const textPaymentId=await insert(store,'2026-12-19T07:00:00.000Z',{...screen('com.example.pay','Pay'),ocrText:'支付成功\n¥48.50\n商户：合成早餐店\n完成'});
  const browseOnlyId=await insert(store,'2026-12-19T07:30:00.000Z',{...screen('com.example.shop','Shop'),ocrText:'合成商品浏览页\n¥888\n加入购物车'});

  // Product browsing and comparison across two apps.
  const listingId=await structured(store,'2026-12-19T08:00:00.000Z',screen('com.taobao.idlefish','闲鱼'),{kind:'product_listing',app:'com.taobao.idlefish',title:'合成机械键盘 87键 全新',price:320,currency:'CNY',seller:'合成卖家'});
  const inquiryId=await structured(store,'2026-12-19T08:05:00.000Z',{...screen('com.taobao.idlefish','闲鱼'),ocrText:'我想要\n聊一聊'}, {kind:'product_listing',app:'com.taobao.idlefish',title:'合成机械键盘 87键 全新',price:299,currency:'CNY'});
  const otherAppListingId=await structured(store,'2026-12-19T08:10:00.000Z',screen('com.example.mall','Mall'),{kind:'product_listing',app:'com.example.mall',title:'合成机械键盘 87键 全新!',price:350,currency:'CNY'});
  const monitorListingId=await structured(store,'2026-12-19T08:20:00.000Z',screen('com.example.mall','Mall'),{kind:'product_listing',app:'com.example.mall',title:'合成显示器 27寸 2K',price:1200,currency:'CNY'});

  // Commitments inside chats, notes and notifications, plus conversational noise.
  const chatId=await structured(store,'2026-12-19T09:00:00.000Z',screen('com.tencent.mm','WeChat'),{kind:'chat_session',app:'com.tencent.mm',chatTitle:'合成项目群',isGroup:true,messages:[
    {isOwner:false,sender:'小林',text:'明天天气怎么样？'},
    {isOwner:true,text:'好的，明天发给你'},
    {isOwner:false,sender:'小林',text:'明天几点提交？'},
    {isOwner:false,sender:'小林',text:'已经提交了'},
  ]});
  const noteId=await insert(store,'2026-12-19T10:00:00.000Z',{source:'note',windowTitle:'合成待办',ocrText:'周三提交季度报告'});
  const notificationId=await insert(store,'2026-12-19T11:00:00.000Z',{source:'notification',appId:'com.example.messages',appName:'Messages',ocrText:'',metadata:{version:1,observedAt:'2026-12-19T11:00:00.000Z',observation:{sessionId:randomUUID(),elapsedRealtimeMs:1000},collector:{method:'notification_listener'},notification:{action:'posted',notificationKey:'ab'.repeat(32),postedAt:'2026-12-19T11:00:00.000Z',ongoing:false,groupSummary:false,title:'合成提醒',text:'别忘了周五付款'}} as never});
  const englishId=await insert(store,'2026-12-19T11:30:00.000Z',{source:'note',windowTitle:'Work note',ocrText:'Please submit the design draft by Friday. The weather is nice today.'});
  const noiseId=await insert(store,'2026-12-19T12:00:00.000Z',{...screen('com.tencent.mm','WeChat'),ocrText:'今天吃了什么\n这个好看\n明天见'});
  const outsideId=await insert(store,'2026-12-22T09:00:00.000Z',{source:'note',windowTitle:'合成待办',ocrText:'明天寄出样品'});

  // Deterministic activity and media durations across two local days.
  for(const [capturedAt,appId,appName,durationMs] of [
    ['2026-12-19T13:00:00.000Z','com.example.editor','Editor',300_000],['2026-12-19T13:06:00.000Z','com.example.editor','Editor',300_000],['2026-12-19T15:00:00.000Z','com.example.editor','Editor',300_000],['2026-12-19T15:05:00.000Z','com.example.editor','Editor',300_000],
    ['2026-12-19T14:00:00.000Z','com.example.browser','Browser',300_000],['2026-12-19T14:05:00.000Z','com.example.browser','Browser',300_000],['2026-12-19T14:10:00.000Z','com.example.browser','Browser',300_000],
    ['2026-12-20T02:00:00.000Z','com.example.browser','Browser',300_000],['2026-12-20T02:05:00.000Z','com.example.browser','Browser',300_000],
  ] as const)await insert(store,capturedAt,{source:'activity',appId,appName,durationMs});
  await insert(store,'2026-12-19T16:00:00.000Z',{source:'media',appId:'com.example.music',appName:'Music',durationMs:60_000,metadata:{version:1,observedAt:'2026-12-19T16:00:00.000Z',media:{status:'available',sessions:[{sessionId:'generated-session',appId:'com.example.music',appName:'Music',playbackState:'playing',appVisibility:'background',playbackType:'local',title:'合成曲目'}]},collector:{method:'media_session'}}} as never);

  return {store,range,ids:{receiptId,receiptDuplicateId,refundId,lowConfidenceId,orderId,textPaymentId,browseOnlyId,listingId,inquiryId,otherAppListingId,monitorListingId,chatId,noteId,notificationId,englishId,noiseId,outsideId}};
}

test('spending and comparison read model materializes confirmed payments and cross-app price clusters with evidence anchors',async t=>{
  const {store,range,ids}=await fixture(t);
  const model=await querySpendingAndComparisonReadModel(store,range);
  assert.equal(model.after,range.after);
  assert.equal(model.before,range.before);
  assert.equal(model.truncated,false);
  assert.deepEqual(model.transactions.map(transaction=>({basis:transaction.basis,amount:transaction.amount,currency:transaction.currency,merchant:transaction.merchant,item:transaction.itemSummary,evidenceIds:transaction.evidenceIds})),[
    {basis:'structured_receipt',amount:1299.5,currency:'CNY',merchant:'示例科技（北京）有限公司',item:'',evidenceIds:[ids.receiptId,ids.receiptDuplicateId]},
    {basis:'structured_order',amount:266.6,currency:'CNY',merchant:'示例商城',item:'合成商品甲、合成商品乙',evidenceIds:[ids.orderId]},
    {basis:'text_pattern',amount:48.5,currency:'CNY',merchant:'合成早餐店',item:'',evidenceIds:[ids.textPaymentId]},
  ]);
  // The notification duplicate of the receipt collapsed into one confirmed transaction with both anchors.
  assert.equal(model.transactions.length,3);
  assert.deepEqual(model.transactions[0]!.evidenceIds,[ids.receiptId,ids.receiptDuplicateId]);
  assert.equal(model.transactions.some(record=>record.evidenceIds.includes(ids.refundId)||record.evidenceIds.includes(ids.lowConfidenceId)),false,'refunds and low-confidence receipts are not confirmed spending');
  assert.ok(model.transactions.every(record=>record.excerpt.length>0&&record.app));
  assert.deepEqual(model.summary,{transactionCount:3,confirmedAmountByCurrency:{CNY:1614.6},comparisonGroupCount:2,comparisonListings:4});
  assert.equal(model.comparison.length,2);
  const keyboard=model.comparison[0]!;
  assert.equal(keyboard.title,'合成机械键盘 87键 全新');
  assert.equal(keyboard.priceMin,299);
  assert.equal(keyboard.priceMax,350);
  assert.equal(keyboard.listings,3);
  assert.equal(keyboard.inquiryStage,true);
  assert.deepEqual([...keyboard.apps].sort(),['Mall','闲鱼']);
  assert.deepEqual([...keyboard.evidenceIds].sort(),[ids.inquiryId,ids.listingId,ids.otherAppListingId].sort());
  assert.deepEqual(model.comparison[1]!.evidenceIds,[ids.monitorListingId]);
  assert.equal(model.comparison[1]!.inquiryStage,false);
  assert.ok(model.evidenceIds.includes(ids.listingId));
  assert.equal(model.evidenceIds.includes(ids.browseOnlyId),false,'price-only screens without a product fact or ecommerce page are not listings');
  // Bounds are explicit: a 10-fact scan still sees the three payments and the keyboard cluster,
  // reports truncation, and the top-1 bound limits output rows.
  const bounded=await querySpendingAndComparisonReadModel(store,{...range,limit:10,topN:1});
  assert.equal(bounded.truncated,true);
  assert.equal(bounded.scannedFacts,10);
  assert.equal(bounded.transactions.length,3);
  assert.equal(bounded.comparison.length,1);
  assert.equal(bounded.comparison[0]!.title,'合成机械键盘 87键 全新');
  assert.equal(bounded.summary.comparisonGroupCount,1,'summary only counts what the bounded scan saw');
  assert.equal((await querySpendingAndComparisonReadModel(store,{...range,limit:3})).scannedFacts,3);
  await assert.rejects(async ()=>await querySpendingAndComparisonReadModel(store,{...range,before:range.after}),/before must be after after/);
  await assert.rejects(async ()=>await querySpendingAndComparisonReadModel(store,{...range,limit:2001}));
  const json=JSON.parse(JSON.stringify(model));
  assert.equal(json.transactions[0].evidenceIds[0],ids.receiptId);
});

test('commitment read model keeps high-signal promises and filters conversational noise',async t=>{
  const {store,range,ids}=await fixture(t);
  const model=await queryCommitmentReadModel(store,range);
  const excerpts=model.commitments.map(commitment=>commitment.excerpt);
  assert.deepEqual(excerpts,['别忘了周五付款','好的，明天发给你','周三提交季度报告','Please submit the design draft by Friday. The weather is nice today.']);
  const owner=model.commitments[1]!;
  assert.equal(owner.owner,true);
  assert.equal(owner.app,'WeChat');
  assert.deepEqual(owner.evidenceIds,[ids.chatId]);
  assert.deepEqual(owner.cues,{time:'明天',action:'发给你'});
  const reminder=model.commitments[0]!;
  assert.equal(reminder.source,'notification');
  assert.deepEqual(reminder.cues,{time:'周五',action:'付款',signal:'别忘了'});
  assert.equal(excerpts.some(text=>/天气|几点提交|已经提交|好看|明天见/.test(text)),false,'noise, questions and completed actions are filtered');
  assert.equal(model.evidenceIds.includes(ids.noiseId),false);
  assert.equal(model.evidenceIds.includes(ids.outsideId),false,'facts outside the window are never scanned');
  assert.equal(model.summary.commitmentCount,4);
  assert.equal(model.summary.ownerCommitments,1);
  assert.deepEqual(model.summary.byApp,{Messages:1,'WeChat':1,note:2});
  assert.ok(model.commitments.every(commitment=>commitment.score>=4));
  const bounded=await queryCommitmentReadModel(store,{...range,topN:2});
  assert.equal(bounded.commitments.length,2);
  assert.equal(bounded.summary.commitmentCount,4,'summary counts the full scan while the list stays bounded');
});

test('activity summary read model reports exact durations, session segments and capture composition per day',async t=>{
  const {store,range}=await fixture(t);
  const model=await queryActivitySummaryReadModel(store,range);
  assert.deepEqual(model.days,['2026-12-19','2026-12-20']);
  assert.equal(model.totalActiveDurationMs,300_000+300_000+600_000+900_000+600_000);
  assert.equal(model.totalMediaPlaybackMs,60_000);
  assert.equal(model.totalCaptures,model.scannedFacts);
  assert.deepEqual(model.apps.map(app=>({appId:app.appId,durationMs:app.durationMs,segments:app.sessionSegments,samples:app.samples})),[
    {appId:'com.example.browser',durationMs:1_500_000,segments:2,samples:5},
    {appId:'com.example.editor',durationMs:1_200_000,segments:2,samples:4},
  ]);
  assert.ok(Math.abs(model.apps[0]!.share+model.apps[1]!.share-1)<1e-9);
  assert.deepEqual(model.daily.map(day=>({date:day.date,active:day.activeDurationMs,media:day.mediaPlaybackMs,top:day.topApps.map(app=>app.appId)})),[
    {date:'2026-12-19',active:2_100_000,media:60_000,top:['com.example.editor','com.example.browser']},
    {date:'2026-12-20',active:600_000,media:0,top:['com.example.browser']},
  ]);
  assert.ok(model.daily[0]!.captures>model.daily[1]!.captures);
  assert.ok(model.capturesBySource.screen>0&&model.capturesBySource.activity>0&&model.capturesBySource.note>0);
  assert.equal(model.evidenceIds.length>0,true);
  assert.equal((await queryActivitySummaryReadModel(store,{...range,timeZone:'Asia/Shanghai'})).days.includes('2026-12-21'),true,'local days follow the requested time zone');
  assert.equal((await queryActivitySummaryReadModel(store,{...range,limit:2})).truncated,true);
});
