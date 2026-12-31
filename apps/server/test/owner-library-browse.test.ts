import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import {materialId,type MaterialDraft} from '../src/materials.js';
import {storedCaptureLibraryVersion} from '../src/capture-library-version.js';

async function fixture(t:import('node:test').TestContext,organize=false){
 const dir=mkdtempSync(join(tmpdir(),'mote-owner-browse-')),token='generated-owner-browse-token-123456789';
 const node=await buildApp({path:(dir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}},{backgroundWorker:false});
 // This fixture publishes its own replacement materials. Disable the unselected
 // periodic organizer before any intake, independent of machine/test speed.
 if(!organize)await node.materialOrganizer.close();
 t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+token,'x-mote-ingress-version':'2'};
 const note=async(index:number,at='2026-10-21T01:00:00.000Z')=>{const id=randomUUID(),text='Generated note '+index+' literal searchable body';const response=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-note-device',deviceName:'Generated note device',platform:'import',capturedAt:at,text,metadata:{version:1,observedAt:at,ownerDescription:'PRIVATE DESCRIPTION must never become a browse preview'}}});assert.equal(response.statusCode,201,response.body);return {id,text,at};};
 const read=async(query:Record<string,string>={},status=200,auth=headers)=>{const response=await node.app.inject({url:'/api/library/browse?'+new URLSearchParams(query),headers:auth});assert.equal(response.statusCode,status,response.body);return response.json();};
 await node.sources.register({id:'generated-source',name:'Generated source',kind:'custom',deviceId:'generated-material-device',platform:'import'});
 const material=async (id:string,original:{id:string;text:string;at:string},extra:Partial<MaterialDraft>={},options:Parameters<typeof node.materials.publish>[1]={})=>await node.materials.publish({id:materialId('generated-source',id),kind:'mote.note',schemaVersion:1,title:'Generated material '+id,origin:{sourceId:'generated-source',externalId:id,firstAt:original.at,lastAt:original.at,deviceId:'generated-material-device'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id,revision:await storedCaptureLibraryVersion(node.store,original.id)}],blocks:[{id:'body',kind:'text',format:'plain',text:original.text,memberIds:[original.id]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},...extra},options);
 const sourcePage=async(cursor?:string,limit=1,status=200)=>{
  const response=await node.app.inject({method:'POST',url:'/api/library/source-view',headers,payload:{
   after:'2026-10-01T00:00:00Z',before:'2026-11-01T00:00:00Z',stream:'materials',limit,cursor,
  }});
  assert.equal(response.statusCode,status,response.body);
  return response.json();
 };
 return {node,headers,note,read,material,sourcePage};
}

test('one authored note has one search result after organization and keeps its original in Notes',async t=>{
 const f=await fixture(t,true),note=await f.note(42);
 await f.node.materialOrganizer.tick();
 await f.node.materials.index!.tick();
 const search={query:note.text};
 const page=await f.read(search);
 assert.deepEqual(page.items.map((item:any)=>item.entryType),['material']);
 assert.equal(page.items[0].material.origin.externalId,note.id);
 assert.deepEqual((await f.read({...search,origin:'notes'})).items.map((item:any)=>item.ref),['capture:'+note.id]);
 const another=await f.note(42);
 await f.node.materialOrganizer.tick();
 await f.node.materials.index!.tick();
 const first=await f.read({...search,limit:'1'});
 assert.ok(first.nextCursor);
 const second=await f.read({...search,limit:'1',cursor:first.nextCursor});
 assert.equal(second.nextCursor,null);
 const home=await f.sourcePage();
 assert.ok(home.nextCursor);
 const more=await f.sourcePage(home.nextCursor);
 assert.equal(more.nextCursor,null);
 const materials=[...home.items,...more.items];
 assert.equal(materials.length,2);
 const result=await f.node.app.inject({url:'/api/context/search?'+new URLSearchParams({...search,source:'note'}),headers:f.headers});
 assert.equal(result.statusCode,200);
 assert.deepEqual(result.json().items.map((hit:any)=>hit.id).sort(),[note.id,another.id].sort());
 for(const page of [first,second]){
  const item=page.items[0],id=item.material.origin.externalId;
  const raw=await f.node.app.inject({url:'/api/capture-browser/'+id,headers:f.headers});
  assert.equal(raw.statusCode,200);
  const {deviceId,libraryVersion}=raw.json();
  assert.deepEqual(item.noteOriginal,{id,deviceId,libraryVersion});
  assert.deepEqual(materials.find(m=>m.ref===item.ref)?.noteOriginal,item.noteOriginal);
  assert.equal(libraryVersion,await storedCaptureLibraryVersion(f.node.store,id));
 }
 assert.deepEqual([first,second].map(p=>p.items[0].material.origin.externalId).sort(),[note.id,another.id].sort());
});

