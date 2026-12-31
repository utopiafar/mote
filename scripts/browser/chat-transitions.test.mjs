import assert from 'node:assert/strict';
import {chat,send,sites,turn,update} from './chat-render-fixture.mjs';
import {eventually} from './chromium-fixture.mjs';
import {clean,foreground,journey,start} from './observation-fixture.mjs';
import {storage,waitForRow} from './popup-fixture.mjs';
import {secrets} from './site-fixtures.mjs';

const first='Which surface is polished?',second='What protects it?',answer='The front surface.';
const followUp=['What is the test colour?','Violet.'];
const list=site=>'document.querySelector('+JSON.stringify(site.list)+')';
const find=(link,text)=>waitForRow(link,r=>r.text===text,'delivered '+text);
const painted=tab=>tab.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');

// A failed send produces no new row, and a regeneration replaces one.
// Use the same trusted browser input as send(), with a hit test against the
// actual rendered button. Only the generated page performs the transition.
async function click(tab,selector,transition){
  const button='document.querySelector('+JSON.stringify(selector)+')';
  const point=await tab.evaluate('(()=>{const b='+button+';b.scrollIntoView({block:"nearest"});'
    +'const r=b.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;'
    +'if(b.disabled||!b.contains(document.elementFromPoint(x,y)))throw Error("Button unavailable");'
    +'delete document.body.dataset.activated;'
    +'b.addEventListener("click",e=>{if(e.isTrusted&&navigator.userActivation.isActive){'
    +transition+';document.body.dataset.activated="yes"}},{once:true});return {x,y}})()');
  for(const type of ['mousePressed','mouseReleased'])
    await tab.command('Input.dispatchMouseEvent',{...point,type,button:'left',clickCount:1,buttons:type==='mousePressed'?1:0});
  assert.equal(await tab.evaluate('document.body.dataset.activated'), 'yes','user activated '+selector);
}

async function open(state,site,entry=false){
  const tab=await start(state,entry?site.entry:site.url,chat(site,true));
  await painted(tab);
  return tab;
}

async function completePair(state,tab,site,id,[prompt,reply]){
  await send(tab,site,turn(site,id,prompt));
  await find(state.link,prompt);
  await update(tab,site,turn(site,id,prompt,reply));
  await find(state.link,reply);
}

// Every group is one user prompt followed by its expected completed reply
// identities. The last fresh turn provides a real delivery barrier on RED.
async function originals(state,site,groups){
  const {link}=state,rows=await link.rows(),expected=groups.flat().sort();
  assert.deepEqual(rows.map(row=>row.text).sort(),expected,'exact authorized source heads');
  assert.deepEqual(link.attempts.map(call=>call.item.text).sort(),expected,'one upload per confirmed message');
  await eventually(()=>link.receipts.length>=rows.length,'receipts for all observed messages');
  assert.deepEqual(link.receipts.map(r=>r.id).sort(),rows.map(r=>r.captureId).sort());
  assert.equal(new Set(rows.map(r=>r.externalId)).size,expected.length);
  assert.equal(new Set(rows.map(r=>r.providerMeta.browser.sessionId)).size,1);
  const turns=new Set();
  for(const group of groups){
    const prompt=rows.find(r=>r.text===group[0]).providerMeta.browser;
    turns.add(prompt.turnId);
    for(const [index,text] of group.entries()){
      const row=rows.find(r=>r.text===text),meta=row.providerMeta.browser;
      assert.equal(row.uri,site.url);
      assert.equal(meta.final,true);
      assert.equal(meta.role,index?'assistant':'user');
      assert.equal(meta.turnId,prompt.turnId);
      if(index)assert.ok(meta.order>prompt.order);
      assert.deepEqual((await link.history(row)).map(version=>version.text),[text]);
    }
  }
  assert.equal(turns.size,groups.length);
  await clean(state);
}

function generation(site,id,prompt,replyId,text,phase){
  return site.turn(id,site.prompt(id,prompt,'sent')+site.reply(replyId,text,phase));
}

async function regenerate(tab,site,index,html){
  const row=list(site)+'.children['+index+']';
  await tab.evaluate(row+'.insertAdjacentHTML("beforeend",'+JSON.stringify('<button id="again">Regenerate</button>')+')');
  await click(tab,'#again',row+'.outerHTML='+JSON.stringify(html));
  await painted(tab);
}

async function stop(tab,site,index,html){
  const button='<button id="stop" aria-label="Stop generating">Stop</button>';
  await tab.evaluate('document.querySelector('+JSON.stringify(site.send)+').insertAdjacentHTML("beforebegin",'
    +JSON.stringify(button)+')');
  await click(tab,'#stop',list(site)+'.children['+index+'].outerHTML='+JSON.stringify(html)+';b.remove()');
  // The stopped response remains on screen with a normally actionable
  // footer through the entire confirmation window.
  await foreground(tab);
}

