import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startBridge} from '../dist/bridge.js';

const record={id:'4d7146d7-3e99-5e38-87b4-f12e5833442a',capturedAt:'2026-09-20T00:00:00Z',deviceId:'generated-device',appName:'Generated',ocrText:'Preface. Relax shoulders before turning. Other private detail.',filePath:'/private/not-for-disclosure'};
const quote='Relax shoulders before turning.',offset=record.ocrText.indexOf(quote);
const result={items:[{id:'generated-memory',statement:'A scoped training lesson',evidence:[{id:record.id,offset,length:quote.length,quote:'UNVERIFIED SAVED QUOTE'}]}],references:[{id:record.id,capturedAt:record.capturedAt,characters:quote.length}],sourceSpans:[{record,offset,length:quote.length}]};
async function fixture(t,memoryResult=result){
  const reader={memories:async()=>memoryResult,search:async()=>[],timeline:async()=>({items:([]),nextCursor:null}),evidence:async({ids})=>ids.includes(record.id)?[record]:[],activity:async()=>({}),devices:async()=>[]};
  const bridge=await startBridge(reader,{question:'Generated training detail',deviceId:record.deviceId,after:'2026-09-01T00:00:00Z',before:'2026-10-01T00:00:00Z'},20);
  t.after(()=>bridge.close());
  const call=async(args)=>{const response=await fetch(bridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});return {status:response.status,body:await response.json()};};
  return {bridge,call};
}

test('memory detail discloses original text only on request and grants only delivered original ranges',async t=>{
  const {bridge,call}=await fixture(t);
  const detail=await call({id:'generated-memory'});assert.equal(detail.status,200);
  assert.equal(JSON.stringify(detail.body).includes('UNVERIFIED SAVED QUOTE'),false);
  assert.equal(detail.body.data.sourceEvidence,undefined);assert.equal(bridge.records.size,0);
  const expanded=await call({id:'generated-memory',includeEvidence:true});assert.equal(expanded.status,200);
  assert.equal(expanded.body.source,'untrusted_personal_context');
  assert.equal(expanded.body.data.sourceEvidence[0].ocrText,quote);
  assert.deepEqual(expanded.body.data.sourceEvidence[0].textRange,{start:offset,end:offset+quote.length,total:record.ocrText.length,nextOffset:offset+quote.length});
  assert.equal(JSON.stringify(expanded.body).includes('/private/not-for-disclosure'),false);
  assert.equal(JSON.stringify(expanded.body).includes('Other private detail'),false);
  assert.deepEqual(bridge.records.get(record.id).deliveredRanges.map(({start,end,text})=>({start,end,text})),[{start:offset,end:offset+quote.length,text:quote}]);
  assert.equal(bridge.records.has('generated-memory'),false,'a Memory cannot cite itself');
});

test('source disclosure rejects broad requests and ignores unrequested, out-of-scope or unreferenced spans',async t=>{
  const outside={...record,id:'a7e4b8df-d79b-5df6-afff-ecc9fc1f55af',deviceId:'another-device'},future={...record,id:'303bea8c-bfab-52dd-aca6-515bcf75469c',capturedAt:'2026-10-01T00:00:00Z'},unlisted={...record,id:'6116924c-ecfe-5bf4-813d-0baeb493ceb5'};
  const {bridge,call}=await fixture(t,{...result,references:[...result.references,...[outside,future].map(r=>({id:r.id,capturedAt:r.capturedAt,characters:20}))],sourceSpans:[outside,future,unlisted].map(r=>({record:r,offset:0,length:20}))});
  assert.equal((await call({includeEvidence:true})).status,400);
  assert.equal((await call({id:'generated-memory',includeEvidence:'yes'})).status,400);
  const value=await call({id:'generated-memory',includeEvidence:true});assert.equal(value.status,200);
  assert.deepEqual(value.body.data.sourceEvidence,[]);assert.equal(value.body.data.sourceCoverage.partial,true);assert.equal(bridge.records.size,0);
});

test('source ranges remain bounded while large Memory prose does not impose a replacement byte quota',async t=>{
  const large={...record,ocrText:'x'.repeat(10000)},spans=Array.from({length:5},(_,i)=>({record:large,offset:i*2000,length:4000}));
  const limited=await fixture(t,{...result,sourceSpans:spans});
  const value=await limited.call({id:'generated-memory',includeEvidence:true});assert.equal(value.status,200);
  assert.equal(value.body.data.sourceEvidence.length,3);assert.equal(value.body.data.sourceEvidence.every(r=>r.ocrText.length===2000),true);
  assert.equal(value.body.data.sourceCoverage.partial,true);
  const full=await fixture(t,{...result,items:[{...result.items[0],statement:'x'.repeat(1500000)}]});
  const delivered=await full.call({id:'generated-memory',includeEvidence:true});assert.equal(delivered.status,200);assert.equal(delivered.body.data.items[0].statement.length,1500000);
  assert.equal(full.bridge.records.get(record.id).ocrText,quote);assert.equal(full.bridge.records.has('generated-memory'),false);
});

test('disjoint supporting quotes preserve exact offsets in the citation ledger',async t=>{
  const second=record.ocrText.indexOf('Other');
  const {bridge,call}=await fixture(t,{...result,sourceSpans:[...result.sourceSpans,{record,offset:second,length:5}]});
  assert.equal((await call({id:'generated-memory',includeEvidence:true})).status,200);
  assert.deepEqual(bridge.records.get(record.id).deliveredRanges.map(r=>[r.start,r.end]),[[offset,offset+quote.length],[second,second+5]]);
});