test('withdrawing one organized twin withdraws only its proof on both owner paths',async t=>{
 const f=await fixture(t,true),first=await f.note(7),second=await f.note(7);
 await f.node.materialOrganizer.tick();
 const before=await f.sourcePage(undefined,20);
 assert.deepEqual(before.items.map((m:any)=>m.noteOriginal?.id).sort(),[first.id,second.id].sort());
 const deleted=await f.node.app.inject({method:'DELETE',url:'/api/notes/'+first.id,headers:f.headers});
 assert.equal(deleted.statusCode,200);
 for(const page of [await f.sourcePage(undefined,20),await f.read()]){
  assert.deepEqual(page.items.map((m:any)=>m.noteOriginal?.id),[second.id]);
  assert.doesNotMatch(JSON.stringify(page),new RegExp(first.id));
 }
});

test('real note intake appears immediately among existing materials with one complete chronological cursor',async t=>{
 const f=await fixture(t),originals=[];for(let i=0;i<29;i++)originals.push(await f.note(i,new Date(Date.parse('2026-10-21T01:00:00Z')+Math.floor(i/3)*60000).toISOString()));
 const pinned=await f.material('exact',originals[0]),partial=await f.material('partial',originals[1],{coverage:{state:'partial'}}),summary=await f.material('summary',originals[2],{fidelity:{state:'summary-only'}});
 // Grouping and unpinned projections cannot replace the actual original note.
 const grouped=await f.material('group',originals[3],{members:[{id:originals[3].id,kind:'capture',ref:'capture:'+originals[3].id},{id:originals[4].id,kind:'capture',ref:'capture:'+originals[4].id}]}),unpinned=await f.material('unpinned',originals[5],{members:[{id:originals[5].id,kind:'capture',ref:'capture:'+originals[5].id}]});
 const seen:any[]=[];let cursor:string|undefined;do{const page=await f.read({limit:'7',...(cursor?{cursor}:{})});assert.ok(page.items.length<=7);seen.push(...page.items);cursor=page.nextCursor??undefined;}while(cursor);
 assert.equal(seen.length,33);assert.equal(new Set(seen.map(item=>item.ref)).size,33);assert.deepEqual(seen.map(item=>[item.contentAt,item.ref]),[...seen].sort((a,b)=>b.contentAt.localeCompare(a.contentAt)||b.ref.localeCompare(a.ref)).map(item=>[item.contentAt,item.ref]));
 assert.equal(seen.some(item=>item.ref==='capture:'+originals[0].id),false);assert.ok(seen.some(item=>item.ref===pinned.ref));for(const value of [partial,summary,grouped,unpinned])assert.ok(seen.some(item=>item.ref===value.ref));for(const i of [1,2,3,4,5])assert.ok(seen.some(item=>item.ref==='capture:'+originals[i].id));
 const home=await f.sourcePage(undefined,20);
 assert.equal(home.items.length,5);
 assert.deepEqual(home.items.filter((m:any)=>m.noteOriginal).map((m:any)=>m.noteOriginal.id),[originals[0].id]);
 assert.deepEqual(seen.filter(item=>item.noteOriginal).map(item=>item.noteOriginal.id),[originals[0].id]);
 assert.ok((await f.read({deviceId:'generated-material-device'})).items.every((item:any)=>!item.noteOriginal));
 const original=seen.find(item=>item.ref==='capture:'+originals[28].id);assert.equal(original.entryType,'capture');assert.equal(original.capture.textPreview,originals[28].text);assert.equal(original.revision,await storedCaptureLibraryVersion(f.node.store,originals[28].id));assert.doesNotMatch(JSON.stringify(seen),/PRIVATE DESCRIPTION/);
 const detail=await f.node.app.inject({url:'/api/capture-browser/'+originals[28].id,headers:f.headers});assert.equal(detail.statusCode,200);assert.equal(detail.json().ocrText,originals[28].text);
 assert.deepEqual((await f.read({query:'PRIVATE DESCRIPTION'})).items,[]);assert.equal((await f.read({type:'note',limit:'100'})).items.length,33);assert.deepEqual((await f.read({type:'image'})).items,[]);assert.equal((await f.read({origin:'notes',limit:'100'})).items.length,29);assert.ok((await f.read({sourceId:'generated-source',limit:'100'})).items.every((item:any)=>item.entryType==='material'));assert.ok((await f.read({deviceId:'generated-note-device',limit:'100'})).items.every((item:any)=>item.entryType==='capture'));
 // The distinct Material-only route still exposes only its five real materials.
 const catalog=await f.node.app.inject({url:'/api/library/catalog?limit=100',headers:f.headers});assert.equal(catalog.json().items.length,5);assert.ok(catalog.json().items.every((item:any)=>item.ref.startsWith('material:')));
});

