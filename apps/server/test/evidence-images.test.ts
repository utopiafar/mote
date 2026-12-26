import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zipSync,strToU8} from 'fflate';
import sharp from 'sharp';
import {randomUUID} from 'node:crypto';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {readEvidenceImage} from '../src/evidence-image.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {memoryImageGrants} from '../src/memory-image-grants.js';
import {ImportStore} from '../src/imports.js';

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-evidence-images-')),store=await openTestStore(directory),sources=new SourceStore(store);
 const files=new FileStore(store,sources),archived=new ArchivedFileStore(store),materials=new MaterialStore(store),organizers=new MaterialOrganizerRuntime(store,materials);
 const reader=new EvidenceReader(store,sources,files,undefined,undefined,materials,undefined,organizers.sourceItemRecipes);
 const diagnostics=new ServerDiagnostics({directory:join(directory,'logs'),enabled:false});await diagnostics.init();
 t.after(async()=>{await organizers.close();await diagnostics.close();await files.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 await sources.register({id:'generated-images',name:'Generated images',kind:'upload',deviceId:'generated-device',platform:'import',retention:'archive'});
 const bytes=await sharp({create:{width:2,height:2,channels:3,background:'#123456'}}).png().toBuffer();
 let enabled=true;
 const agent=reader.agent({diagnostics,allowQueryImages:()=>enabled});
 const upload=async(externalId:string,revision='1',original=bytes)=>{
  const input={sourceId:'generated-images',previousRevision:revision==='1'?null:'1',item:{externalId,revision,kind:'file',layer:'original',text:'',title:'Generated image',mimeType:'image/png',observedAt:'2026-09-27T01:00:00Z'},sha256:sha256(original),sizeBytes:original.length};
  const session=await files.begin(input,()=>{});await files.part(session.uploadId,0,original,()=>{});return files.commit(session.uploadId,()=>{});
 };
 return {store,sources,files,archived,materials,organizers,reader,agent,diagnostics,bytes,upload,setEnabled:(value:boolean)=>enabled=value};
}

test('query reads exact uploaded image revisions while disclosure, policy and tombstones remain authoritative',async t=>{
 const f=await fixture(t),one=await f.upload('same');
 await assert.rejects(async ()=>await f.store.image(one.id),/Image not found/,'the screenshot-only reader cannot read a normal uploaded image');
 assert.equal((await f.agent.readImage!({id:one.id})).data,f.bytes.toString('base64'));
 f.setEnabled(false);await assert.rejects(f.agent.readImage!({id:one.id}),error=>{
  assert.equal((error as {code?:string}).code,'image_disclosure_disabled');
  assert.equal((error as {recovery?:string}).recovery,'stop');return true;
 });f.setEnabled(true);
 const denied=f.reader.agent({diagnostics:f.diagnostics,allowQueryImages:()=>true,exposurePolicy:new EvidenceExposurePolicy([{sourceKind:'upload',representation:'image',allow:false}])});
 await assert.rejects(denied.readImage!({id:one.id}),/Image not found/);
 assert.equal((await f.agent.readImage!({id:one.id})).data,f.bytes.toString('base64'));
 const next=await sharp({create:{width:2,height:2,channels:3,background:'#abcdef'}}).png().toBuffer(),two=await f.upload('same','2',next);
 assert.equal((await f.agent.readImage!({id:one.id})).data,f.bytes.toString('base64'),'a discovered historical version never redirects to the new image');
 assert.equal((await f.agent.readImage!({id:two.id})).data,next.toString('base64'));
 await f.sources.upsert('generated-images',{externalId:'same',revision:'3',observedAt:'2026-09-27T02:00:00Z',kind:'file',layer:'reference',deleted:true});
 await assert.rejects(f.agent.readImage!({id:two.id}),/Image not found/);
 await assert.rejects(f.agent.readImage!({id:one.id}),/Image not found/);
});

test('a bounded answer retains its exact Memory image pin without receiving general query Material access',async t=>{
 const f=await fixture(t),original=await f.upload('generated-bounded-answer');
 const material=await f.materials.publish({id:materialId('generated-images','generated-image-proof'),kind:'mote.file',schemaVersion:2,title:'Generated image proof',origin:{sourceId:'generated-images',externalId:'generated-image-proof'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],blocks:[{id:'original-image',kind:'text',format:'json',text:'Generated host image locator',memberIds:[original.id],locator:{memoryImageOriginal:{captureId:original.id,sha256:sha256(f.bytes)}}}],artifacts:[{key:'image-original',state:'ready',blockIds:['original-image']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const pin=(await f.materials.input(material.ref,['image-original']))!,processingImages=await memoryImageGrants(f.store,[pin]),id=pin.evidenceIds[0],fingerprints={[id]:memoryEvidenceFingerprint((await f.reader.memories.readEvidence([id]))[0])};
 const policy=new EvidenceExposurePolicy([{representation:'material',operation:'expand',allow:false}]);
 const bounded=f.reader.agent({diagnostics:f.diagnostics,allowQueryImages:()=>true,currentOperation:()=> 'query',currentGrantContext:()=>({processingImages}),currentProcessingEvidence:()=>fingerprints,currentMaterialInputs:()=>[pin],exposurePolicy:policy});
 assert.equal((await bounded.evidence({ids:[id]})).length,1,'the image pin also authorizes its exact locator during bounded deletion answer review');
 assert.equal((await bounded.readImage!({id})).data,f.bytes.toString('base64'));
 const ordinary=f.reader.agent({diagnostics:f.diagnostics,allowQueryImages:()=>true,currentOperation:()=> 'query',exposurePolicy:policy});assert.deepEqual(await ordinary.evidence({ids:[id]}),[],'the pin adds no general query permission');
});

test('image attachments require the exact parent declaration and archived link, without exposing other originals',async t=>{
 const f=await fixture(t),image=await f.archived.put({name:'generated.png',mimeType:'image/png',bytes:f.bytes}),foreign=await f.archived.put({name:'foreign.png',mimeType:'image/png',bytes:f.bytes}),text=await f.archived.put({name:'original.md',mimeType:'text/markdown',bytes:Buffer.from('Generated source')});
 const item={externalId:'caption',revision:'1',observedAt:'2026-09-27T01:00:00Z',kind:'message',layer:'original',text:'Generated authored caption',document:{contentRole:'authored',recordedAt:'2026-04-13T13:18:00+08:00',timeBasis:'recorded',attachments:[{id:image.id,name:image.name,mimeType:image.mimeType}]}};
 const parent=await f.sources.upsert('generated-images',item);await f.archived.attach(parent.id,[image.id,foreign.id,text.id]);
 assert.equal((await f.agent.readImage!({id:parent.id,attachmentId:image.id})).data,f.bytes.toString('base64'));
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:foreign.id}),/Image not found/);
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:text.id}),/Image not found/);
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:'https://invalid.test/private.png'}),/Image not found/);
 const unlinked=await f.sources.upsert('generated-images',{...item,externalId:'unlinked'});
 await assert.rejects(f.agent.readImage!({id:unlinked.id,attachmentId:image.id}),/Image not found/);
 await f.store.db.run("DELETE FROM file_control_state WHERE kind='capture_file' AND item_id=$1 AND content_text=$2", [parent.id,image.id]);
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:image.id}),/Image not found/);
 await f.archived.attach(parent.id,[image.id]);await f.store.delete(parent.id);
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:image.id}),/Image not found/);
});