function loading(site,mode){
  if(mode==='progress')return site.reply(2,'','placeholder');
  const pending=mode==='streaming'?' data-status="streaming"':' aria-busy="true"';
  const content=mode==='streaming'?'':'<div role="status">Generating…</div>';
  return site.name==='Doubao'?
    '<div data-message-id="a-2"><div data-testid="assistant-message"'+pending+'>'+content+'</div></div>':
    '<model-response data-response-id="r-2"'+pending+'>'+content+'</model-response>';
}

for(const site of sites){
  const check=(name,run)=>journey(site.name+' '+name,run);

  check('control: a prompt already rendered on the entry page follows its assigned URL',async state=>{
    const tab=await open(state,site,true);
    await send(tab,site,turn(site,2,first));
    await painted(tab);
    assert.equal(state.link.attempts.length,0);
    await tab.evaluate('history.pushState({},"",'+JSON.stringify(site.url)+')');
    await find(state.link,first);
    await update(tab,site,turn(site,2,first,answer));
    await find(state.link,answer);
    await originals(state,site,[[first,answer]]);
  });

  check('an unmatched send cannot adopt a single historical turn on an immediate SPA switch',async state=>{
    const {link,browser}=state,tab=await open(state,site,true);
    const nav='<nav><button id="prior">Open prior conversation</button><output></output></nav>';
    await tab.evaluate('document.body.insertAdjacentHTML("beforeend",'+JSON.stringify(nav)+')');
    await click(tab,site.send,'document.querySelector("output").textContent="Could not send"');
    assert.equal(await tab.evaluate(list(site)+'.childElementCount'),0,'no new prompt was rendered');
    const old=turn(site,4,'NEVER_ARCHIVE previous question','NEVER_ARCHIVE previous reply');
    // Keep the same list element. Change route and hydrate synchronously
    // on the second, unrelated user action. Keep any misdelivery pending.
    link.setMode('hold');
    let before;
    try{
      await click(tab,'#prior','const root='+list(site)+';history.pushState({},"",'+JSON.stringify(site.url)
        +');root.innerHTML='+JSON.stringify(old));
      assert.deepEqual(await tab.evaluate('[location.href,'+list(site)+'.childElementCount]'),[site.url,1]);
      await foreground(tab);
      before={writes:link.attempts.length,queued:(await storage(browser)).includes(secrets)};
    }finally{link.setMode('online');}
    await completePair(state,tab,site,9,followUp);
    assert.deepEqual(before,{writes:0,queued:false},'the old conversation must not enter storage or transport');
    await originals(state,site,[followUp]);
  });

  check('control: a completed answer and its replacement have distinct identities in one turn',async state=>{
    const tab=await open(state,site);
    await completePair(state,tab,site,2,[first,answer]);
    const alternate='Only the outer surface.';
    await regenerate(tab,site,0,generation(site,2,first,22,alternate,'success'));
    await find(state.link,alternate);
    await originals(state,site,[[first,answer,alternate]]);
  });

  check('stop suppresses only the interrupted reply and permits a new ID in the same turn',async state=>{
    const tab=await open(state,site);
    await send(tab,site,generation(site,2,first,20,'NEVER_ARCHIVE streaming','stream'));
    await find(state.link,first);
    await stop(tab,site,0,generation(site,2,first,20,'NEVER_ARCHIVE cancelled','done'));
    await regenerate(tab,site,0,generation(site,2,first,21,'NEVER_ARCHIVE new prefix','stream'));
    await update(tab,site,generation(site,2,first,21,answer,'success'));
    await completePair(state,tab,site,9,followUp);
    await originals(state,site,[[first,answer],followUp]);
  });

  check('stopping a regeneration in an earlier turn leaves the later turn usable',async state=>{
    const tab=await open(state,site);
    const coating='A protective coating.',replacement='A thin transparent coating.';
    await completePair(state,tab,site,2,[first,answer]);
    await completePair(state,tab,site,3,[second,coating]);
    await regenerate(tab,site,0,generation(site,2,first,23,'NEVER_ARCHIVE older prefix','stream'));
    await stop(tab,site,0,generation(site,2,first,23,'NEVER_ARCHIVE stopped older reply','done'));
    await regenerate(tab,site,1,generation(site,3,second,33,replacement,'success'));
    await completePair(state,tab,site,9,followUp);
    await originals(state,site,[[first,answer],[second,coating,replacement],followUp]);
  });

  for(const mode of ['progress','streaming','status']){
    check((mode==='progress'?'control: ':'')+mode+' loading placeholder resolves to the same reply identity',async state=>{
      const tab=await open(state,site);
      await send(tab,site,site.turn(2,site.prompt(2,first,'sent')+loading(site,mode)));
      await painted(tab);
      if(mode==='status')assert.equal(await tab.evaluate('document.querySelector("[role=status]").checkVisibility()'),true);
      await update(tab,site,turn(site,2,first,answer));
      await painted(tab);
      await completePair(state,tab,site,9,followUp);
      await originals(state,site,[[first,answer],followUp]);
    });
  }
}