test('browse privacy and deletion boundaries invalidate cursors and non-owner credentials stay denied',async t=>{
 const f=await fixture(t),first=await f.note(1),second=await f.note(2),page=await f.read({limit:'1'});assert.ok(page.nextCursor);
 await f.read({limit:'1',type:'note',cursor:page.nextCursor},409);await f.read({limit:'1',cursor:page.nextCursor+'tampered'},400);await f.read({limit:'1',origin:'notes',sourceId:'generated-source'},400);
 const removed=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+first.id,headers:f.headers});assert.equal(removed.statusCode,200);await f.read({limit:'1',cursor:page.nextCursor},409);assert.equal((await f.read({limit:'100'})).items.some((item:any)=>item.ref==='capture:'+first.id),false);assert.equal((await f.node.app.inject({url:'/api/capture-browser/'+first.id,headers:f.headers})).statusCode,404);
 // Actual retention erasure uses the existing store boundary. It cannot be
 // reconstructed from an old browse page, original version, or cursor.
 await f.node.store.prune('2026-10-22T00:00:00.000Z');assert.equal((await f.read()).items.length,0);assert.equal((await f.node.app.inject({url:'/api/capture-browser/'+second.id,headers:f.headers})).statusCode,404);
 const note=await f.note(3);const material=await f.material('current',note);const before=await f.read({limit:'1'});await f.node.materials.retire(material.id,{expectedRevision:material.revision});if(before.nextCursor)await f.read({limit:'1',cursor:before.nextCursor},409);assert.ok((await f.read()).items.some((item:any)=>item.ref==='capture:'+note.id));
 assert.equal((await f.node.app.inject('/api/library/browse')).statusCode,401);
 const invitation=await f.node.app.inject({method:'POST',url:'/api/connections/collector-invitations',headers:f.headers,payload:{serverUrl:'https://generated.invalid',label:'Generated collector'}});const redeemed=await f.node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.json().invitation.code,deviceId:'generated-collector',deviceName:'Generated collector',platform:'android'}});await f.read({},403,{...f.headers,authorization:'Bearer '+redeemed.json().token});
 const readOnly=await f.node.connections.mintMcp({serverUrl:'https://generated.invalid',label:'Generated Agent',access:'read'},{directory:join(f.node.store.directory,'connectors'),mcpEnabled:true});const credential=Object.values(readOnly.config.mcpServers)[0].headers.Authorization;await f.read({},403,{...f.headers,authorization:credential});
});

