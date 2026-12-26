import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {captureSchema} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {ActionStorage} from '../src/action-storage.js';
import {Actions} from '../src/actions.js';
import {contextFailure} from '../src/model-evidence-authority.js';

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
  const storage=new ActionStorage(store);
  const recover=async()=>{const rows=[];for await(const entry of storage.admissions(true))rows.push(entry);return rows;};
  assert.deepEqual(await recover(),[],'completed actions with intact links require no cold-start writes');
  await store.db.run('DELETE FROM operation_parents WHERE parent_id=$1',['capture:'+id]);
  assert.equal((await recover()).length,1,'a missing link still needs repair');
  await actions.initialize();
  assert.deepEqual(await recover(),[]);
  await store.db.run("UPDATE pipeline_work_queue SET revision='running',metadata_json=jsonb_set(metadata_json,'{attempts}','7') WHERE kind='action_job'");
  assert.equal((await recover()).length,1,'an inconsistent projection needs repair even when ancestry is intact');
  await actions.initialize();
  assert.deepEqual(await recover(),[]);
  assert.deepEqual((await actions.progress()).jobs,[{status:'completed',count:1}]);
  assert.equal((await store.db.get("SELECT metadata_json->>'attempts' AS attempts FROM pipeline_work_queue WHERE kind='action_job'"))!.attempts,'1');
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
  let revision=1,suspend=false;
  const reading=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const capabilities=new ActionCapabilities(store,sources,connections,async()=>{
    if(suspend){suspend=false;reading.resolve();await resume.promise;}
    await store.db.get('SELECT 1');
    return [{name:'Generated',identity:{...plugin,instanceRevision:revision},capability}];
  });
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
  await assert.rejects(store.db.transaction(async()=>managed.dispatchApprovedAction(id)),/committed claim/);
  assert.equal(executed,0);
  assert.equal((await actions.get(id)).status,'approved');
  await Promise.all([managed.dispatchApprovedAction(id),managed.dispatchApprovedAction(id)]);
  assert.equal(executed,1);
  assert.equal((await actions.get(id)).status,'succeeded');
  // The first page is missing its connector. The next approved effect is executable.
  await store.db.run(`INSERT INTO action_proposals(id,json)
    SELECT generated,jsonb_set(json||jsonb_build_object('id',generated,'status','approved'),'{target,instanceId}','"missing"')
    FROM action_proposals CROSS JOIN (SELECT gen_random_uuid()::text generated FROM generate_series(1,20)) u WHERE id=$1`,[id]);
  const next=await propose(1);
  await managed.tick();
  assert.equal((await actions.get(next)).status,'succeeded');
  assert.equal(executed,2);
  const later=await propose(2);
  revision=2;
  assert.equal(await capabilities.messageSendGranted(target),false);
  assert.equal((await capabilities.inventory()).executionEnabled,false);
  revision=1;
  const prior=await capabilities.grant(grant.id);
  assert.ok(prior);
  suspend=true;
  const pending=capabilities.messageSendGranted(target);
  try{
    await reading.promise;
    await capabilities.revokeGrant(grant.id,{operationId:randomUUID(),expectedRevision:1});
  }finally{resume.resolve();}
  assert.equal(await pending,false,'the owner withdrew the grant during provider discovery');
  assert.equal(await capabilities.available(prior),false,'a retained descriptor cannot restore a revoked grant');
  assert.equal(await capabilities.messageSendGranted(target),false);
  assert.equal((await capabilities.grant(grant.id))?.state,'revoked');
  await managed.dispatchApprovedAction(later);
  assert.equal(executed,2);
  assert.equal((await actions.get(later)).status,'approved');
});

async function calendarFixture(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-calendar-'),store=await EvidenceStore.open(dir,{databaseUrl:''});
  const {Connections}=await import('../src/connections.js');
  const {Conversations}=await import('../src/conversations.js');
  const {OwnerCalendarInstructions}=await import('../src/owner-calendar-instructions.js');
  const {ExternalCalendarActions}=await import('../src/external-calendar-actions.js');
  const {ActionCapabilities}=await import('../src/plugins/action-capabilities.js');
  const {centralCalendarPluginCapabilitySchema}=await import('@mote/shared');
  const {sha256}=await import('../src/evidence-store.js');
  const sources=new SourceStore(store),connections=new Connections(store,sources),files=new FileStore(store,sources);
  await connections.init();
  const capability=centralCalendarPluginCapabilitySchema.parse({id:'calendar.manage',version:1,inputSchema:'calendar.event.v1',outputSchema:'calendar.receipt.v1',
    operations:['calendar.create','calendar.update','calendar.cancel','calendar.complete'],executionLocation:'central-connector',risk:'calendar-write',
    constraints:{writableCalendar:true,completeEvent:true,currentEvidence:true,unexpiredCreatesAndUpdates:true,noParticipants:true,existingMoteEventsOnly:true,completionInMoteOnly:true}});
  const identity={packageId:'generated-calendar',instanceId:'generated',instanceRevision:1,releaseDigest:'c'.repeat(64),capabilityDigest:sha256(JSON.stringify(capability))};
  const capabilities=new ActionCapabilities(store,sources,connections,()=>[{name:'Generated calendar',calendarId:'generated',identity,capability}]);
  const chat=new Conversations(store);
  const wakes:string[]=[];
  let owner:InstanceType<typeof OwnerCalendarInstructions>,external:InstanceType<typeof ExternalCalendarActions>,revoked=false,unavailable=false;
  const actions=new Actions(store,files,async()=>{throw Error('unexpected query');},()=>false,{
    connectorTargets:()=>capabilities.centralConnectors(),ownerInstructionCurrent:action=>owner.current(action),externalCalendarCurrent:action=>external.current(action)
  });
  await actions.initialize();
  owner=new OwnerCalendarInstructions(store,actions,{conversations:chat,assertContext:async input=>{
    assert.ok(input.historyContext);
    await chat.assertHistoryContext(input.historyContext);
    if(unavailable)throw Error('generated context reader unavailable');
    if(revoked)throw contextFailure('context_evidence_restricted');
  }},async current=>(await capabilities.resolveCentralTarget(current))?.identity);
  external=new ExternalCalendarActions(store,actions,capabilities,connections,{enabled:()=>true},id=>wakes.push(id));
  t.after(async()=>{await external.close();await actions.close();await files.close();await connections.close();await store.close();await rm(dir,{recursive:true,force:true});});
  return {store,actions,chat,owner,external,wakes,outage:(value:boolean)=>{unavailable=value;},withdraw:()=>{revoked=true;}};
}

