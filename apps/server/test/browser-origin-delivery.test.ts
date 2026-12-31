import assert from 'node:assert/strict';
import test from 'node:test';
import {parseAnswer} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {connectBrowser,historyScope,reading} from './helpers/browser-collector.js';
import {discovery,linkedBody,turn} from './helpers/browser-discovery.js';

test('material_read continues through a long Browser reply with exact citable Unicode ranges',async t=>{
  const f=await discovery(t);
  const prompt='Luminous sample?';
  // The requested page boundary falls between the two halves of the emoji.
  const reply='Luminous '.padEnd(11999-prompt.length-1,'amber ')+'🌱 continuation of the reply';
  const question=await f.put(turn('user',prompt,1)),answer=await f.put(turn('assistant',reply,2));
  await f.publish();
  const [{material}]=await f.library('Luminous');
  assert.equal(material.kind,'mote.browser-conversation');
  const ref=material.ref as string;
  async function read(offset:number,length=12000){
    // A new Ask for each window proves a continuation can be cited without
    // borrowing any earlier excerpt from the same message.
    const reader=f.node.evidenceReader.agent({diagnostics:f.node.diagnostics});
    const bridge=await startBridge(reader,{question:'Quote the displayed passages',anchorMaterialRef:ref,
      hostToolSelection:['material_read','evidence']},10);
    try{
      const result=await fetch(bridge.url+'/material_read',{method:'POST',signal:t.signal,
        headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},
        body:JSON.stringify({ref,offset,length})});
      const {data,error}=await result.json() as any;
      assert.equal(result.status,200,JSON.stringify(error));
      assert.equal(data.textRange.offset,offset);
      assert.ok(data.text.length>0&&data.text.length<=length);
      assert.equal(Buffer.from(data.text).toString(),data.text);
      assert.ok(data.originalRefs.length<=30);
      assert.equal(data.originalRefsTruncated,false);
      const opened=[];
      for(const span of data.spans){
        const body=data.text.slice(span.pageRange.start,span.pageRange.end);
        if(body==='\n'){assert.equal(span.sourceEvidenceId,undefined);continue;}
        const passage=data.sourceEvidence.find((row:{id:string})=>row.id===span.sourceEvidenceId);
        assert.ok(passage);
        const {start,end,total}=passage.textRange;
        assert.equal(end-start,passage.ocrText.length);
        assert.equal(body,passage.ocrText+(end===total?'\n':''));
        const [citation]=parseAnswer('Passage ['+passage.id+']',bridge.records,{streamMarkdown:true}).citations;
        assert.equal(citation.id,passage.id);
        assert.ok(citation.excerpt.startsWith(passage.ocrText.slice(0,80)));
        const card=await f.owner('GET','/api/capture-browser/'+citation.id);
        opened.push([card.browserOrigin.originalId,passage.browserObservation.observedRole,start,end,passage.ocrText]);
      }
      assert.equal(data.sourceEvidence.length,opened.length);
      return {text:data.text,next:data.textRange.nextOffset,opened};
    }finally{await bridge.close();}
  }
  const first=await read(0);
  assert.equal(first.next,11999);
  const last=await read(first.next);
  assert.equal(last.next,null);
  assert.equal(first.text+last.text,prompt+'\n'+reply+'\n');
  const split=reply.indexOf('🌱');
  assert.deepEqual([...first.opened,...last.opened],[
    [question.id,'user',0,prompt.length,prompt],
    [answer.id,'assistant',0,split,reply.slice(0,split)],
    [answer.id,'assistant',split,reply.length,reply.slice(split)],
  ]);
  assert.deepEqual(await read(prompt.length,1),{text:'\n',next:prompt.length+1,opened:[]});
});

test('Context withdraws a Browser body on edit even before the next organizer pass',async t=>{
  const f=await discovery(t),message=turn('assistant','Cerulean first suggestion',2);
  const first=await f.put(message);
  await f.publish();
  const [{material}]=await f.library('Cerulean');
  const {anchor}=await linkedBody(f,material.ref,first.id,message.text);
  assert.equal((await f.read(anchor))[0].text,message.text);
  const edit=await f.put({...message,revision:'2',observedAt:new Date().toISOString(),text:'Cerulean revised suggestion'});
  assert.equal((await f.read(edit.id))[0].text,'Cerulean revised suggestion');
  assert.deepEqual(await f.read(first.id),[]);
  assert.deepEqual(await f.read(anchor),[]);
});

