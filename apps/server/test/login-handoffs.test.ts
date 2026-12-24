import {openTestStore} from './helpers/pg-test-harness.js';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {Connections, type ConnectionFile} from '../src/connections.js';
import {LoginHandoffs} from '../src/login-handoffs.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {buildApp, type QueryAgent} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
const owner='generated-owner-login-fixture-token-123456789';
const headers=(token=owner)=>({authorization:'Bearer '+token});
const serverUrl='https://fixture.invalid';
const verifier=randomBytes(32).toString('base64url');
const input={serverUrl,deviceId:'generated-mac',deviceName:'Generated Mac',platform:'macos',challenge:createHash('sha256').update(verifier).digest('hex')};
async function fixture(t:TestContext){
 const root=await mkdtemp(join(tmpdir(),'mote-login-fixture-'));
 const store=await openTestStore(root),sources=new SourceStore(store);let now=Date.now(),saved:any;const cleanup={app:undefined as undefined|(()=>Promise<unknown>)};
 const file:ConnectionFile={read:async()=>saved,write:async value=>{saved=structuredClone(value);}};
 const connections=new Connections(store,sources,{clock:()=>now,file});await connections.init();
 t.after(async()=>{await cleanup.app?.();await connections.close();await store.close();await rm(root,{recursive:true,force:true});});
 return {cleanup,root,store,sources,connections,handoffs:new LoginHandoffs(connections,()=>now),advance:(ms:number)=>{now+=ms;},saved:()=>saved};
}
test('handoff codes are single use, expire, honor the client deadline and recheck parent revocation',async t=>{
 const f=await fixture(t);const parent=await f.connections.session(serverUrl,'Generated');
 const active=()=>{const c=f.connections.authenticate('Bearer '+parent.token);assert.ok(c);f.connections.assertActive(c);};
 const first=f.handoffs.ticket(parent.token,active);
 assert.ok(!JSON.stringify(first).includes(parent.token));assert.equal((await f.handoffs.exchange(first)).token,parent.token);
 assert.throws(()=>f.handoffs.exchange(first));
 const expired=f.handoffs.ticket(parent.token,active);f.advance(60000);assert.throws(()=>f.handoffs.exchange(expired));
 const bounded=f.handoffs.ticket(parent.token,active,1);assert.throws(()=>f.handoffs.exchange(bounded));
 const revoked=f.handoffs.ticket(parent.token,active);await f.connections.revoke(parent.credentialId);assert.throws(()=>f.handoffs.exchange(revoked));
});
test('root exchange never issues on ticket creation, caps server lifetime and revokes a grant that misses its deadline',async t=>{
 const f=await fixture(t);
 const ticket=f.handoffs.ticket({serverUrl},()=>{});
 assert.equal(f.connections.inventory().items.length,0);
 const session=await f.handoffs.exchange(ticket);
 assert.equal(session.expiresAt,undefined,'preserve browser session storage when no client deadline was supplied');
 assert.ok(f.connections.authenticate('Bearer '+session.token));
 f.advance(30*86400000);
 assert.equal(f.connections.authenticate('Bearer '+session.token),undefined);
 const late=f.handoffs.ticket({serverUrl},()=>{});
 const pending=f.handoffs.exchange(late);
 assert.throws(()=>f.handoffs.exchange(late),{code:'login_expired'});
 f.advance(60000);
 await assert.rejects(Promise.resolve(pending),{code:'login_expired'});
 assert.ok(f.connections.inventory().items.at(-1)?.revokedAt);
});
test('browser approval issues one full client grant and only the generating client can poll or acknowledge it',async t=>{
 const f=await fixture(t),{id}=f.handoffs.create(input);
 assert.deepEqual(f.handoffs.poll({id,verifier}),{ready:false});
 assert.throws(()=>f.handoffs.poll({id,verifier:'x'.repeat(43)}));
 assert.equal(f.handoffs.detail(id).deviceName,input.deviceName);assert.ok(!JSON.stringify(f.handoffs.detail(id)).includes(verifier));
 await Promise.all([f.handoffs.approve(id,()=>{}),f.handoffs.approve(id,()=>{})]);
 const grant=f.handoffs.poll({id,verifier}) as any;assert.equal(grant.scope,'owner');assert.equal(grant.ready,true);
 assert.equal(f.connections.inventory().items.length,1);assert.deepEqual(f.handoffs.poll({id,verifier}),grant);
 assert.ok(!JSON.stringify(f.saved()).includes(grant.token));assert.equal(f.connections.authenticate('Bearer '+grant.token)?.deviceId,input.deviceId);
 assert.throws(()=>f.handoffs.poll({id,verifier:'z'.repeat(43)},true));
 assert.deepEqual(f.handoffs.poll({id,verifier},true),{acknowledged:true});assert.throws(()=>f.handoffs.poll({id,verifier}));
 f.advance(30*86400000);assert.equal(f.connections.authenticate('Bearer '+grant.token),undefined);
});
test('rejecting one pending request leaves another request and its later grant untouched',async t=>{
 const f=await fixture(t),first=f.handoffs.create(input),second=f.handoffs.create({...input,deviceId:'generated-other',deviceName:'Generated Other'});
 assert.deepEqual(f.handoffs.reject(first.id,()=>{}),{rejected:true});
 assert.throws(()=>f.handoffs.detail(first.id),{code:'login_expired'});
 assert.throws(()=>f.handoffs.poll({id:first.id,verifier}),{code:'login_expired'});
 assert.equal(f.handoffs.detail(second.id).deviceName,'Generated Other');
 await f.handoffs.approve(second.id,()=>{});
 assert.equal((f.handoffs.poll({id:second.id,verifier}) as any).ready,true);
 assert.throws(()=>f.handoffs.reject(second.id,()=>{}),{code:'login_already_approved'});
});
test('failed or revoked approvals cannot publish a usable grant; pending requests expire and remain restart local',async t=>{
 const f=await fixture(t),{id}=f.handoffs.create(input);let checks=0;
 await assert.rejects(f.handoffs.approve(id,()=>{if(++checks===2)throw Error('Generated revoked parent');}));
 assert.equal(f.connections.inventory().items[0].revokedAt!==undefined,true);assert.deepEqual(f.handoffs.poll({id,verifier}),{ready:false});
 await f.handoffs.approve(id,()=>{});const grant=f.handoffs.poll({id,verifier}) as any;
 await f.connections.revoke(grant.credentialId);assert.throws(()=>f.handoffs.poll({id,verifier}));
 f.advance(10*60000);assert.throws(()=>f.handoffs.detail(id));
 for(let i=0;i<120;i++)f.handoffs.create(input);
 const pending=f.handoffs.create(input);assert.equal(f.handoffs.detail(pending.id).deviceName,input.deviceName);
 f.advance(10*60000);assert.throws(()=>f.handoffs.detail(pending.id));
 assert.throws(()=>new LoginHandoffs(f.connections).poll({id,verifier}));
});
test('invalid credential scopes or unbound collectors are refused without rewriting saved hashes',async t=>{
 for(const invalid of ['unknown-scope','missing-device','missing-platform'] as const)await t.test(invalid,async sub=>{
  const f=await fixture(sub);await f.connections.session(serverUrl,'Generated',{deviceId:'generated-phone',deviceName:'Generated phone',platform:'android'});
  const state=f.saved();state.credentials[0].scope=invalid==='unknown-scope'?'unknown':'collector';
  if(invalid==='missing-device')delete state.credentials[0].deviceId;
  if(invalid==='missing-platform')delete state.credentials[0].platform;
  const original=JSON.stringify(state);let writes=0;
  const rejected=new Connections(f.store,f.sources,{file:{read:async()=>state,write:async()=>{writes++;}}});
  await assert.rejects(rejected.init(),{code:'connection_storage_invalid'});assert.equal(JSON.stringify(state),original);assert.equal(writes,0);
 });
});
