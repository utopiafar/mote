import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import {materialId,type MaterialDraft,type MaterialRecord} from '../src/materials.js';
import {MaterialNoteIdentity} from '../src/material-note-identity.js';
import {captureLibraryVersion,materialEvidenceLibraryVersion} from '../src/capture-library-version.js';
import {createEvidenceDeletion} from '../src/plugins/evidence-deletion.js';

async function fixture(t:TestContext){
 const dataDir=mkdtempSync(join(tmpdir(),'mote-note-delete-identity-')),token='generated-note-delete-identity-token';let modelCalls=0;
 const node=await buildApp({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{backgroundWorker:false,agent:{configured:false,query:async()=>{modelCalls++;throw Error('No model in deletion fixture');},close:async()=>{}}});
 t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});assert.equal(modelCalls,0);});
 const headers={authorization:'Bearer '+token},get=(url:string)=>node.app.inject({url,headers}),remove=(id:string)=>node.app.inject({method:'DELETE',url:'/api/captures/'+id,headers});
 async function note(metadata?:unknown){
  const id=randomUUID(),text='  Exact generated note '+id+'\nLiteral original bytes.  ';
  const response=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,text,deviceId:'generated-device',deviceName:'Generated',platform:'macos',capturedAt:'2026-10-29T01:00:00Z',...(metadata?{metadata}:{})}});assert.equal(response.statusCode,201,response.body);
  await node.materialOrganizer.tick(100);
  const material=(await node.materials.list({kind:'mote.note'})).items.find(item=>item.origin.externalId===id)!;assert.ok(material);
  const anchor=(await node.materials.evidenceIds(material.ref,['record']))[0];assert.ok(anchor);assert.notEqual(anchor,id);
  return {id,text,material,anchor};
 }
 // Re-publish valid host-domain Material drafts, retaining exact stored blocks.
 async function draft(material:MaterialRecord):Promise<MaterialDraft>{
  const db=node.store.db,manifest=JSON.parse(String((await db.get("SELECT (metadata_json#>>'{manifest}') AS manifest FROM material_state WHERE id=$1 AND kind='material_revision'", [`mr:${material.id}@${material.revision}`]))!.manifest));
  const members=(await node.materials.members(material.ref,{limit:200})).items;
  const blocks=(await db.all("SELECT (b.metadata_json#>>'{block_id}') AS block_id,(b.metadata_json#>>'{format}') AS format,(b.metadata_json#>>'{member_ids}') AS member_ids,(b.metadata_json#>>'{locator}') AS locator,COALESCE(sc.content_text,p.content_text,'') AS text,c.metadata_json::text AS context FROM material_state b LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json#>>'{source_chunk_id}') LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload' LEFT JOIN material_state c ON c.id='mat_ec:'||(b.metadata_json#>>'{anchor_id}') AND c.kind='material_evidence_ctx' WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 ORDER BY CAST((b.metadata_json#>>'{idx}') AS INTEGER)", [material.id,material.revision])).map(b=>({id:String(b.block_id),kind:'text' as const,format:String(b.format),text:String(b.text),memberIds:JSON.parse(String(b.member_ids)),...(b.locator?{locator:JSON.parse(String(b.locator))}:{}),...(b.context?{evidenceContext:JSON.parse(String(b.context))}:{})}));
  return {...manifest,members,blocks};
 }
 return {...node,get,remove,note,draft,headers};
}

test('deleting the current complete note body anchor deletes that same original and preserves the recorded conversation',async t=>{
 const f=await fixture(t),n=await f.note(),other=await f.note();
 const read=await f.get('/api/capture-browser/'+n.anchor);assert.equal(read.statusCode,200);assert.equal(read.json().ocrText,n.text);assert.deepEqual(read.json().deletion,{available:true,kind:'capture'});assert.equal(JSON.stringify(read.json().deletion).includes(n.id),false);
 const conversation=await f.conversations.append(undefined,{question:'Generated original question'},{answer:'Generated preserved answer',citations:[{id:n.anchor,capturedAt:'2026-10-29T01:00:00Z',appName:'Generated',excerpt:n.text}],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[n.id,n.anchor]}});
 assert.equal((await f.app.inject({method:'DELETE',url:'/api/captures/'+n.anchor})).statusCode,401);
 const removed=await f.remove(n.anchor);assert.equal(removed.statusCode,200,removed.body);assert.deepEqual(removed.json(),{deleted:1});
 for(const id of [n.id,n.anchor])assert.equal((await f.get('/api/capture-browser/'+id)).statusCode,404);
 assert.equal((await f.get('/api/materials/'+n.material.id)).statusCode,404);assert.equal((await f.get('/api/capture-browser/'+other.id)).statusCode,200);
 const turn=(await f.conversations.get(conversation.conversationId)).turns[0];assert.equal(turn.question,'Generated original question');assert.equal(turn.result!.answer,'Generated preserved answer');assert.equal(turn.evidenceDeleted,undefined);assert.equal(turn.evidenceUnavailable,true);
 assert.deepEqual((await f.remove(n.id)).json(),{deleted:0});assert.deepEqual((await f.remove(randomUUID())).json(),{deleted:0});
});

