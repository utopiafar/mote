import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {captureSchema} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {Actions} from '../src/actions.js';

const target={executionLocation:'central-connector' as const,packageId:'generated-connector',instanceId:'connector',instanceRevision:1,capabilityId:'message.send',capabilityVersion:1};
const message={conversationId:'generated',text:'Generated draft only'};
const event={title:'Generated appointment',start:'2099-04-05T10:00:00.000Z',end:'2099-04-05T11:00:00.000Z',timeZone:'UTC',location:'',description:'',allDay:false};
async function setup(t:import('node:test').TestContext,query:ConstructorParameters<typeof Actions>[2]=async()=>{throw Error('unexpected model request');}){
  const dir=await mkdtemp('/tmp/mote-pg-actions-'),store=await EvidenceStore.open(dir,{databaseUrl:''});
  const sources=new SourceStore(store),files=new FileStore(store,sources);
  let actions:Actions|undefined,allowed=true;
  t.after(async()=>{await actions?.close();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  actions=new Actions(store,files,query,()=>true,{
    connectorTargets:()=>[{target,name:'Generated',capability:{id:'message.send',version:1}}],
    messageSendAuthorized:async()=>{await store.db.get('SELECT 1');return allowed;},
  });
  await actions.initialize();
  await actions.configure({enabled:true,timeZone:'UTC',reviewDeviceIds:[]});
  return {actions,store,revoke:()=>{allowed=false;}};
}

test('owner commands serialize replay, approval, connector claims and immutable receipts without dispatching',async t=>{
  const {actions,store,revoke}=await setup(t);
  const input={operationId:randomUUID(),expectedRevision:0,target,message};
  await assert.rejects(store.db.transaction(async()=>{await actions.proposeMessage(input);throw Error('rollback');}),/rollback/);
  assert.equal(await actions.messageProposalRevision(),0);
  const [a,b]=await Promise.all([actions.proposeMessage(input),actions.proposeMessage(input)]);
  assert.deepEqual(a,b);
  await assert.rejects(actions.proposeMessage({...input,message:{...message,text:'different'}}),/conflicts/);
  const id=a.proposal.id;
  const approved=await Promise.all([actions.confirm(id,{version:1,message,target}),actions.confirm(id,{version:1,message,target})]);
  const operationId=approved[0].operationId!;
  assert.ok(operationId);assert.equal(operationId,approved[1].operationId);
  const claims=await Promise.all([actions.connectorClaim(id,operationId),actions.connectorClaim(id,operationId)]);
  assert.equal(claims.filter(c=>c.mutationAllowed).length,1);
  const receipt={status:'succeeded',operationId,externalId:'generated-receipt'};
  await actions.connectorReceipt(id,operationId,receipt);
  await assert.rejects(actions.connectorReceipt(id,operationId,{...receipt,externalId:'conflicting'}));
  assert.equal((await actions.get(id)).externalId,'generated-receipt');
  revoke();
  await assert.rejects(actions.proposeMessage({...input,operationId:randomUUID(),expectedRevision:1}),/grant/);
  assert.equal((await actions.page()).total,1);
});

test('generated action extraction validates original ranges and retires proposals when the original disappears',async t=>{
  const id=randomUUID(),ocrText='Generated appointment next April',capturedAt='2026-03-02T00:00:00.000Z';
  const {store,actions}=await setup(t,async input=>{
    assert.deepEqual(input.evidenceIds,[id]);
    return {runId:randomUUID(),answer:JSON.stringify({actions:[{kind:'calendar.create',event,uncertainty:'',evidence:[{id,quote:ocrText}],sameAs:null}]}),
      citations:[{id,capturedAt,appName:'Generated',excerpt:ocrText}],trace:[]};
  });
  await store.ingest(captureSchema.parse({id,capturedAt,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',durationMs:0,ocrText}));
  await actions.tick();
  assert.deepEqual((await actions.progress()).jobs,[{status:'completed',count:1}]);
  const catalog=await actions.catalog({query:'appointment'});
  assert.equal(catalog.items.length,1);
  assert.equal((await actions.byEvidence(id)).items[0].id,catalog.items[0].id);
  await store.delete(id);
  const stored=await store.db.get('SELECT json FROM action_proposals WHERE id=$1',[catalog.items[0].id]);
  assert.ok(stored);
  assert.doesNotMatch(JSON.stringify(stored),/Generated appointment/);
  assert.equal((await actions.catalog()).items.length,0);
  const stale=await actions.get(catalog.items[0].id);
  assert.equal(stale.status,'stale');assert.equal(stale.evidence.length,0);
  assert.doesNotMatch(JSON.stringify(stale),/Generated appointment/);
});

test('command receipts pin the connector build and owner scope, with revocation visible to new reads',async t=>{
  const {store,actions}=await setup(t);
  const {Connections}=await import('../src/connections.js');
  const {ActionCapabilities}=await import('../src/plugins/action-capabilities.js');
  const {messageSendPluginCapabilitySchema}=await import('@mote/shared');
  const {sha256}=await import('../src/evidence-store.js');
  const sources=new SourceStore(store),connections=new Connections(store,sources);
  await connections.init();t.after(()=>connections.close());
  await sources.register({id:'generated-source',kind:'custom',name:'Generated source',deviceId:'generated-input',platform:'import'});
  const capability=messageSendPluginCapabilitySchema.parse({id:'message.send',version:1,inputSchema:'message.send.v1',outputSchema:'message.receipt.v1',
    operations:['message.send'],executionLocation:'central-connector',risk:'message-send',constraints:{confirmsEveryMessage:true,currentEvidence:true}});
  const plugin={packageId:target.packageId,instanceId:target.instanceId,instanceRevision:1,releaseDigest:'c'.repeat(64),capabilityDigest:sha256(JSON.stringify(capability))};
  let revision=1;
  const capabilities=new ActionCapabilities(store,sources,connections,()=>[{name:'Generated',identity:{...plugin,instanceRevision:revision},capability}]);
  const request={operationId:randomUUID(),expectedRevision:0,id:randomUUID(),capability:{id:'message.send',version:1},target,
    inputs:{sources:[{sourceId:'generated-source',kind:'custom',deviceId:'generated-input',platform:'import'}],existingArchived:true,futureInputs:true}};
  const [draft,replay]=await Promise.all([capabilities.saveDraft(request),capabilities.saveDraft(request)]);
  assert.deepEqual(draft,replay);
  assert.equal((await capabilities.inventory()).executionEnabled,false);
  const grant={id:randomUUID(),operationId:randomUUID(),expectedRevision:0,draftId:draft.id,draftRevision:draft.revision,plugin,acknowledgeMessageSends:true};
  await assert.rejects(store.db.transaction(async()=>{await capabilities.authorize(grant);throw Error('failed receipt');}),/failed receipt/);
  assert.equal(await capabilities.messageSendGranted(target),false);
  await capabilities.authorize(grant);
  assert.equal(await capabilities.messageSendGranted(target),true);
  const {ManagedCalendar}=await import('../src/managed-calendar.js');
  let executed=0;
  const managed=new ManagedCalendar(store,actions,capabilities,connections,async({request})=>{
    assert.equal(store.db.inTransaction,false);
    assert.ok(request.input.actionId);
    assert.equal((await actions.get(request.input.actionId)).status,'executing');
    executed++;
    return {status:'succeeded',externalId:'generated-receipt'};
  });
  const propose=async(expectedRevision:number)=>{
    const {proposal}=await actions.proposeMessage({operationId:randomUUID(),expectedRevision,target,message});
    await actions.confirm(proposal.id,{version:1,message,target});
    return proposal.id;
  };
  const id=await propose(0);
  await Promise.all([managed.dispatchApprovedAction(id),managed.dispatchApprovedAction(id)]);
  assert.equal(executed,1);
  assert.equal((await actions.get(id)).status,'succeeded');
  const later=await propose(1);
  revision=2;
  assert.equal(await capabilities.messageSendGranted(target),false);
  assert.equal((await capabilities.inventory()).executionEnabled,false);
  revision=1;
  await capabilities.revokeGrant(grant.id,{operationId:randomUUID(),expectedRevision:1});
  assert.equal(await capabilities.messageSendGranted(target),false);
  assert.equal((await capabilities.grant(grant.id))?.state,'revoked');
  await managed.dispatchApprovedAction(later);
  assert.equal(executed,1);
  assert.equal((await actions.get(later)).status,'approved');
});
