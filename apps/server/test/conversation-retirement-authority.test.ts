import {rejectPgWrites} from './fixtures/pg-writer.js';
import {createBackup,restoreBackup} from '../../../scripts/vault-backup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {Conversations} from '../src/conversations.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {materialId} from '../src/materials.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {runQuery} from './helpers/query-run.js';

const token='generated-retirement-owner',headers={authorization:`Bearer ${token}`};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}});
async function fixture(t:import('node:test').TestContext){
 const dir=await mkdtemp(join(tmpdir(),'mote-retired-authority-')),seen:QueryInput[]=[];let outputIds:string[]=[];
 const node=await buildApp(config(dir),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{seen.push(input);return {answer:'GENERATED SAVED ANSWER',citations:outputIds.map(id=>({id,capturedAt:'2026-10-01T00:00:00Z',appName:'Generated source',excerpt:'GENERATED SAVED EXCERPT'})),trace:[{tool:'evidence',arguments:{ids:outputIds,offset:0,length:20,query:'GENERATED PRIVATE TOOL QUERY',ownerDescription:'GENERATED PRIVATE TOOL DECLARATION'},count:outputIds.length}],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids:outputIds}};}}});
 t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
 const add=async()=>{const id=randomUUID();await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'GENERATED ORIGINAL BODY'});return id;};
 const query=(payload:Record<string,unknown>)=>runQuery(node.app,headers,payload);
 return {node,seen,add,query,ids:(ids:string[])=>{outputIds=ids;}};
}

test('strict selected history preserves its scope after partial and complete ordinary deletion without fresh discovery',async t=>{
 const {node,seen,add,query,ids}=await fixture(t),a=await add(),b=await add();ids([a,b]);
 const first=await query({question:'Generated selected question',evidenceIds:[a,b]});assert.equal(first.run?.status,'completed',JSON.stringify(first.run));const conversationId=first.result!.conversationId;
 await node.store.delete(a);ids([b]);
 const partial=await query({question:'Continue with the old selection',conversationId});assert.equal(partial.run?.status,'completed',JSON.stringify(partial.run));
 assert.deepEqual(seen.at(-1)!.evidenceIds,[b]);assert.deepEqual(seen.at(-1)!.historicalSelection,{evidenceIds:[a,b]});assert.match(JSON.stringify(seen.at(-1)!.conversation),/GENERATED SAVED ANSWER/);
 assert.deepEqual((await node.conversations.get(conversationId)).scope.evidenceIds,[a,b]);
 await node.store.delete(b);ids([]);
 const complete=await query({question:'Explain the saved answer without originals',conversationId});assert.equal(complete.run?.status,'completed',JSON.stringify(complete.run));
 const input=seen.at(-1)!;assert.deepEqual(input.evidenceIds,[]);assert.equal(input.hostRetrieval,'none');assert.deepEqual(input.openingMemories,[]);assert.deepEqual(input.historicalSelection,{evidenceIds:[a,b]});
 assert.deepEqual((await node.conversations.get(conversationId)).scope.evidenceIds,[a,b]);
 for(const id of [a,b])assert.equal((await node.app.inject({url:`/api/conversations/${conversationId}/references/${id}`,headers})).json().available,false);
 const count=seen.length,missing=randomUUID();
 const unknown=await query({question:'Unknown identity is not retirement proof',conversationId,evidenceIds:[a,b,missing]});assert.equal(unknown.run?.status,'failed',JSON.stringify(unknown.run));assert.equal(seen.length,count);
 const outside=await query({question:'Another conversation cannot borrow the receipt',evidenceIds:[a]});assert.equal(outside.run?.status,'failed',JSON.stringify(outside.run));assert.equal(seen.length,count);
 await node.store.invalidateConversationAnswers([b],true);
 const forgotten=await query({question:'Explicit forget is not ordinary retirement',conversationId});assert.equal(forgotten.run?.status,'failed',JSON.stringify(forgotten.run));assert.equal(seen.length,count);
 const expanded=await query({question:'Owner explicitly clears the scope',conversationId,evidenceIds:null});assert.equal(expanded.run?.status,'completed',JSON.stringify(expanded.run));assert.equal(seen.at(-1)!.evidenceIds,undefined);assert.doesNotMatch(JSON.stringify(seen.at(-1)!.conversation),/GENERATED SAVED ANSWER/);
});

