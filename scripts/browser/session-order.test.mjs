import assert from 'node:assert/strict';
import test from 'node:test';
import {empty,enqueue,settle} from '../../apps/browser/ledger.js';
import {key,pairing} from '../../apps/browser/policy.js';
import {deliver,redeem} from '../../apps/browser/transport.js';
import {endpoint} from './central-fixture.mjs';
import {sites} from './chat-render-fixture.mjs';
import {conversationView} from './conversation-view-fixture.mjs';

const [a,b]=sites.map(site=>site.url);

// Start at the queue's input for the long-session boundary. Only the page
// observations and site choices are synthetic. No browser state is seeded.
// Each accepted item goes to an isolated Central with a real scoped grant.
async function orderedSource(t){
  const link=await endpoint(t);
  const grant=await redeem(pairing(JSON.stringify(await link.pairing())));
  const choices=Object.fromEntries([a,b].map(url=>[new URL(url).origin,crypto.randomUUID()]));
  let state={...empty(),grant,sites:choices};
  function restore(){state=JSON.parse(JSON.stringify(state));}
  async function write(uri,index,{order=index,text='Rendered '+new URL(uri).hostname+' '+index}={}){
    const role=index%2?'assistant':'user',origin=new URL(uri).origin;
    const sessionId=await key(uri),turnId=await key(sessionId,Math.floor(index/2));
    const externalId='browser-'+await key(origin,sessionId,role,index);
    const item={externalId,revision:crypto.randomUUID(),observedAt:new Date().toISOString(),
      kind:'message',layer:'snapshot',title:new URL(uri).hostname,uri,text,document:{contentRole:'transcript'},
      providerMeta:{browser:{kind:'message',version:1,sessionId,turnId,role,order,final:true}}};
    const entry={origin,owner:grant.credentialId,epoch:choices[origin],thread:sessionId,item,
      fingerprint:await key(externalId,text)};
    assert.equal(enqueue(state,entry),'accepted');
    const ack=await deliver(state.grant,entry.item);
    assert.equal(settle(state,entry,ack,null),true);
    return ack.id;
  }
  async function read(ids){
    const rows=await link.rows();
    return ids.map(id=>{
      const row=rows.find(r=>r.captureId===id);
      assert.ok(row,'verified receipt must identify a current original');
      return row;
    });
  }
  return {link,restore,write,read};
}

test('control: a reloaded conversation continues after its prior turns and edits retain position',async t=>{
  const {link,restore,write,read}=await orderedSource(t);
  const first=await write(a,0),second=await write(a,1);
  restore();
  const third=await write(a,2,{order:0}),fourth=await write(a,3,{order:1});
  const edited=await write(a,0,{order:4,text:'Corrected first question'});
  const rows=await read([edited,second,third,fourth]);
  assert.deepEqual(rows.map(r=>r.providerMeta.browser.order),[0,1,2,3]);
  assert.deepEqual((await link.history(rows[0])).map(r=>r.captureId),[edited,first]);
  await conversationView(link,rows);
});

test('#8 interleaved sites and a second same-site session keep independent transcript positions',async t=>{
  const {link,restore,write,read}=await orderedSource(t);
  const c=a+'9';
  const first=await write(a,0),other=await write(b,0),third=await write(c,0);
  restore();
  const reply=await write(b,1),last=await write(a,1),end=await write(c,1);
  const rows=await read([first,last,other,reply,third,end]);
  assert.equal(new Set(rows.map(r=>r.providerMeta.browser.sessionId)).size,3);
  for(const i of [0,2,4])await conversationView(link,rows.slice(i,i+2));
  assert.deepEqual(rows.map(r=>r.providerMeta.browser.order),[0,1,0,1,0,1]);
});

test('#8 after 127 originals elsewhere a new question and answer still open together in Library',
  {timeout:180_000},async t=>{
    const {link,restore,write,read}=await orderedSource(t);
    const previous=[];
    for(let i=0;i<127;i++)previous.push(await write(a,i));
    restore();
    const pair=await read([await write(b,0),await write(b,1)]);
    assert.equal((await link.rows()).length,129);
    assert.equal(pair[0].providerMeta.browser.turnId,pair[1].providerMeta.browser.turnId);
    await link.central.service.materialOrganizer.tick(500);
    await conversationView(link,await read(previous));
    await conversationView(link,pair);
    assert.deepEqual(pair.map(r=>r.providerMeta.browser.order),[0,1]);
  });