test('archive reads enforce image limits and recheck authorization before returning bytes',async t=>{
 const f=await fixture(t),parent=await f.sources.upsert('generated-images',{externalId:'bounds',revision:'1',observedAt:'2026-09-27T01:00:00Z',kind:'message',layer:'original',text:'Generated bounds',document:{attachments:[]}});
 const attach=async(name:string,mimeType:string,bytes:Buffer)=>{
  const file=await f.archived.put({name,mimeType,bytes}),record=(await f.store.evidence([parent.id]))[0];
  // Fixture mutation simulates an imported declaration; production declarations
  // are immutable source revisions, independently covered above.
  record.provenance!.document!.attachments!.push({id:file.id});await f.store.db.run('UPDATE items SET payload_json=$1 WHERE id=$2', [JSON.stringify(record),parent.id]);await f.archived.attach(parent.id,[file.id]);return file;
 };
 const text=await attach('not-image.txt','text/plain',Buffer.from('Generated'));
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:text.id}),/not a supported image/);
 const fake=await attach('looks-like-image.png','application/octet-stream',Buffer.from('Generated non-image'));
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:fake.id}),/not a supported image/);
 const wrong=await attach('declared-jpeg.jpg','image/jpeg',f.bytes);
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:wrong.id}),/does not match/);
 const large=await attach('large.png','image/png',Buffer.alloc(8*1024*1024+1));
 await assert.rejects(f.agent.readImage!({id:parent.id,attachmentId:large.id}),/size limit/);
 const image=await attach('small.png','image/png',f.bytes);let allowed=true;
 const read=f.store.assets.bytes.bind(f.store.assets);f.store.assets.bytes=async function*(...args:Parameters<typeof read>){yield* read(...args);allowed=false;};
 await assert.rejects(readEvidenceImage(f.store,f.files,f.archived,{id:parent.id,attachmentId:image.id},()=>allowed),/Image not found/);
});

