import assert from 'node:assert/strict';
import test from 'node:test';
import {canonicalIngestEnvelopeSchema,captureSchema,provenanceSchema,sourceItemSchema} from '../dist/index.js';

const message={version:1,kind:'message',sessionId:'s1',turnId:'t1',role:'assistant',order:2,final:true};
const item={externalId:'observation-1',revision:'r1',observedAt:'2026-10-17T00:00:00Z',layer:'snapshot',
  kind:'message',text:'第一行\n\n  generated code\n',title:'Generated chat',uri:'https://chat.example.invalid/t/1',
  document:{contentRole:'transcript'},providerMeta:{browser:message}};
const sourceId='generated-browser';
const pin={sourceId,externalId:item.externalId,revision:item.revision,layer:item.layer,uri:item.uri,document:item.document};

test('Browser observations retain exact text and accept only bounded, finalized page evidence',()=>{
  const parsed=sourceItemSchema.parse(item);
  assert.deepEqual(parsed.providerMeta,item.providerMeta);
  assert.equal(parsed.text,item.text);
  for(const change of [
    {version:2},{kind:'draft'},{role:'owner'},{role:'system'},{final:false},{final:undefined},
    {sessionId:''},{turnId:'x'.repeat(201)},{order:-1},{order:1.2},{order:2**54},
    {ownerRelation:'owner'},{inputValue:'generated draft'},{cookie:'generated'},
  ]){
    const providerMeta={browser:{...message,...change}};
    assert.equal(sourceItemSchema.safeParse({...item,providerMeta}).success,false);
    assert.equal(provenanceSchema.safeParse({...pin,providerMeta}).success,false);
  }
  for(const override of [
    {kind:'event'},{layer:'derived'},{text:' '},{document:{contentRole:'authored'}},
    {document:{...item.document,originalMetadata:{extra:'generated'}}},
    {providerMeta:{browser:message,extra:'generated'}},{providerMeta:{browser:null}},
    ...['file:///tmp/demo','https://reader.example.invalid/?q=private','https://user@reader.example.invalid/',
      'https://reader.example.invalid/#private','https://reader.example.invalid/abc?'].map(uri=>({uri})),
  ])assert.equal(sourceItemSchema.safeParse({...item,...override}).success,false);
  const event={...item,kind:'event',document:undefined};
  for(const browser of [{version:1,kind:'article',foregroundMs:1},{version:1,kind:'answer',foregroundMs:900,answerId:'a-2'}]){
    assert.deepEqual(sourceItemSchema.parse({...event,providerMeta:{browser}}).providerMeta,{browser});
    for(const foregroundMs of [-1,0,0.5,86_400_001])
      assert.equal(sourceItemSchema.safeParse({...event,providerMeta:{browser:{...browser,foregroundMs}}}).success,false);
  }
  assert.equal(sourceItemSchema.safeParse({...event,providerMeta:{browser:{version:1,kind:'answer',foregroundMs:800}}}).success,false);
});

test('Browser labels convey no owner claim through capture or canonical intake',()=>{
  const base={id:'11111111-1111-4111-8111-111111111111',deviceId:'generated',platform:'import'};
  const capture={...base,deviceName:'Generated',source:'message',durationMs:0,capturedAt:item.observedAt,
    ocrText:item.text,provenance:{...pin,providerMeta:item.providerMeta}};
  assert.ok(captureSchema.safeParse(capture).success);
  assert.equal(captureSchema.safeParse({...capture,platform:'macos'}).success,false);
  assert.equal(captureSchema.safeParse({...capture,source:'event'}).success,false);
  const envelope={...base,sourceId,sourceKind:'custom',modality:'event',event:{kind:'message'},
    externalId:item.externalId,revision:item.revision,observedAt:item.observedAt,uri:item.uri,text:item.text,providerMeta:item.providerMeta};
  assert.ok(canonicalIngestEnvelopeSchema.safeParse(envelope).success);
  for(const extra of [{ownerRole:'author'},{participants:[{role:'owner'}]},{document:{contentRole:'authored'}},
    {platform:'macos'},{sourceKind:'calendar'},{summary:'Unverified claim'},{semanticFingerprint:'forced'},
    {event:{kind:'event'}},{providerMeta:{browser:{...message,final:false}}}])
    assert.equal(canonicalIngestEnvelopeSchema.safeParse({...envelope,...extra}).success,false);
});

test('Ordinary provider metadata stays independent of Browser validation and detached from the sender',()=>{
  const generic={...item,layer:'original',uri:'https://feed.example.invalid/?page=3',
    providerMeta:{iCalUID:'fixture-id',nested:[1,true,null]},document:{providerMeta:{native:'payload'}}};
  const parsed=sourceItemSchema.parse(generic);
  assert.deepEqual(parsed.providerMeta,generic.providerMeta);
  assert.deepEqual(parsed.document,generic.document);
  generic.providerMeta.nested.push(4);
  assert.deepEqual(parsed.providerMeta.nested,[1,true,null]);
  for(const providerMeta of [{large:'a'.repeat(32_001)},JSON.parse('{"__proto__":{"unsafe":true}}')])
    assert.equal(sourceItemSchema.safeParse({...generic,providerMeta}).success,false);
});