test('browse source ordering normalizes ISO offsets and equivalent millisecond timestamps through multiple pages',async t=>{
 const f=await fixture(t);const instants=['2026-10-29T08:00:00+08:00','2026-10-29T01:00:00Z','2026-10-29T01:00:00.000Z','2026-10-28T18:00:00-07:00','2026-10-29T09:00:00.001+08:00'];
 const expected:any[]=[];
 for(let index=0;index<instants.length;index++){const original=await f.note(index,instants[index]);expected.push({ref:'capture:'+original.id,contentAt:new Date(instants[index]).toISOString()});const material=await f.material('offset-'+index,original,{members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],origin:{sourceId:'generated-source',externalId:'offset-'+index,firstAt:instants[index],lastAt:instants[index]}});expected.push({ref:material.ref,contentAt:new Date(instants[index]).toISOString()});}
 const seen:any[]=[];let cursor:string|undefined;do{const page=await f.read({limit:'2',...(cursor?{cursor}:{})});seen.push(...page.items.map(({ref,contentAt}:any)=>({ref,contentAt})));cursor=page.nextCursor??undefined;}while(cursor);
 assert.deepEqual(seen,expected.sort((a,b)=>b.contentAt.localeCompare(a.contentAt)||b.ref.localeCompare(a.ref)));assert.equal(new Set(seen.map(item=>item.ref)).size,10);
 const bounded=await f.read({after:'2026-10-29T08:30:00+08:00',before:'2026-10-29T09:00:00.001+08:00',limit:'100'});assert.equal(bounded.items.length,6);assert.ok(bounded.items.every((item:any)=>item.contentAt==='2026-10-29T01:00:00.000Z'));
});

function observeBrowse(f:Awaited<ReturnType<typeof fixture>>){
 const reads={preflight:0,exact:0,exactShapes:new Set<string>(),feed:0,feedShapes:new Set<string>(),perItemVisibility:0,facets:0},db=f.node.store.db,query=db.query.bind(db),list=f.node.materials.list.bind(f.node.materials),catalog=f.node.materials.catalog.facets.bind(f.node.materials.catalog);
 // Both queries reference member_count and m.target_id. The feed applies a
 // correlated visibility predicate inside its ordered Material page. Only
 // noteReplacements selects capture refs, source revisions and anchor pins.
 db.query=async <T>(sql:string,params?:readonly unknown[],name?:string)=>{
  const result=await query<T>(sql,params,name);
  const statement=sql.replace(/\s+/g,' ').toLowerCase();
  const pins=statement.includes('as material_revision')&&statement.includes('m.target_id as ref')&&statement.includes('as anchor');
  if(statement.includes("'mote.browser-conversation'")&&statement.includes('as sort_at')){
   assert.ok(!pins&&statement.includes('as manifest')&&statement.includes('order by'));
   const limit=/\blimit \$(\d+)\s*$/.exec(statement);
   assert.ok(limit,'The feed must end in a bounded page query');
   const bound=params?.[Number(limit[1])-1];
   assert.ok(typeof bound==='number'&&bound<=101&&result.rows.length<=bound);
   for(const row of result.rows)assert.ok(row&&typeof row==='object'&&'manifest' in row&&'sort_at' in row&&!('material_revision' in row));
   reads.feed++;
   reads.feedShapes.add(sql);
  }else if(pins||statement.includes('member_count')&&statement.includes('m.target_id')){
   if(pins&&statement.includes("'mote.note'")&&/m\.target_id\s*=\s*any\(\$1::text\[\]\)/.test(statement)){
    assert.ok(Array.isArray(params?.[0])&&Array.isArray(params[1])&&params[0].length+params[1].length<=100);
    for(const row of result.rows)assert.ok(row&&typeof row==='object'&&'material_revision' in row&&'ref' in row&&'revision' in row&&'anchor' in row);
    reads.preflight++;
   }else reads.exact++;
   if(result.rows.length)reads.exactShapes.add(sql);
  }
  return result;
 };
 f.node.materials.list=async args=>{if(args?.id)reads.perItemVisibility++;return await list(args);};
 f.node.materials.catalog.facets=async (...args)=>{reads.facets++;return await catalog(...args);};
 return reads;
}