test('ordinary receipts are transactional, exact to turn and run, body-free, and survive PostgreSQL dump and restore',async t=>{
 const {node,add,query,ids}=await fixture(t),id=await add();ids([id]);
 const first=await query({question:'Generated receipt question'});assert.equal(first.run?.status,'completed',JSON.stringify(first.run));const conversationId=first.result!.conversationId,db=node.store.db,conversations=node.conversations;
 const before=await conversations.get(conversationId);const restore=await rejectPgWrites(node.store,'items','DELETE');
 await assert.rejects(async ()=>await node.store.delete(id),/Generated PostgreSQL write failure/);assert.deepEqual(await conversations.get(conversationId),before);assert.equal((await db.get('SELECT count(*) n FROM conversation_retired_roots'))!.n,0);
 await restore();await node.store.delete(id);await node.store.delete(id);
 assert.equal((await db.get('SELECT count(*) n FROM conversation_retired_roots'))!.n,1);assert.equal((await db.get('SELECT count(*) n FROM conversation_retired_turn_roots'))!.n,1);
 const saved=await conversations.get(conversationId),snapshot=conversations.historyContext(saved);assert.deepEqual([...await conversations.assertHistoryContext(snapshot)],[id]);
 assert.match(JSON.stringify(saved),/GENERATED SAVED ANSWER.*GENERATED SAVED EXCERPT/);assert.doesNotMatch(JSON.stringify(saved),/GENERATED PRIVATE TOOL/);
 assert.deepEqual(saved.turns[0].result!.trace,[{tool:'evidence',arguments:{ids:[id],offset:0,length:20},count:1}]);
 assert.doesNotMatch(JSON.stringify(await db.all('SELECT * FROM conversation_retired_roots')),/GENERATED ORIGINAL BODY|GENERATED SAVED|GENERATED PRIVATE/);
 await assert.rejects(async ()=>await conversations.assertHistoryContext({...snapshot,revision:snapshot.revision+1}),/Conversation changed/);
 await assert.rejects(async ()=>await conversations.assertHistoryContext({...snapshot,turns:[{...snapshot.turns[0],runId:randomUUID()}]}),/lineage changed/);
 await assert.rejects(async ()=>await conversations.assertHistoryContext({...snapshot,evidenceDependencies:{version:1,complete:true,ids:[]}}),/lineage changed/);
 const dir=await mkdtemp(join(tmpdir(),'mote-retirement-backup-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const dump=join(dir,'retirement.pgdump'),target=join(dir,'restore');
 await node.app.close();
 await createBackup(node.store.directory,dump);
 await restoreBackup(target,dump);
 const restored=await Store.open(target,{databaseUrl:''});try{const restoredConversations=new Conversations(restored);assert.deepEqual([...await restoredConversations.assertHistoryContext(snapshot)],[id]);assert.equal((await restoredConversations.referenceAvailability(conversationId,id)).available,false);assert.equal((await restored.evidence([id])).length,0);await restoredConversations.delete(conversationId);assert.equal((await restored.db.get('SELECT count(*) n FROM conversation_retired_roots'))!.n,0);}finally{await restored.close();}
});

test('mixed ordinary, missing, revoked and explicitly forgotten roots never become a partial history permission',async t=>{
 const {node,add,query,ids,seen}=await fixture(t),a=await add(),b=await add();ids([a,b]);
 const first=await query({question:'Generated mixed history'});assert.equal(first.run?.status,'completed',JSON.stringify(first.run));const conversationId=first.result!.conversationId,conversations=node.conversations;
 await node.store.delete(a);const current=await conversations.get(conversationId),snapshot=conversations.historyContext(current),proofs=await conversations.assertHistoryContext(snapshot),reader=node.featureServices.evidenceReader;
 assert.equal(await reader.contextDependenciesAllowed(snapshot.evidenceDependencies.ids,undefined,true,proofs),true);
 assert.equal(await reader.contextDependenciesAllowed(snapshot.evidenceDependencies.ids,new EvidenceExposurePolicy([{sourceKind:'note',allow:false}]),true,proofs),false,'current exposure restriction applies to the stored identity scope');
 assert.equal(await reader.contextDependenciesAllowed([...snapshot.evidenceDependencies.ids,randomUUID()],undefined,true,proofs),false,'one valid ordinary root never excuses an unknown root');
 await node.store.db.run('DELETE FROM items WHERE id=$1', [b]);
 const count=seen.length;await assert.rejects(withFixtureOwnerModelWork(node,async ()=>node.featureServices.queryAgent({question:'Missing is not an ordinary receipt',conversation:await conversations.context(current)})),/context|permitted|restricted/i);assert.equal(seen.length,count);
 await node.store.invalidateConversationAnswers([b],true);assert.ok((await conversations.get(conversationId)).turns[0].evidenceDeleted);assert.doesNotMatch(JSON.stringify(await conversations.context(await conversations.get(conversationId))),/GENERATED SAVED/);
});

test('retained source identity cannot bypass a later source exposure revocation at model entry',async t=>{
 const {node,query,ids,seen}=await fixture(t),sourceId='generated-retired-source';
 await node.sources.register({id:sourceId,name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await node.sources.upsert(sourceId,{externalId:'generated-source-original',revision:'1',observedAt:'2026-10-01T00:00:00Z',text:'Generated source body',kind:'message',layer:'snapshot'});await node.materialOrganizer.tick();ids([original.id]);
 const first=await query({question:'Generated source question'});assert.equal(first.run?.status,'completed',JSON.stringify(first.run));const conversationId=first.result!.conversationId;
 await node.store.delete(original.id);ids([]);const follow=await query({question:'Continue ordinary history',conversationId});assert.equal(follow.run?.status,'completed',JSON.stringify(follow.run));
 node.materialOrganizer.sourceItemRecipes.registry.uninstallComponent('mote.source-item-exposure');
 const count=seen.length,blocked=await query({question:'No retired grant can override revoked source exposure',conversationId});assert.equal(blocked.run?.status,'failed',JSON.stringify(blocked.run));assert.equal(seen.length,count);
});

for(const removal of ['physical','tombstone'] as const)test(`a ${removal} deletion retains its exact formal citation when the organizer subsequently retires the material`,async t=>{
 const {node,query,ids}=await fixture(t),sourceId='generated-formal-deletion',externalId='generated-formal-original';
 await node.sources.register({id:sourceId,name:'Generated formal source',kind:'custom',deviceId:'generated',platform:'import'});
 const original=await node.sources.upsert(sourceId,{externalId,revision:'1',observedAt:'2026-10-01T00:00:00Z',text:'Generated original formal text',kind:'message',layer:'snapshot'});await node.materialOrganizer.tick();
 const material=(await node.materials.get(materialId(sourceId,externalId)))!,anchors=await node.materials.evidenceIds(material.ref);assert.ok(anchors.length);ids([original.id,...anchors]);
 const first=await query({question:'Generated formal citation question'});assert.equal(first.run?.status,'completed',JSON.stringify(first.run));const conversationId=first.result!.conversationId;
 if(removal==='physical')await node.store.delete(original.id);else await node.sources.upsert(sourceId,{externalId,revision:'2',observedAt:'2026-10-02T00:00:00Z',text:'',deleted:true,kind:'message',layer:'snapshot'});
 await node.materialOrganizer.tick();ids([]);
 const saved=await node.conversations.get(conversationId);assert.equal(saved.turns[0].evidenceDeleted,undefined);assert.equal(saved.turns[0].evidenceUnavailable,true);
 for(const id of anchors)assert.equal((await node.conversations.referenceAvailability(conversationId,id)).available,false);
 const next=await query({question:'Continue the saved formal discussion',conversationId});assert.equal(next.run?.status,'completed',JSON.stringify(next.run));
 await node.materials.forget(material.id);assert.ok((await node.conversations.get(conversationId)).turns.filter(turn=>turn.result).every(turn=>turn.evidenceDeleted));
});
