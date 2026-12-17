import test from 'node:test';
import assert from 'node:assert/strict';
import {codingConversationEvidence,codingEvidenceSchema,documentActivitySchema,sourceItemSchema} from '../dist/sources.js';

const human={version:1,provider:'codex',sessionId:'generated',projectKey:'generated',eventId:'generated',role:'user',attribution:'human',part:0,parts:1};

test('dialogue admission requires verified speakers and protocol-selected visible text without a message-length budget',()=>{
  assert.equal(codingConversationEvidence(human,'Actual request'),true);
  assert.equal(codingConversationEvidence({...human,attribution:undefined},'Unknown speaker'),false);
  assert.equal(codingConversationEvidence({...human,role:'assistant',attribution:'agent',channel:'final'},'Formal reply'),true);
  for(const channel of ['commentary','partial_answer'])assert.equal(codingConversationEvidence({...human,role:'assistant',attribution:'agent',channel},'Visible explanation'),true);
  for(const channel of ['analysis','unknown',undefined])assert.equal(codingConversationEvidence({...human,role:'assistant',attribution:'agent',channel},'Process'),false);
  for(const attribution of ['host','unknown',undefined])assert.equal(codingConversationEvidence({...human,role:'assistant',attribution,channel:'commentary'},'Internal output'),false);
  assert.equal(codingConversationEvidence({...human,role:'assistant_delta',attribution:'agent',channel:'final'},'Unconfirmed delta'),false);
  assert.equal(codingConversationEvidence(human,'x'.repeat(12000)),true);
  assert.equal(codingConversationEvidence(human,'x'.repeat(12001)),true);
  assert.equal(codingConversationEvidence(human,'x'.repeat(1_000_000)),true);
});

test('source items accept long bodies and titles while HTTP request limits remain the byte boundary',()=>{
  const text='x'.repeat(150_000),title='Generated '.repeat(500),item={externalId:'generated-long',revision:'1',observedAt:'2026-09-24T01:00:00.000Z',title,text,kind:'message',layer:'original'};
  const parsed=sourceItemSchema.parse(item);
  assert.equal(parsed.text.length,text.length);assert.equal(parsed.title.length,title.length);
});

test('shared schemas accept open provider slugs without vendor hardcoding',()=>{
  for(const provider of ['codex','claude','antigravity','qoder','hermes','custom.provider_v2']){
    assert.equal(codingEvidenceSchema.safeParse({...human,provider,providerMeta:{native:'value'}}).success,true);
    assert.equal(documentActivitySchema.safeParse({
      version:1,provider,documentId:'doc-1',actor:{accountId:'a'.repeat(64)},action:'edited',
      evidenceBasis:'provider-metadata',time:{precision:'exact',start:'2026-09-24T01:00:00.000Z'},observedAt:'2026-09-24T01:05:00.000Z',
    }).success,true);
  }
  assert.equal(codingEvidenceSchema.safeParse({...human,provider:'INVALID SPACE'}).success,false);
  assert.equal(documentActivitySchema.safeParse({
    version:1,provider:'Bad',documentId:'doc-1',actor:{accountId:'a'.repeat(64)},action:'edited',
    evidenceBasis:'provider-metadata',time:{precision:'exact',start:'2026-09-24T01:00:00.000Z'},
  }).success,false);
});

test('native Coding order is optional evidence with bounded integral positions',()=>{
  const item={externalId:'generated-order',revision:'1',observedAt:'2001-01-01T10:00:00.000Z',kind:'message',layer:'original',text:'Generated visible text',document:{coding:{...human,order:{entry:42,event:1}}}};
  assert.deepEqual(sourceItemSchema.parse(item).document.coding.order,{entry:42,event:1});
  for(const order of [{entry:-1,event:0},{entry:0.5,event:0},{entry:Number.MAX_SAFE_INTEGER+1,event:0},{entry:0,event:0,extra:true}])assert.equal(sourceItemSchema.safeParse({...item,document:{coding:{...human,order}}}).success,false);
});