test('400 unrepresented notes use batch-bounded preflight without per-note replacement queries',async t=>{
 const f=await fixture(t);for(let i=0;i<400;i++)await f.note(i);
 const reads=observeBrowse(f),page=await f.read({limit:'100'});assert.equal(page.items.length,100);assert.ok(page.items.every((item:any)=>item.entryType==='capture'));
 assert.equal(reads.exact,0,'No candidate has a possible replacement');assert.equal(reads.exactShapes.size,0,'No exact replacement pins fetched');assert.equal(reads.preflight,2,'101 candidates come from two batches of at most100');assert.equal(reads.perItemVisibility,0);
 assert.equal(reads.feed,1,'One bounded material page even when there are no replacements');
});

test('400 notes with 390 exact replacements retain every entry, order, revision, cursor and facet with a single batched replacement query shape',async t=>{
 const f=await fixture(t),expected:{ref:string;contentAt:string}[]=[];
 for(let i=0;i<400;i++){const at=new Date(Date.parse('2026-10-21T01:00:00Z')+Math.floor(i/3)*60000).toISOString(),original=await f.note(i,at);expected.push({ref:i<390?(await f.material('exact-'+i,original)).ref:'capture:'+original.id,contentAt:at});}
 await f.node.materialOrganizer.tick(200); // Exercise a delayed background pump before the first read.
 expected.sort((a,b)=>b.contentAt.localeCompare(a.contentAt)||b.ref.localeCompare(a.ref));const reads=observeBrowse(f),first=await f.read({limit:'100'});
 assert.deepEqual(await f.read({limit:'100'}),first,'A cache hit preserves the complete first page including its signed cursor');
 const seen:any[]=[];let page=first;do{seen.push(...page.items.map(({ref,contentAt}:any)=>({ref,contentAt})));assert.equal(page.revision,first.revision);assert.deepEqual(page.types,first.types);assert.deepEqual(page.sources,first.sources);assert.equal(page.sourcesTruncated,first.sourcesTruncated);if(!page.nextCursor)break;page=await f.read({limit:'100',cursor:page.nextCursor});}while(true);
 assert.deepEqual(seen,expected);assert.equal(new Set(seen.map(item=>item.ref)).size,400);assert.equal(reads.exactShapes.size,1);assert.equal(reads.exact,0);assert.ok(reads.perItemVisibility>=390,'Every possible exact replacement still checks live visibility');assert.equal(reads.facets,1);
 assert.equal(reads.feed,5,'One feed statement per page, including the repeated first page');
 assert.equal(reads.feedShapes.size,2,'Initial and keyset pages only');
 assert.ok(reads.preflight<=2*4+3,'Four capture batches per initial read, then at most one material batch per remaining page');
});

test('version mismatches, duplicate members and query-invisible replacements never hide an original note',async t=>{
 const f=await fixture(t),mismatch=await f.note(1),duplicate=await f.note(2),invisible=await f.note(3),hidden=await f.note(4);
 await f.material('mismatch',mismatch,{members:[{id:mismatch.id,kind:'capture',ref:'capture:'+mismatch.id,revision:'generated-wrong-version'}]});
 await f.material('duplicate',duplicate,{members:[{id:duplicate.id,kind:'capture',ref:'capture:'+duplicate.id,revision:await storedCaptureLibraryVersion(f.node.store,duplicate.id)},{id:'same-original-again',kind:'capture',ref:'capture:'+duplicate.id,revision:await storedCaptureLibraryVersion(f.node.store,duplicate.id)}]});
 await f.material('different-device',invisible);
 const protectedMaterial=await f.material('redacted',hidden);await f.node.materials.redactUntilRebuilt(protectedMaterial.id);
 const all=await f.read({limit:'100'});for(const original of [mismatch,duplicate,hidden])assert.ok(all.items.some((item:any)=>item.ref==='capture:'+original.id));
 assert.deepEqual(all.items.filter((item:any)=>item.noteOriginal).map((item:any)=>item.noteOriginal.id),[invisible.id]);
 const home=await f.sourcePage(undefined,20);
 assert.deepEqual(home.items.filter((m:any)=>m.noteOriginal).map((m:any)=>m.noteOriginal.id),[invisible.id]);
 const device=await f.read({deviceId:'generated-note-device',limit:'100'});assert.ok(device.items.some((item:any)=>item.ref==='capture:'+invisible.id));assert.ok(device.items.every((item:any)=>item.entryType==='capture'));
});