test('imported ZIP image is readable through discovered Material evidence with preserved authored context',async t=>{
 const f=await fixture(t);
 // Stand in for the model's generic import manifest; the archive, record,
 // attachment and evidence readers below remain the real implementations.
 const imports=new ImportStore(f.store,f.archived,f.sources,{prepare:async({workspace,inputPaths})=>{
  const document=inputPaths.find(path=>path.endsWith('/2026-04-13.md'))!,image=inputPaths.find(path=>path.endsWith('/assets/photo.png'))!;
  assert.ok(document&&image);
  writeFileSync(join(workspace,'records.jsonl'),JSON.stringify({item:{externalId:'generated-entry',revision:'1',observedAt:'2026-09-27T01:00:00Z',kind:'file',layer:'original',text:'Generated caption. ![image](assets/photo.png)',document:{recordedAt:'2026-04-13T13:18:00+08:00',timeBasis:'recorded',contentRole:'authored'}},evidencePaths:[document],attachments:[image]})+'\n');
  return {summary:'Generated generic import manifest'};
 }});
 const input=zipSync({'export/2026-04-13.md':strToU8('# 2026-04-13\n\n## 13:18:00\n\nGenerated caption. ![image](assets/photo.png)\n'),'export/assets/photo.png':f.bytes});
 const created=await imports.create({processing:'preview',instruction:'Keep the authored caption, recorded time and image.',files:[{name:'generated.zip',dataBase64:Buffer.from(input).toString('base64')}]});
 const preview=await imports.prepare(created.id);assert.equal(preview.status,'awaiting_confirmation',preview.error);
 const complete=await imports.confirm(created.id);
 assert.equal(complete.status,'completed',complete.error);const parent=(await f.store.evidence(complete.captureIds))[0],attachment=parent.provenance!.document!.attachments![0];
 assert.equal((await f.archived.get(attachment.id!)).mimeType,'application/octet-stream','ZIP metadata has no trusted MIME declaration');
 while(await f.organizers.tick(100));
 const {startBridge}=await import('../../../packages/agent/dist/bridge.js'),scope={question:'Generated image',after:'2026-04-13T00:00:00+08:00',before:'2026-04-14T00:00:00+08:00',deviceId:'mote-import'};
 const bridge=await startBridge(f.agent,scope,12);t.after(()=>bridge.close());
 const call=async(tool:string,args:unknown)=>{const response=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify(args)});assert.equal(response.status,200,await response.clone().text());return response.json();};
 const page=await call('timeline',{}),id=page.data[0].id;assert.notEqual(id,parent.id,'query discovery prefers formal Material evidence');
 const evidence=await call('evidence',{ids:[id]});assert.deepEqual(evidence.data[0].provenance.document,parent.provenance!.document);assert.equal(evidence.data[0].contentAt,new Date(parent.provenance!.document!.recordedAt!).toISOString());
 const image=await call('read_image',{id,attachmentId:attachment.id});assert.equal(image.image.mimeType,'image/png');assert.equal(image.image.data,f.bytes.toString('base64'));assert.equal(image.attachmentId,attachment.id);
 const metadata=await call('read_image',{id,attachmentId:attachment.id,view:'metadata'});assert.equal(metadata.image,undefined);
 const region=await call('read_image',{id,attachmentId:attachment.id,expectedImageSha256:metadata.imageView.original.sha256,region:{x:0,y:0,width:1,height:1}});assert.equal(region.imageView.id,id,'formal source attribution survives raw resolution');assert.equal(region.imageView.original.sha256,sha256(f.bytes));assert.equal(region.imageView.output.width,1);
 const material=(await f.materials.get(materialId(parent.provenance!.sourceId,parent.provenance!.externalId)))!;await f.materials.retire(material.id,{expectedRevision:material.revision});
 await assert.rejects(f.agent.readImage!({id,attachmentId:attachment.id}),/Image not found/);
 assert.equal((await f.agent.readImage!({id:parent.id,attachmentId:attachment.id})).data,f.bytes.toString('base64'),'retiring a derived view does not delete the retained original');
});