test('session navigation intersects user scope and tracks the current revision across pause, resume and erasure',async t=>{
  const f=await discovery(t),other=await connectBrowser(f,'second');
  const item=turn('user','Trellisglass user prompt',1);
  const first=await f.put(item),same=await other.put(item);
  const answer=await f.put(turn('assistant','Trellisglass answer',2));
  const separate=await f.put(turn('user','Trellisglass different thread',1,'another'));
  const edited=await f.put({...item,text:'Trellisglass edited prompt',revision:'2',observedAt:new Date().toISOString()});
  await f.publish();
  const query=new URLSearchParams({sourceId:f.sourceId,sessionId:'optics',query:'Trellisglass'});
  const hits=await f.owner('GET','/api/context/search?'+query);
  const ids=(page:{items:{id:string}[]})=>page.items.map(item=>item.id).sort();
  assert.deepEqual(ids(hits),[edited.id,answer.id].sort());
  const bundle=await f.owner('GET','/api/context/bundle?'+query);
  assert.equal(bundle.recentSessions.length,1);
  const [session]=bundle.recentSessions;
  assert.equal(session.expansion.scope.sessionId,'optics');
  assert.equal(session.expansion.scope.sourceId,f.sourceId);
  assert.deepEqual([...session.evidenceRefs].sort(),[edited.id,answer.id].map(id=>'capture:'+id).sort());
  const read=async(scope:Record<string,string>={})=>(await f.owner('POST','/api/context/read',{refs:[session.ref],...scope})).items;
  const [expanded]=await read();
  assert.deepEqual(expanded.expansion.scope,session.expansion.scope);
  assert.deepEqual(await read({sourceId:other.sourceId}),[]);
  assert.deepEqual(await read({sessionId:'another'}),[]);
  assert.deepEqual(await f.read(first.id),[]);
  const feed=await f.library('Trellisglass');
  const group=feed.find((row:{material:{kind:string}})=>row.material.kind==='mote.browser-conversation').material;
  const view=await f.owner('GET','/api/materials/'+group.id+'/source-view?revision='+group.revision);
  assert.deepEqual(view.items.map((block:{sourceRef:string})=>block.sourceRef),['capture:'+edited.id,'capture:'+answer.id]);
  assert.deepEqual(view.items.map((block:{locator:{observedRole:string}})=>block.locator.observedRole),['user','assistant']);
  const transcript=await f.node.evidenceReader.materialRead({ref:group.ref});
  const anchors=transcript.spans.map(span=>span.evidenceId);
  assert.equal(new Set(anchors).size,2);
  assert.ok(anchors.every(Boolean));
  const chat=await f.ask(group.ref);
  assert.ok(chat);
  assert.deepEqual(f.reads[0].ids,[...anchors,edited.id,answer.id]);
  const citation=chat.turns[0].result!.citations[0];
  assert.equal(citation.id,edited.id);
  assert.equal(citation.excerpt,'Trellisglass edited prompt');
  assert.ok(chat.turns[0].historyEvidenceDependencies?.ids.includes(answer.id));
  const calls=f.calls.length;
  assert.equal((await f.library('Trellisglass',other.sourceId)).length,1);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:false});
  assert.deepEqual(await read(),[]);
  assert.deepEqual(await f.library('Trellisglass'),[]);
  assert.deepEqual(ids({items:await f.search('Trellisglass')}),[same.id]);
  await f.owner('GET','/api/capture-browser/'+answer.id,undefined,404);
  await f.owner('GET','/api/materials/'+group.id+'/source-view?revision='+group.revision,undefined,404);
  await f.ask(group.ref,409);
  assert.equal(f.calls.length,calls);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:true});
  assert.equal((await read()).length,1);
  assert.equal((await f.read(separate.id))[0].origin.sessionId,'another');
  const {selection}=await historyScope(f.owner,f.sourceId,new URL(item.uri).origin);
  await f.owner('POST','/api/browser/history/forget',selection);
  await f.publish();
  assert.deepEqual(await read(),[]);
  assert.deepEqual(ids({items:await f.search('Trellisglass')}),[same.id]);
  assert.equal((await f.read(same.id))[0].text,item.text);
});

test('a pinned body and its received original remain separately navigable and withdraw together',async t=>{
  const f=await discovery(t);
  const page=reading('prism','https://lens.example.invalid/report','Jasperglass sample');
  const {id}=await f.put(page);
  await f.publish();
  const [{material}]=await f.library('Jasperglass');
  const {anchor}=await linkedBody(f,material.ref,id,page.text);
  const selected=await f.owner('GET','/api/capture-browser/'+anchor);
  assert.equal(selected.provenance.uri,material.ref+'#source-record');
  assert.deepEqual(selected.browserOrigin,{originalId:id,uri:page.uri,evidence:page.providerMeta.browser});
  const refs=['capture:'+anchor,'capture:'+id];
  const read=async()=> (await f.owner('POST','/api/context/read',{refs})).items;
  assert.deepEqual((await read()).map((item:{origin:{uri:string}})=>item.origin.uri),[page.uri,page.uri]);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:false});
  assert.deepEqual(await read(),[]);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:true});
  assert.equal((await read()).length,2);
  const {selection}=await historyScope(f.owner,f.sourceId,null);
  await f.owner('POST','/api/browser/history/forget',selection);
  assert.deepEqual(await read(),[]);
  await f.owner('GET','/api/capture-browser/'+anchor,undefined,404);
});
