import assert from 'node:assert/strict';
import test from 'node:test';
import {parseAnswer} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {browserCentral} from './helpers/browser-central.js';
import {connectBrowser,historyScope} from './helpers/browser-collector.js';
import {turn} from './helpers/browser-discovery.js';

type Passage={
  id:string;
  ocrText:string;
  textRange:{start:number;end:number};
  browserObservation?:{observedRole:string;roleBasis:string;establishesOwnerDecision:boolean};
};

test('Ask can attribute and cite each Browser message through the last material_read continuation',async t=>{
  const host=await browserCentral(t),browser=await connectBrowser(host);
  const {owner,service}=host;
  const expected:{id:string;text:string;role:string;turnId:string;order:number}[]=[];
  for(let order=1;order<=32;order++){
    const role=order%2?'user':'assistant';
    // Neither the words nor the speaker alone identify the second reply.
    const text=order<=4?'Opaline repeated phrase':order>30?'Opaline closing phrase':'Opaline sample '+order;
    const item=turn(role,text,order);
    const turnId='pair-'+Math.ceil(order/2);
    item.providerMeta.browser.turnId=turnId;
    const {id}=await browser.put(item);
    expected.push({id,text,role,turnId,order});
  }
  await service.materialOrganizer.tick(100);
  await service.materials.index!.tick();
  const query=new URLSearchParams({sourceId:browser.sourceId,query:'Opaline'});
  const feed=await owner('GET','/api/library/browse?'+query);
  assert.equal(feed.items.length,1);
  const {material}=feed.items[0];
  assert.equal(material.kind,'mote.browser-conversation');
  const ref=material.ref as string;

  async function session(){
    const reader=service.evidenceReader.agent({diagnostics:service.diagnostics});
    const bridge=await startBridge(reader,{question:'Quote each speaker in order, including the second reply and the final pair.',
      anchorMaterialRef:ref,hostToolSelection:['material_read','evidence']},40);
    t.after(()=>bridge.close());
    async function call(tool:string,args:object){
      const response=await fetch(bridge.url+'/'+tool,{method:'POST',signal:t.signal,
        headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify(args)});
      return {status:response.status,body:await response.json() as any};
    }
    return {call,parse:(markdown:string)=>parseAnswer(markdown,bridge.records,{streamMarkdown:true}).citations};
  }

  const ask=await session();
  const delivered:Passage[]=[];
  let transcript='',offset:number|null=0;
  do{
    const result=await ask.call('material_read',{ref,offset,length:12000});
    assert.equal(result.status,200,JSON.stringify(result.body.error));
    const page=result.body.data;
    assert.equal(page.textRange.offset,transcript.length);
    transcript+=page.text;
    delivered.push(...page.sourceEvidence);
    offset=page.textRange.nextOffset;
  }while(offset!==null);
  assert.deepEqual(transcript.trimEnd().split('\n'),expected.map(item=>item.text));

  // Echo every delivered passage in tool order. Only the real answer parser
  // can create citations. No receipt, member ID or separate lookup fills gaps.
  const markdown=delivered.map(row=>row.ocrText+' ['+row.id+']').join('\n');
  const citations=ask.parse(markdown);
  const opened:typeof expected=[];
  for(const citation of citations){
    const card=await owner('GET','/api/capture-browser/'+citation.id);
    const observation=card.browserOrigin?.evidence??card.provenance?.providerMeta?.browser;
    opened.push({id:card.browserOrigin?.originalId??card.id,text:citation.excerpt,role:observation?.role,
      turnId:observation?.turnId,order:observation?.order});
  }

  await t.test('identical prompts and replies open distinct originals, including the second assistant reply',()=>{
    assert.deepEqual(delivered.slice(0,4).map(row=>row.browserObservation?.observedRole),['user','assistant','user','assistant']);
    assert.deepEqual(opened.slice(0,4),expected.slice(0,4));
  });
  await t.test('every visible line has a speaker label and an original text range',()=>{
    const attributed=delivered.map(({ocrText,textRange,browserObservation:label})=>
      [ocrText,label?.observedRole,label?.roleBasis,label?.establishesOwnerDecision,textRange.start,textRange.end]);
    assert.deepEqual(attributed,expected.map(({text,role})=>[text,role,'unverified_page_label',false,0,text.length]));
  });
  await t.test('citations open the corresponding received turns past message 30',()=>{
    assert.deepEqual(opened,expected);
  });
  await t.test('forgetting withdraws the earlier citations from evidence and a new Ask run',async()=>{
    const ids=citations.slice(0,4).map(citation=>citation.id);
    const before=await ask.call('evidence',{ids});
    assert.equal(before.status,200);
    assert.deepEqual(before.body.data.map((row:Passage)=>row.id).sort(),[...ids].sort());
    const {selection}=await historyScope(owner,browser.sourceId,null);
    await owner('POST','/api/browser/history/forget',selection);
    for(const id of ids)await owner('GET','/api/capture-browser/'+id,undefined,404);
    const after=await ask.call('evidence',{ids});
    if(after.status===200)assert.deepEqual(after.body.data,[]);
    else assert.equal(after.status,400);
    assert.doesNotMatch(JSON.stringify(after.body),/Opaline/);
    const fresh=await session();
    const withdrawn=await fresh.call('material_read',{ref});
    assert.equal(withdrawn.status,400);
    assert.doesNotMatch(JSON.stringify(withdrawn.body),/Opaline/);
    assert.throws(()=>fresh.parse(markdown),/not retrieved/);
  });
});