test('the exact owner instruction and history must survive through the conversation and calendar commit',async t=>{
  const {store,chat,owner,actions,withdraw,outage}=await calendarFixture(t);
  const message=await chat.receive({question:'Create the generated appointment'}),runId=randomUUID();
  const queued=await chat.attachRun(message.id,runId,{expectedVersion:message.version});
  const running=await chat.running(message.id,{expectedVersion:queued.version});
  const [choice]=await owner.offer(message.id);
  const reference=await owner.propose(message.id,{goal:'Create appointment',input:'current-action',action:{kind:'calendar.create',targetId:choice.id,event}},runId);
  const accept=()=>store.db.transaction(async()=>{
    await chat.complete(message.id,{runId,answer:'Generated',citations:[],trace:[],currentAction:reference,evidenceDependencies:{version:1,complete:true,ids:[]}},{expectedVersion:running.version});
    await owner.accept(message.id,reference,runId);
  });
  await assert.rejects(store.db.transaction(async()=>{await accept();throw Error('rollback');}),/rollback/);
  assert.equal((await chat.message(message.id)).status,'running');
  assert.equal((await actions.page()).total,0);
  await accept();
  assert.equal(await owner.accepted(reference.id),true);
  outage(true);
  await assert.rejects(owner.accepted(reference.id),/generated context reader unavailable/);
  await assert.rejects(actions.get(reference.id),/generated context reader unavailable/);
  outage(false);
  assert.equal((await actions.get(reference.id)).status,'approved');
  withdraw();
  assert.equal(await owner.accepted(reference.id),false);
  assert.equal((await actions.get(reference.id)).status,'stale');
});

test('generated external calendar receipts replay once and publish a wake only after commit',async t=>{
  const {store,external,wakes}=await calendarFixture(t);
  const [choice]=await external.targets();
  const {credential}=await external.mint({label:'Generated',serverUrl:'http://127.0.0.1:39999',target:choice.target},()=>{});
  const input={requestId:randomUUID(),instruction:'Create the generated appointment',event};
  const submit=()=>external.create(credential.id,input,new AbortController().signal);
  await assert.rejects(store.db.transaction(async()=>{await submit();assert.deepEqual(wakes,[]);throw Error('rollback');}),/rollback/);
  const [a,b]=await Promise.all([submit(),submit()]);
  assert.deepEqual(a,b);assert.deepEqual(wakes,[a.actionId]);
  assert.deepEqual(await external.receipt(credential.id,input.requestId),a);
  await assert.rejects(external.create(credential.id,{...input,instruction:'changed'},new AbortController().signal));
});

test('a lost Central message receipt recovers as uncertain without a second send',async t=>{
  const {actions}=await setup(t);
  const {proposal}=await actions.proposeMessage({operationId:randomUUID(),expectedRevision:0,target,message});
  const approved=await actions.confirm(proposal.id,{version:1,message,target});
  const claim=()=>actions.connectorClaim(proposal.id,approved.operationId!);
  assert.equal((await claim()).mutationAllowed,true);
  await actions.recoverClaimedConnectors();
  assert.equal((await actions.get(proposal.id)).status,'uncertain');
  assert.equal((await claim()).mutationAllowed,false);
});

test('cold recovery scans intact action history once without generating writes',async t=>{
  const {store}=await setup(t),storage=new ActionStorage(store),db=store.db;
  await db.exec(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    SELECT 'aj:history-'||i,'original-'||i,'action_job','completed','history-'||i,'{"attempts":1}',true,now(),now() FROM generate_series(1,512) i;
    INSERT INTO jobs(id,operation_id,kind,input,state,attempts,ancestors_json)
    SELECT 'actions:'||content_text,'workflow:actions:'||content_text,'actions.extract',jsonb_build_object('jobKey',content_text),'succeeded',1,
      jsonb_build_array(jsonb_build_object('op','capture:'||item_id)) FROM pipeline_work_queue WHERE kind='action_job';
    INSERT INTO operation_parents SELECT 'workflow:actions:'||content_text,'capture:'||item_id FROM pipeline_work_queue WHERE kind='action_job'`);
  const start=(await db.get('SELECT pg_current_wal_insert_lsn() lsn'))!.lsn;
  const queries=t.mock.method(db,'query');
  for await(const _ of storage.admissions(true))assert.fail('intact history must not be re-enqueued');
  assert.equal(queries.mock.callCount(),1);
  const wal=(await db.get('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::int bytes',[start]))!.bytes;
  t.diagnostic('512 intact action jobs, one admission SELECT, WAL delta '+wal+' bytes on a private cluster');
});
