import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appLayoutParseInputSchema,captureSchema,ocrBoxSchema,rawUiTreeNodeSchema,structuredMobileFactSchema,
} from '../dist/index.js';

const payment={kind:'payment_receipt',app:'fixture.payment',amount:48.5,currency:'CNY',merchant:'Generated Merchant',occurredAt:'2026-12-19T04:30:45.000Z'};

test('mobile OCR boxes preserve pixel polygons alongside normalized bounds',()=>{
  const box={text:'Generated OCR',polygon:[[100,200],[500,200],[500,280],[100,280]],bbox:{x:0.09259,y:0.08333,w:0.37037,h:0.03333},confidence:0.98};
  assert.deepEqual(ocrBoxSchema.parse(box),box);
  assert.equal(ocrBoxSchema.safeParse({...box,bbox:{...box.bbox,x:1.1}}).success,false);
  assert.equal(ocrBoxSchema.safeParse({...box,extra:'not-allowed'}).success,false);
});

test('capture metadata accepts bounded Android app, screen and recursive raw UI tree evidence',()=>{
  const rawUiTree={className:'android.widget.FrameLayout',bounds:{x:0,y:0,w:1080,h:2400},children:[{viewId:'title',text:'Generated title',children:[{contentDesc:'Generated body'}]}]};
  assert.deepEqual(rawUiTreeNodeSchema.parse(rawUiTree),rawUiTree);
  const input={
    id:'00000000-0000-4000-8000-000000000001',deviceId:'android-fixture',deviceName:'Generated Phone',platform:'android',source:'screen',
    capturedAt:'2026-12-19T04:00:00.000Z',durationMs:0,appId:'fixture.reader',appName:'Fixture Reader',ocrText:'Generated title',
    privacy:{excluded:false,redacted:false,mode:'local',collection:'content'},
    metadata:{version:1,observedAt:'2026-12-19T04:00:00.000Z',collector:{method:'accessibility'},appVersionName:'1.2.3',appVersionCode:10203,activityName:'fixture.ReaderActivity',screenWidth:1080,screenHeight:2400,densityDpi:440,rawUiTree},
  };
  const parsed=captureSchema.parse(input);
  assert.equal(parsed.metadata?.appVersionCode,10203);
  assert.equal(parsed.metadata?.densityDpi,440);
  assert.equal(captureSchema.safeParse({...input,metadata:{...input.metadata,densityDpi:0}}).success,false);
  assert.equal(captureSchema.safeParse({...input,metadata:{...input.metadata,unknownStageZeroField:true}}).success,false);
  assert.equal(parsed.metadata?.rawUiTree?.children?.[0]?.viewId,'title');
});

test('structured mobile facts form a closed discriminated union and parser input is strict',()=>{
  const facts=[payment,
    {kind:'chat_session',app:'fixture.chat',chatTitle:'Generated chat',messages:[{isOwner:false,text:'Hello'}]},
    {kind:'order_record',app:'fixture.shop',merchant:'Generated Shop',items:['Generated item']},
    {kind:'content_view',app:'fixture.reader',title:'Generated article',pageKind:'article',tags:['generated-topic'],stats:{likes:'12'}},
    {kind:'content_feed',app:'fixture.social',title:'Generated feed',pageKind:'recommendations',items:[{title:'Generated card',author:'Generated Author',interaction:'12'}]},
    {kind:'media_view',app:'fixture.video',title:'Generated video',author:'Generated Creator',stats:{views:'1200',coins:'24'},tags:['generated-tag']},
    {kind:'product_listing',app:'fixture.market',title:'Generated listing',price:42.5,currency:'CNY',seller:'Generated Seller',location:'Generated Region',condition:'Generated condition'},
    {kind:'notification_event',app:'fixture.chat',body:'Generated notification'},
  ];
  for(const fact of facts)assert.equal(structuredMobileFactSchema.parse(fact).kind,fact.kind);
  assert.equal(structuredMobileFactSchema.safeParse({...payment,kind:'unknown_fact'}).success,false);
  assert.equal(structuredMobileFactSchema.safeParse({...payment,amount:-1}).success,false);
  assert.equal(structuredMobileFactSchema.safeParse({kind:'media_view',app:'fixture.video',title:'Generated video',stats:{unknown:'1'}}).success,false);
  assert.equal(structuredMobileFactSchema.safeParse({kind:'product_listing',app:'fixture.market',title:'Generated listing',price:42.5,currency:'CNY',status:'paid'}).success,false);
  const input={packageName:'fixture.reader',screenWidth:1080,screenHeight:2400,ocrBoxes:[{text:'Generated',bbox:{x:0,y:0,w:1,h:0.1}}]};
  assert.deepEqual(appLayoutParseInputSchema.parse(input),input);
  assert.equal(appLayoutParseInputSchema.safeParse({...input,unknown:true}).success,false);
});