test('current block identity is checked after a revision and context changes cannot authorize an old anchor',async t=>{
 const f=await fixture(t),n=await f.note(),draft=await f.draft(n.material);
 const settled=await f.materials.publish(draft,{expectedRevision:n.material.revision}),stableAnchor=(await f.materials.evidenceIds(settled.ref,['record']))[0];
 const next=await f.materials.publish({...draft,coverage:{state:'partial',reason:'generated_readiness_change'}},{expectedRevision:settled.revision});assert.notEqual(next.revision,settled.revision);assert.ok((await f.materials.evidenceIds(next.ref)).includes(stableAnchor),'unchanged body retains its actual anchor');
 assert.notEqual(String((await f.store.db.get("SELECT revision FROM material_state WHERE id=$1 AND kind='material_evidence'", [`me:${stableAnchor}`]))!.revision),next.revision);
 assert.deepEqual((await f.get('/api/capture-browser/'+stableAnchor)).json().deletion,{available:true,kind:'capture'});
 const corrected=await f.materials.correctContext(next.id,next.revision,'third_party'),fresh=(await f.materials.evidenceIds(corrected.ref,['record']))[0];assert.notEqual(fresh,stableAnchor);assert.equal((await f.remove(stableAnchor)).statusCode,409);assert.equal((await f.get('/api/capture-browser/'+n.id)).statusCode,200);
 assert.deepEqual((await f.get('/api/capture-browser/'+fresh)).json().deletion,{available:true,kind:'capture'});assert.deepEqual((await f.remove(fresh)).json(),{deleted:1});
});

test('shared original and metadata anchors cannot delete the note that merely contains them',async t=>{
 const f=await fixture(t),n=await f.note({version:1,observedAt:'2026-10-29T01:00:00Z',noteOrigin:{kind:'share',text:'Generated shared original'}});
 const shared=(await f.materials.evidenceIds(n.material.ref,['shared-original']))[0];assert.ok(shared);
 const read=await f.get('/api/capture-browser/'+shared);assert.equal(read.statusCode,200);assert.deepEqual(read.json().deletion,{available:false,kind:null});assert.equal((await f.remove(shared)).statusCode,409);
 // Metadata normally has no original member and therefore no evidence anchor;
 // a valid plugin projection of such metadata still must not gain deletion.
 const draft=await f.draft(n.material);draft.blocks=draft.blocks.map(b=>b.id==='record-metadata'?{...b,memberIds:[n.id]}:b);
 const changed=await f.materials.publish(draft,{expectedRevision:n.material.revision}),metadata=(await f.materials.evidenceIds(changed.ref,['record-metadata']))[0];assert.ok(metadata);assert.equal((await f.remove(metadata)).statusCode,409);assert.ok((await f.store.evidence([n.id]))[0]);
});

for(const mode of ['fragment','multiple members','source identity','role','changed bytes'] as const)test('a '+mode+' projection cannot impersonate the complete original deletion target',async t=>{
 const f=await fixture(t),n=await f.note(),draft=await f.draft(n.material);
 if(mode==='fragment')draft.blocks=draft.blocks.map(b=>b.id==='record'?{...b,id:'record:1',locator:{textStart:1,textEnd:n.text.length},text:n.text.slice(1)}:b);
 if(mode==='multiple members'){const other=await f.note();draft.members.push({id:other.id,kind:'capture',ref:'capture:'+other.id});draft.blocks=draft.blocks.map(b=>b.id==='record'?{...b,memberIds:[n.id,other.id]}:b);}
 if(mode==='source identity'){draft.origin={...draft.origin,externalId:randomUUID()};draft.id=materialId(draft.origin.sourceId,draft.origin.externalId);}
 if(mode==='role')draft.blocks=draft.blocks.map(b=>b.id==='record'&&b.kind==='text'?{...b,evidenceContext:{observedAt:'2026-10-29T01:00:00Z',document:{timeBasis:'unknown',contentRole:'reference'}}}:b);
 if(mode==='changed bytes')draft.blocks=draft.blocks.map(b=>b.id==='record'&&b.kind==='text'?{...b,text:n.text.trim()}:b);
 const changed=await f.materials.publish(draft,mode==='source identity'?undefined:{expectedRevision:n.material.revision}),anchor=(await f.materials.evidenceIds(changed.ref,[mode==='fragment'?'record:1':'record']))[0];assert.ok(anchor);
 assert.deepEqual((await f.get('/api/capture-browser/'+anchor)).json().deletion,{available:false,kind:null});assert.equal((await f.remove(anchor)).statusCode,409);assert.equal((await f.store.evidence([n.id]))[0].ocrText,n.text);
});