test('facets reuse only live generation, source names, registry and owner credentials while authorization stays current',async t=>{
 const f=await fixture(t),original=await f.note(1),material=await f.material('facets',original),reads=observeBrowse(f),catalog=f.node.materials.catalog;
 const first=await f.read();assert.equal(reads.facets,1);assert.deepEqual(await f.read(),first);assert.equal(reads.facets,1);
 const added=await f.material('new-facet',await f.note(2));assert.equal((await f.read()).sources[0].count,2);assert.equal(reads.facets,2);
 await f.node.materials.retire(added.id,{expectedRevision:added.revision});assert.equal((await f.read()).sources[0].count,1);assert.equal(reads.facets,3);
 const generation=await catalog.generation();await f.node.sources.update('generated-source',{name:'Renamed generated source'});assert.equal(await catalog.generation(),generation,'Source labels are outside material generation');
 assert.equal((await f.read()).sources.find((source:any)=>source.id==='generated-source').label,'Renamed generated source');assert.equal(reads.facets,4);
 const dispose=catalog.registry.register({id:'generated.extra-type',kind:'generated.extra-kind',schemaVersion:1,label:'Generated extra type'});assert.ok((await f.read()).types.some((type:any)=>type.id==='generated.extra-type'));assert.equal(reads.facets,5);
 dispose();assert.equal((await f.read()).types.some((type:any)=>type.id==='generated.extra-type'),false);assert.equal(reads.facets,6);
 await f.node.materials.redactUntilRebuilt(material.id);const protectedPage=await f.read();assert.deepEqual(protectedPage.sources,[]);assert.ok(protectedPage.items.some((item:any)=>item.ref==='capture:'+original.id));assert.equal(reads.facets,7);
 const replacement=await f.material('facets',original,{title:'Generated rebuilt material'},{expectedRevision:material.revision});assert.equal((await f.read()).sources[0].count,1);assert.equal(reads.facets,8);
 await f.node.materials.retire(replacement.id,{expectedRevision:replacement.revision});assert.deepEqual((await f.read()).sources,[]);assert.equal(reads.facets,9);
 const removed=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+original.id,headers:f.headers});assert.equal(removed.statusCode,200);assert.equal((await f.read()).items.some((item:any)=>item.ref==='capture:'+original.id),false);assert.equal(reads.facets,10);
 const invitation=await f.node.app.inject({method:'POST',url:'/api/connections/invitations',headers:f.headers,payload:{serverUrl:'https://generated.invalid',label:'Generated second owner device'}});assert.equal(invitation.statusCode,200,invitation.body);
 const redeemed=await f.node.app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.json().invitation.code,deviceId:'generated-second-owner',deviceName:'Generated owner',platform:'android'}});assert.equal(redeemed.statusCode,200,redeemed.body);
 const paired=redeemed.json(),auth={...f.headers,authorization:'Bearer '+paired.token};await f.read({},200,auth);assert.equal(reads.facets,11,'A different owner credential cannot reuse the cached identity');
 const revoked=await f.node.app.inject({method:'DELETE',url:'/api/connections/'+paired.credentialId,headers:f.headers});assert.equal(revoked.statusCode,200);await f.read({},401,auth);assert.equal(reads.facets,11,'Revoked credentials fail before a cached projection is read');
});

