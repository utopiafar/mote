import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {discovery,linkedBody,turn} from './helpers/browser-discovery.js';
import {historyScope,reading} from './helpers/browser-collector.js';

const origin='https://optics.example.invalid';
const query='Quillprism';
const sample=()=>reading('one',origin+'/spectra',query+' diffracts a synthetic spectrum.');

test('control: the real indexed Library, Context and Ask resolve one Browser article to its exact received original',async t=>{
  const f=await discovery(t),item=sample();
  const {id}=await f.put(item);
  assert.equal((await f.put(item)).duplicate,true);
  await f.publish();
  const page=await f.library(query);
  assert.equal(page.length,1);
  assert.equal(page[0].entryType,'material');
  const {material}=page[0];
  assert.equal(material.origin.sourceId,f.sourceId);
  const results=await f.search(query);
  assert.deepEqual(results.map((row:{id:string})=>row.id),[id]);
  assert.equal(results[0].origin.sourceId,f.sourceId);
  assert.equal((await f.read(id))[0].text,item.text);
  await f.collector('GET','/api/context/search?query='+query,undefined,403);
  assert.equal(f.calls.length,0);
  const chat=await f.ask(material.ref);
  assert.ok(chat);
  const citation=chat.turns[0].result!.citations[0];
  assert.equal(citation.id,id);
  assert.equal(citation.excerpt,item.text);
  const {anchor}=await linkedBody(f,material.ref,id,item.text);
  assert.deepEqual(f.reads[0].ids,[anchor,id]);
  assert.equal(f.reads[0].ref,material.ref);
  assert.ok(f.reads[0].text.includes(item.text));
  assert.ok(chat.turns[0].historyEvidenceDependencies?.ids.includes(id));
  assert.ok(chat.turns[0].historyEvidenceDependencies?.ids.includes(anchor));
  const raw=await f.owner('GET','/api/capture-browser/'+citation.id);
  assert.equal(raw.provenance.uri,item.uri);
  assert.equal(raw.provenance.revision,item.revision);
  assert.deepEqual(raw.provenance.providerMeta,item.providerMeta);
});

test('a search hit and an Ask citation open the same bounded origin, session, turn and observed speaker, never a verified owner',async t=>{
  const f=await discovery(t);
  const item=turn('assistant','Larkmirror describes a possible choice. No approval was observed.',2);
  const {id}=await f.put(item);
  await f.publish();
  const [hit]=await f.search('Larkmirror');
  assert.equal(hit.id,id);
  const [{material}]=await f.library('Larkmirror');
  const chat=await f.ask(material.ref);
  assert.ok(chat);
  const [citation]=chat.turns[0].result!.citations;
  assert.equal(citation.id,id);
  const [opened]=await f.read(citation.id);
  assert.equal(opened.text,item.text);
  const raw=await f.owner('GET','/api/capture-browser/'+citation.id);
  assert.equal(raw.provenance.providerMeta.browser.role,'assistant');
  for(const card of [hit,opened]){
    assert.equal(card.origin.sourceId,f.sourceId);
    assert.equal(card.origin.sessionId,'optics','Browser session navigation must survive the Context projection');
    assert.equal(card.origin.uri,item.uri);
    assert.equal(card.origin.browser.turnId,'focus-1');
    assert.equal(card.origin.browser.order,2);
    assert.equal(card.origin.browser.role,'assistant');
    assert.equal(card.origin.browser.roleBasis,'unverified_page_label');
    assert.notEqual(card.origin.ownerRelation,'owner');
  }
});

test('pause and explicit forgetting fence retained Ask references, search, material revisions and owner readback independently of another source',async t=>{
  const f=await discovery(t),item=sample();
  const {id}=await f.put(item);
  const note=randomUUID(),at=new Date().toISOString();
  await f.owner('POST','/api/notes',{id:note,deviceId:'generated-other',deviceName:'Generated',platform:'import',
    capturedAt:at,text:'Violetmarble control',metadata:{version:1,observedAt:at}},201);
  await f.publish();
  const [{material}]=await f.library(query);
  const conversation=await f.ask(material.ref);
  assert.ok(conversation?.turns[0].result?.citations.some(c=>c.id===id));
  const before=f.calls.length;
  const gone=async()=>{
    assert.deepEqual(await f.read(id),[]);
    assert.deepEqual(await f.search(query),[]);
    await f.owner('GET','/api/materials/'+material.id+'/read?revision='+material.revision,undefined,404);
    await f.ask(material.ref,409);
    assert.equal(f.calls.length,before,'withdrawal must fail before another model call');
    assert.equal((await f.read(note))[0].text,'Violetmarble control');
  };
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:false});
  await gone();
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:true});
  assert.equal((await f.read(id))[0].text,item.text);
  const preview=await historyScope(f.owner,f.sourceId,origin);
  await f.owner('POST','/api/browser/history/forget',preview.selection);
  await f.publish();
  await gone();
  await f.owner('GET','/api/capture-browser/'+id,undefined,404);
  assert.deepEqual(await f.library(query),[]);
  const retained=await f.owner('GET','/api/conversations/'+conversation!.id);
  assert.ok(!JSON.stringify(retained).includes(item.text),'a retained question cannot disclose a forgotten excerpt');
});

test('the browsing feed groups a conversation by session and source, in page order with edited heads only',async t=>{
  const f=await discovery(t);
  const prompt=turn('user','Gemglass previous prompt',1);
  const answer=turn('assistant','Gemglass same text',2);
  const response=await f.put(answer),old=await f.put(prompt);
  const fixed=await f.put({...prompt,revision:'2',observedAt:new Date().toISOString(),text:answer.text});
  const separate=await f.put(turn('user','Gemglass same text',1,'another'));
  await f.publish();
  const raw=await f.owner('GET','/api/source-items?sourceId='+f.sourceId);
  assert.deepEqual(raw.items.map((item:{captureId:string})=>item.captureId).sort(),[response.id,fixed.id,separate.id].sort());
  const feed=await f.library('Gemglass');
  assert.equal(feed.length,2,'one visible result per conversation, not one entry per message');
  const groups=await Promise.all(feed.map(async({material}:{material:{ref:string}})=>f.node.evidenceReader.materialRead({ref:material.ref})));
  const session=groups.find(page=>page.originalRefs.includes('capture:'+fixed.id));
  assert.ok(session);
  assert.deepEqual(session.originalRefs,['capture:'+fixed.id,'capture:'+response.id]);
  assert.ok(!session.originalRefs.includes('capture:'+old.id));
  assert.ok(!session.text.includes('previous prompt'));
  assert.deepEqual(session.spans.flatMap(span=>span.locator?.observedRole?[span.locator.observedRole]:[]),['user','assistant']);
});