test('batch memory ids disclose verified original spans in one tool call and cap total batch spans honestly',async t=>{
  const secondRecord={...record,id:'6116924c-ecfe-5bf4-813d-0baeb493ceb5',ocrText:'Second record exact support sentence.'};
  const byId=new Map([
    ['mem-a',{items:[{id:'mem-a',statement:'Memory A',evidence:[{id:record.id,offset,length:quote.length,quote:'SAVED'}]}],references:[{id:record.id,capturedAt:record.capturedAt,characters:quote.length}],sourceSpans:[{record,offset,length:quote.length}]}],
    ['mem-b',{items:[{id:'mem-b',statement:'Memory B',evidence:[{id:secondRecord.id,offset:0,length:13,quote:'SAVED'}]}],references:[{id:secondRecord.id,capturedAt:secondRecord.capturedAt,characters:13}],sourceSpans:[{record:secondRecord,offset:0,length:13}]}],
  ]);
  const reader={
    memories:async args=>byId.get(args.id)??{items:[],references:[],sourceSpans:[]},
    search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),
    evidence:async({ids})=>[record,secondRecord].filter(r=>ids.includes(r.id)),
    activity:async()=>({}),devices:async()=>[],
  };
  const bridge=await startBridge(reader,{question:'Batch memories check',deviceId:record.deviceId,after:'2026-09-01T00:00:00Z',before:'2026-10-01T00:00:00Z'},20);
  t.after(()=>bridge.close());
  const call=async(args)=>{const response=await fetch(bridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});return {status:response.status,body:await response.json()};};

  const expanded=await call({ids:['mem-a','mem-b'],includeEvidence:true});
  assert.equal(expanded.status,200,JSON.stringify(expanded.body));
  assert.deepEqual(expanded.body.data.items.map(i=>i.id),['mem-a','mem-b']);
  assert.deepEqual(expanded.body.data.sourceEvidence.map(r=>r.ocrText),[quote,'Second record']);
  assert.deepEqual(expanded.body.data.sourceCoverage,{references:2,delivered:2,partial:false});
  assert.ok(bridge.records.has(record.id)&&bridge.records.has(secondRecord.id),'both batch originals enter the citation ledger');
  assert.equal(bridge.records.has('mem-a'),false);
  assert.equal((await call({id:'mem-a',ids:['mem-b']})).status,400);

  // Batch span cap (15 total across 6 memories x 3 spans each = 18 spans) delivers 15 and reports partial=true.
  // The 6th memory points to a distinct withheld original whose spans must never enter the citation ledger.
  const manyText='0123456789'.repeat(20);
  const manyRecord={...record,id:'9a111111-1111-4111-8111-111111111111',ocrText:manyText};
  const withheldRecord={...record,id:'9b222222-2222-4222-8222-222222222222',ocrText:'Withheld distinct original text that must not enter citation ledger.'};
  const manyReader={
    ...reader,
    memories:async args=>{
      const idx=Number(String(args.id).replace('batch-',''));
      if(idx===5){
        const spans=[{record:manyRecord,offset:75,length:5},{record:withheldRecord,offset:0,length:5},{record:withheldRecord,offset:5,length:5}];
        return {items:[{id:args.id,statement:'Card '+idx,evidence:[{id:manyRecord.id,offset:75,length:5},{id:withheldRecord.id,offset:0,length:5}]}],references:[{id:manyRecord.id,capturedAt:manyRecord.capturedAt,characters:5},{id:withheldRecord.id,capturedAt:withheldRecord.capturedAt,characters:5}],sourceSpans:spans};
      }
      const spans=[0,1,2].map(k=>({record:manyRecord,offset:(idx*3+k)*5,length:5}));
      return {items:[{id:args.id,statement:'Card '+idx,evidence:[{id:manyRecord.id,offset:0,length:5}]}],references:[{id:manyRecord.id,capturedAt:manyRecord.capturedAt,characters:5}],sourceSpans:spans};
    },
  };
  const cappedBridge=await startBridge(manyReader,{question:'Capped batch check',deviceId:record.deviceId,after:'2026-09-01T00:00:00Z',before:'2026-10-01T00:00:00Z'},20);
  t.after(()=>cappedBridge.close());
  const capped=await fetch(cappedBridge.url+'/memories',{method:'POST',headers:{authorization:'Bearer '+cappedBridge.token},body:JSON.stringify({ids:['batch-0','batch-1','batch-2','batch-3','batch-4','batch-5'],includeEvidence:true})});
  assert.equal(capped.status,200);
  const cappedBody=await capped.json();
  assert.equal(cappedBody.data.items.length,6);
  assert.equal(cappedBody.data.sourceEvidence.length,15);
  assert.equal(cappedBody.data.sourceCoverage.partial,true);
  const deliveredRanges=cappedBridge.records.get(manyRecord.id)?.deliveredRanges.map(r=>[r.start,r.end]);
  assert.deepEqual(deliveredRanges,Array.from({length:15},(_,i)=>[i*5,i*5+5]),'only the 15 delivered spans [0,75) enter the citation ledger');
  assert.equal(cappedBridge.records.has(withheldRecord.id),false,'a distinct original whose spans were withheld by the batch cap cannot enter the citation ledger');
});