test('browse includes inline material excerpts and file thumbnail metadata without leaking private descriptions or deleted files',async t=>{
 const f=await fixture(t),original=await f.note(1);
 const noteMaterial=await f.material('inline-note',original,{blocks:[{id:'body',kind:'text',format:'plain',text:'Visible plain excerpt body',memberIds:[original.id]},{id:'meta',kind:'text',format:'json',text:'{"secret":"METADATA_MUST_NOT_APPEAR"}',memberIds:[original.id]}]});
 const sourceRes=await f.node.app.inject({method:'POST',url:'/api/sources',headers:f.headers,payload:{id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'generated-file-device',platform:'android',retention:'archive'}});
 assert.equal(sourceRes.statusCode,200,sourceRes.body);
 const {default:sharp}=await import('sharp'),{sha256}=await import('../src/evidence-store.js');
 const png=await sharp({create:{width:64,height:48,channels:3,background:{r:10,g:90,b:180}}}).png().toBuffer();
 const uploadStart=await f.node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers:f.headers,payload:{sourceId:'generated-files',previousRevision:null,item:{externalId:'content://generated/inline.png',revision:'v1',observedAt:'2026-10-21T02:00:00Z',title:'inline.png',kind:'file',layer:'original',text:'',mimeType:'image/png',deleted:false},relativePath:'inline.png',sizeBytes:png.length,sha256:sha256(png)}});
 assert.equal(uploadStart.statusCode,200,uploadStart.body);
 const uploadSession=uploadStart.json();
 assert.equal((await f.node.app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${uploadSession.uploadId}/parts/0`,headers:{...f.headers,'content-type':'application/octet-stream'},payload:png})).statusCode,200);
 const committed=await f.node.app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${uploadSession.uploadId}/commit`,headers:f.headers,payload:{}});
 assert.equal(committed.statusCode,200,committed.body);
 const fileCaptureId=committed.json().id;
 const fileMaterial=await f.node.materials.publish({
  id:materialId('generated-files','content://generated/inline.png'),
  kind:'mote.file',
  schemaVersion:2,
  title:'inline.png',
  origin:{sourceId:'generated-files',externalId:'content://generated/inline.png',firstAt:'2026-10-21T02:00:00Z',lastAt:'2026-10-21T02:00:00Z',deviceId:'generated-file-device'},
  members:[{id:fileCaptureId,kind:'capture',ref:'capture:'+fileCaptureId}],
  blocks:[{id:'image:original',kind:'text',format:'json',text:'{"captureId":"'+fileCaptureId+'"}',memberIds:[fileCaptureId],locator:{memoryImageOriginal:{captureId:fileCaptureId}}},{id:'caption',kind:'text',format:'plain',text:'Inline file caption excerpt',memberIds:[fileCaptureId]}],
  coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 });

 const page=await f.read({limit:'20'});
 const noteEntry=page.items.find((entry:any)=>entry.ref===noteMaterial.ref);
 assert.ok(noteEntry?.preview);
 assert.equal(noteEntry.preview.excerpt,'Visible plain excerpt body\n');
 assert.doesNotMatch(JSON.stringify(noteEntry.preview),/METADATA_MUST_NOT_APPEAR|PRIVATE DESCRIPTION/);

 const fileEntry=page.items.find((entry:any)=>entry.ref===fileMaterial.ref);
 assert.ok(fileEntry?.preview);
 assert.equal(fileEntry.preview.sourceExcerpt,'Inline file caption excerpt');
 assert.deepEqual(fileEntry.preview.file,{captureId:fileCaptureId,hasOriginal:true,mimeType:'image/png'});

 assert.equal((await f.node.app.inject({method:'DELETE',url:`/api/files/${fileCaptureId}`,headers:f.headers})).statusCode,200);
 const afterDelete=await f.read({limit:'20'});
 const deletedFileEntry=afterDelete.items.find((entry:any)=>entry.ref===fileMaterial.ref);
 if(deletedFileEntry?.preview)assert.equal(deletedFileEntry.preview.file,null);
});