test('image regions pin original versions while metadata, history and attachment grants remain current',async t=>{
 const f=await fixture(t),one=await f.upload('regions'),region={x:0,y:0,width:1,height:2};
 const meta=await f.agent.readImage!({id:one.id,view:'metadata'});assert.equal(meta.data,undefined);assert.equal(meta.imageView!.original.sha256,sha256(f.bytes));
 const read={id:one.id,expectedImageSha256:sha256(f.bytes),region};
 const cropped=await f.agent.readImage!(read);assert.deepEqual(cropped.imageView!.region,region);assert.equal(cropped.imageView!.output!.width,1);
 f.setEnabled(false);await assert.rejects(f.agent.readImage!({id:one.id,view:'metadata'}),(error:any)=>error.code==='image_disclosure_disabled'&&error.recovery==='stop');f.setEnabled(true);
 const next=await sharp({create:{width:2,height:2,channels:3,background:'#556677'}}).png().toBuffer(),two=await f.upload('regions','2',next);
 assert.equal((await f.agent.readImage!(read)).data,cropped.data,'a retained explicit history version keeps its own pixels');
 await f.sources.update('generated-images',{enabled:false});
 await assert.rejects(f.agent.readImage!(read),{statusCode:404},'retained history cannot bypass a disabled source');
 await f.sources.update('generated-images',{enabled:true});
 assert.equal((await f.agent.readImage!(read)).data,cropped.data);
 assert.deepEqual(await f.agent.evidence({ids:[one.id]}),[],'allowing an exact historical image read does not grant current text expansion');
 await assert.rejects(f.agent.readImage!({...read,id:two.id}),(error:any)=>error.code==='image_version_changed');
 const image=await f.archived.put({name:'generated.png',mimeType:'image/png',bytes:f.bytes});
 const parent=await f.sources.upsert('generated-images',{externalId:'region-parent',revision:'1',observedAt:'2026-09-27T01:00:00Z',kind:'message',layer:'original',text:'Generated caption',document:{attachments:[{id:image.id}]}});await f.archived.attach(parent.id,[image.id]);
 assert.equal((await f.agent.readImage!({...read,id:parent.id,attachmentId:image.id})).data,cropped.data);
 await f.store.db.run("DELETE FROM file_control_state WHERE kind='capture_file' AND item_id=$1", [parent.id]);await assert.rejects(f.agent.readImage!({...read,id:parent.id,attachmentId:image.id}),/Image not found/);
 await f.sources.upsert('generated-images',{externalId:'regions',revision:'3',observedAt:'2026-09-27T02:00:00Z',kind:'file',layer:'reference',deleted:true});await assert.rejects(f.agent.readImage!(read),/Image not found/);
});

test('original identity is rechecked after image processing even if authority still returns true',async t=>{
 const f=await fixture(t),one=await f.upload('pin');
 const other=await f.upload('replacement','1',await sharp(f.bytes).negate().png().toBuffer());
 const hash=async(id:string)=>(await f.files.version(id)).object_hash;
 const original=await hash(one.id),replacement=await hash(other.id);
 assert.ok(original&&replacement);assert.notEqual(replacement,original);
 let calls=0;
 await assert.rejects(readEvidenceImage(f.store,f.files,f.archived,{id:one.id,view:'metadata'},async ()=>{
  if(++calls===4)await f.store.db.run("UPDATE file_control_state SET content_text=$1 WHERE kind='file_version' AND item_id=$2", [replacement,one.id]);
  return true;
 }));
 await f.store.db.run("UPDATE file_control_state SET content_text=$1 WHERE kind='file_version' AND item_id=$2", [original,one.id]);assert.ok(calls>=4);
});

