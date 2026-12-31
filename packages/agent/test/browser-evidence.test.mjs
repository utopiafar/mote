import assert from 'node:assert/strict';
import test from 'node:test';
import {originalEvidenceReceipt} from '../dist/evidence-receipt.js';

const common={id:'8bd61511-f653-49bd-9842-ade03e37bebe',capturedAt:'2026-12-03T05:00:00Z',
  appName:'Synthetic page',ocrText:'I might choose a violet lens'};
const page={version:1,kind:'message',final:true,order:11,sessionId:'test-session',turnId:'test-turn'};
for(const role of ['user','assistant'])test('literal '+role+' label survives capture and Material evidence projection without owner authority',()=>{
  const evidence={...page,role};
  for(const fields of [{provenance:{providerMeta:{browser:evidence}}},
      {browserOrigin:{uri:'https://page.example.invalid/generated',originalId:common.id,evidence}}]){
    const receipt=originalEvidenceReceipt({...common,...fields});
    assert.deepEqual(receipt.browserObservation,{kind:'message',observedRole:role,
      roleBasis:'unverified_page_label',establishesOwnerDecision:false});
    assert.equal(receipt.ocrText,common.ocrText);
    assert.equal(receipt.attributionContext,undefined);
    assert.doesNotMatch(JSON.stringify(receipt),/test-session|test-turn|page\.example\.invalid/);
  }
});
test('neither page prose nor malformed provider metadata creates speaker identity',()=>{
  for(const fields of [{},{provenance:{providerMeta:{browser:{...page,role:'user',owner:true}}}},
    {browserOrigin:{evidence:{...page,role:'owner'}}}]){
    const receipt=originalEvidenceReceipt({...common,...fields});
    assert.equal(receipt.browserObservation,undefined);
    assert.equal(receipt.ocrText,common.ocrText);
  }
});