test('browsePreviews filters material blocks by requested revision in SQL instead of loading historical revisions',async t=>{
 const f=await fixture(t),original=await f.note(1);
 const id=materialId('generated-source','multi-rev-file');
 let current=await f.node.materials.publish({
  id,kind:'mote.file',schemaVersion:2,title:'multi-rev.txt',
  origin:{sourceId:'generated-source',externalId:'multi-rev-file',firstAt:'2026-10-21T02:00:00Z',lastAt:'2026-10-21T02:00:00Z'},
  members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
  blocks:[{id:'b1',kind:'text',format:'plain',text:'Historical revision 1 payload',memberIds:[original.id]}],
  coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 });
 for(let rev=2;rev<=6;rev++){
  current=await f.node.materials.publish({
   id,kind:'mote.file',schemaVersion:2,title:'multi-rev.txt',
   origin:{sourceId:'generated-source',externalId:'multi-rev-file',firstAt:'2026-10-21T02:00:00Z',lastAt:'2026-10-21T02:00:00Z'},
   members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
   blocks:[{id:`b${rev}`,kind:'text',format:'plain',text:`Revision ${rev} payload`,memberIds:[original.id]}],
   coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  },{expectedRevision:current.revision});
 }
 const all=f.node.store.db.all.bind(f.node.store.db);
 const returnedBlockRows:Array<{revision:string}>=[];
 const spy=t.mock.method(f.node.store.db,'all',async(...args:Parameters<typeof all>)=>{
  const rows=await all(...args),sql=args[0];
  if(sql.includes('FROM req')&&sql.includes("kind='material_block'"))returnedBlockRows.push(...rows as Array<{revision:string}>);
  return rows;
 });
 try{
  const previews=await f.node.materials.browsePreviews([current],blocks=>blocks[0]?.text);
  assert.equal(previews.get(current.ref)?.sourceExcerpt,'Revision 6 payload');
  assert.equal(returnedBlockRows.length,1,'SQL query must load only the requested revision block row');
  assert.equal(returnedBlockRows[0]?.revision,current.revision);
 }finally{spy.mock.restore();}

 // Large plain-text blocks must stay bounded in SQL (never loading megabytes for a 240-char excerpt),
 // and oversized structured JSON blocks must omit sourceExcerpt so Web falls back lazily.
 const hugePlain=await f.node.materials.publish({
  id:materialId('generated-source','huge-plain-file'),kind:'mote.file',schemaVersion:2,title:'huge.txt',
  origin:{sourceId:'generated-source',externalId:'huge-plain-file',firstAt:'2026-10-21T03:00:00Z',lastAt:'2026-10-21T03:00:00Z'},
  members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
  blocks:Array.from({length:16},(_,idx)=>({id:`chunk-${idx}`,kind:'text' as const,format:'plain',text:`Chunk ${idx}: `+'A'.repeat(40_000),memberIds:[original.id]})),
  coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 });
 const hugeJson=await f.node.materials.publish({
  id:materialId('generated-source','huge-json-file'),kind:'mote.file',schemaVersion:2,title:'huge.json',
  origin:{sourceId:'generated-source',externalId:'huge-json-file',firstAt:'2026-10-21T03:01:00Z',lastAt:'2026-10-21T03:01:00Z'},
  members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
  blocks:[{id:'speech-0',kind:'text',format:'speech-text',text:JSON.stringify({text:'Speech '.repeat(1200)}),memberIds:[original.id]}],
  coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
 });
 let totalPayloadChars=0;
 const payloadSpy=t.mock.method(f.node.store.db,'all',async(...args:Parameters<typeof all>)=>{
  const rows=await all(...args),sql=args[0];
  if(sql.includes('ranked')&&sql.includes("kind='material_payload'")){
   for(const row of rows as Array<{payload:string|null}>)totalPayloadChars+=row.payload?.length??0;
  }
  return rows;
 });
 try{
  const {sourceMaterialFileExcerpt}=await import('../src/source-material-view.js');
  const previews=await f.node.materials.browsePreviews([hugePlain,hugeJson],sourceMaterialFileExcerpt);
  assert.equal(previews.get(hugePlain.ref)?.sourceExcerpt?.length,240);
  assert.match(previews.get(hugePlain.ref)!.sourceExcerpt!,/^Chunk 0: A+$/);
  assert.equal(previews.get(hugeJson.ref)?.sourceExcerpt,undefined,'oversized structured JSON must defer to lazy /source-view');
  assert.ok(totalPayloadChars>=240&&totalPayloadChars<=1024,`expected bounded SQL payload <= 1024 chars, got ${totalPayloadChars}`);
 }finally{payloadSpy.mock.restore();}
});