test('deleted originals and revoked or released snapshot inputs never borrow identical retained pixels',async t=>{
 const f=await fixture(t),retained=await f.upload('independent-retained-original'),hash=sha256(f.bytes);
 await f.sources.register({id:'generated-snapshots',name:'Generated snapshot images',kind:'local-files',deviceId:'generated-snapshot-device',platform:'import',retention:'snapshot'});
 for(const mode of ['revoked','released','deleted'] as const){
  let id:string;
  if(mode==='deleted'){
   id=(await f.upload('deleted-original')).id;
   assert.equal((await f.agent.readImage!({id,view:'metadata'})).imageView!.original.sha256,hash);
   await f.store.delete(id);
  }else{
   const input={sourceId:'generated-snapshots',item:{externalId:mode,revision:'1',kind:'file',layer:'snapshot',text:'',mimeType:'image/png',observedAt:'2026-10-01T00:00:00Z',document:{fileIndex:{version:1,fileId:mode,status:'pending',contentVersion:hash,mode:'index',coverage:'none',parser:'central-pending',totalCharacters:0,offset:0,length:0,maxIndexCharacters:8000,allowRead:true}}},sha256:hash,sizeBytes:f.bytes.length};
   await f.sources.update('generated-snapshots',{retention:'snapshot'});
   const upload=await f.files.begin(input,()=>{});await f.files.part(upload.uploadId,0,f.bytes,()=>{});id=(await f.files.commit(upload.uploadId,()=>{})).id;
   assert.deepEqual(Buffer.concat(await Array.fromAsync(f.files.processingBytes(id))),f.bytes,'a private temporary processing input exists before revocation/release');
   if(mode==='revoked'){await f.sources.update('generated-snapshots',{retention:'reference'});await f.files.sweep();}
   else await f.files.releaseSnapshotInput(id);
   await assert.rejects(async ()=>Buffer.concat(await Array.fromAsync(f.files.processingBytes(id))),{statusCode:410});
   assert.equal((await f.files.detail(id)).hasOriginal,false);
  }
  for(const selection of [{id},{id,view:'metadata' as const},{id,expectedImageSha256:hash,region:{x:0,y:0,width:1,height:1}}]){
   await assert.rejects(f.agent.readImage!(selection),{statusCode:404},mode+' is unavailable, even while another source retains the exact bytes');
  }
  assert.equal((await f.agent.readImage!({id:retained.id})).data,f.bytes.toString('base64'),'independent current ownership stays readable');
 }
});


test('screen processing grants use canonical attribution fingerprints for declarations and corrections',async t=>{
 const f=await fixture(t),id=randomUUID();await f.sources.update('generated-images',{ownerRelation:'owner'});
 await f.store.ingest({id,deviceId:'generated-screen',deviceName:'Generated screen',platform:'android',source:'screen',capturedAt:'2026-10-01T01:00:00Z',durationMs:0,ocrText:'Generated screen text',ocr:{status:'completed'},privacy:{excluded:false,redacted:false,mode:'local'},imageMime:'image/png',imageBase64:f.bytes.toString('base64')});
 const material=await f.materials.publish({id:materialId('generated-images','generated-screen'),kind:'mote.message',schemaVersion:1,title:'Generated screen material',origin:{sourceId:'generated-images',externalId:'generated-screen'},members:[{id,kind:'capture',ref:'capture:'+id}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated screen text',memberIds:[id]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 let pinned=memoryEvidenceFingerprint((await f.reader.memories.readEvidence([id]))[0]);
 const agent=f.reader.agent({diagnostics:f.diagnostics,allowQueryImages:()=>true,currentOperation:()=> 'memory',currentProcessingEvidence:()=>({[id]:pinned})});
 assert.equal((await agent.readImage!({id})).data,f.bytes.toString('base64'),'an owner declaration does not revoke a current processing grant');
 await f.materials.correctContext(material.id,material.revision,'third_party');
 await assert.rejects(agent.readImage!({id}),/Image not found/,'a changed declaration still revokes the old fingerprint');
 pinned=memoryEvidenceFingerprint((await f.reader.memories.readEvidence([id]))[0]);
 assert.equal((await agent.readImage!({id})).data,f.bytes.toString('base64'),'an explicitly refreshed processing grant uses corrected context');
 await f.store.db.run("UPDATE items SET payload_json=jsonb_set(payload_json,'{ocr,status}',to_jsonb('pending'::text)) WHERE id=$1", [id]);
 pinned=memoryEvidenceFingerprint((await f.reader.memories.readEvidence([id]))[0]);await assert.rejects(agent.readImage!({id}),/Image not found/,'a current attribution fingerprint cannot bypass pending OCR');
});