test('a deleted original cannot be resurrected through its prior alias',async t=>{
 const f=await fixture(t),n=await f.note();assert.deepEqual((await f.remove(n.id)).json(),{deleted:1});const again=await f.remove(n.anchor);assert.deepEqual(again.json(),{deleted:0});assert.equal((await f.get('/api/capture-browser/'+n.anchor)).statusCode,404);
});

test('the existing deletion transaction rechecks the alias and rolls back a synchronous guard failure',async t=>{
 const f=await fixture(t),n=await f.note(),resolver=new MaterialNoteIdentity(f.store,f.materials);let checks=0;
 const deletion=createEvidenceDeletion({captures:f.store,files:f.files,aliases:{resolve:async id=>{checks++;const actual=await resolver.resolve(id);if(checks===2){assert.equal(f.store.db.inTransaction,true);return {virtual:true,captureId:randomUUID()};}return actual;}}});
 await assert.rejects(async ()=>await deletion.delete(n.anchor),{statusCode:409});assert.equal(f.store.db.inTransaction,false);assert.equal(checks,2);assert.equal((await f.get('/api/capture-browser/'+n.anchor)).json().ocrText,n.text);assert.equal((await f.get('/api/capture-browser/'+n.id)).statusCode,200);
});

 test('a paired collector does not gain owner read or deletion access through either identity',async t=>{
 const f=await fixture(t),n=await f.note(),invite=f.connections.invite({serverUrl:'http://127.0.0.1:47832',label:'Generated collector',deviceId:'generated-device'},'collector');
 const paired=await f.connections.redeem({code:invite.invitation.code,deviceId:'generated-device',deviceName:'Generated',platform:'macos'});
 const headers={authorization:'Bearer '+paired.token};const read=await f.app.inject({url:'/api/capture-browser/'+n.id,headers});assert.equal(read.statusCode,403);
 for(const id of [n.id,n.anchor])assert.equal((await f.app.inject({method:'DELETE',url:'/api/captures/'+id,headers})).statusCode,403);
 assert.equal((await f.get('/api/capture-browser/'+n.id)).statusCode,200);
 });

test('a virtual reader pins the exact returned immutable Material view and never substitutes a raw hash or newer head',async t=>{
 const f=await fixture(t),n=await f.note(),first=(await f.get('/api/capture-browser/'+n.anchor)).json(),second=(await f.get('/api/capture-browser/'+n.anchor)).json();
 assert.equal(first.libraryVersion,n.material.ref+'#record');assert.equal(second.libraryVersion,first.libraryVersion);assert.equal(first.ocrText,n.text);assert.equal(second.id,first.id);
 const raw=(await f.get('/api/capture-browser/'+n.id)).json(),stored=(await f.store.evidence([n.id]))[0];assert.equal(raw.libraryVersion,captureLibraryVersion(stored));assert.notEqual(raw.libraryVersion,first.libraryVersion);
 assert.equal(await materialEvidenceLibraryVersion(f.store,{...first,ocrText:'Generated different bytes'}),undefined);
 assert.equal(await materialEvidenceLibraryVersion(f.store,{...first,id:randomUUID()}),undefined);
 assert.equal(await materialEvidenceLibraryVersion(f.store,{...stored,provenance:{uri:first.libraryVersion}}),undefined,'a raw source URI cannot impersonate a host anchor');
 const corrected=await f.materials.correctContext(n.material.id,n.material.revision,'third_party'),currentAnchor=(await f.materials.evidenceIds(corrected.ref,['record']))[0],current=(await f.get('/api/capture-browser/'+currentAnchor)).json();
 assert.equal(current.libraryVersion,corrected.ref+'#record');assert.notEqual(current.libraryVersion,first.libraryVersion);assert.equal(current.ocrText,n.text);
 assert.equal(await materialEvidenceLibraryVersion(f.store,{...current,provenance:{uri:first.libraryVersion}}),undefined,'the new anchor cannot borrow the old revision pin');
 const oldResponse=await f.get('/api/capture-browser/'+n.anchor);if(oldResponse.statusCode===200){const old=oldResponse.json();assert.equal(old.libraryVersion,first.libraryVersion);assert.equal(old.ocrText,n.text);}else assert.equal(oldResponse.statusCode,404);
});
