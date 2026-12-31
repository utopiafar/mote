import assert from 'node:assert/strict';
import {fixtureOrigin} from './bundle-fixture.mjs';
import {chat,send,sites,turn,update} from './chat-render-fixture.mjs';
import {eventually} from './chromium-fixture.mjs';
import {clean,foreground,journey,start} from './observation-fixture.mjs';
import {acknowledged,action,storage,waitForRow} from './popup-fixture.mjs';
import {article,articleUrl} from './site-fixtures.mjs';

for(const site of sites){
  journey(site.name+' visible sending transition and an explicit stop override a later footer',async state=>{
    const {link}=state;
    const tab=await start(state,site.url,chat(site));
    const prompt='Explain diffraction.';
    await foreground(tab);
    // A JS composer can change its visible controls without emitting a
    // form event. Model that UI and transient activation, with no keys.
    const active=await tab.evaluate('(()=>{const button=document.querySelector('+JSON.stringify(site.send)+');'
      +'button.hidden=true;button.insertAdjacentHTML("afterend",'
      +JSON.stringify('<button aria-label="Stop generating">Stop</button>')+');'
      +'document.querySelector('+JSON.stringify(site.list)+').insertAdjacentHTML("beforeend",'
      +JSON.stringify(turn(site,2,prompt,undefined,{status:'sending'}))+');return navigator.userActivation.isActive})()',true);
    assert.equal(active,true,'fixture generated transient user activation for the control change');
    await foreground(tab);
    assert.equal(link.attempts.length,0,'a pending bubble is not a confirmed prompt');
    await update(tab,site,turn(site,2,prompt,'NEVER_ARCHIVE partial',{phase:'stream'}));
    await waitForRow(link,r=>r.text===prompt,'explicitly confirmed prompt during generation');
    const stop=await tab.evaluate('(()=>{const el=document.querySelector(\'button[aria-label="Stop generating"]\');'
      +'el.onclick=()=>{el.remove();document.querySelector('+JSON.stringify(site.send)+').hidden=false};'
      +'const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
    for(const type of ['mousePressed','mouseReleased'])
      await tab.command('Input.dispatchMouseEvent',{...stop,type,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
    assert.equal(await tab.evaluate('document.querySelector('+JSON.stringify(site.send)+').hidden'),false);
    await update(tab,site,turn(site,2,prompt,'NEVER_ARCHIVE interrupted',{phase:'done'}));
    await foreground(tab);
    await send(tab,site,turn(site,3,'Independent follow-up'));
    await waitForRow(link,r=>r.text==='Independent follow-up','new send after cancellation');
    assert.equal((await link.rows()).length,2);
    await clean(state);
  });

  journey(site.name+' semantic submission without a click or keyboard listener',async state=>{
    const {link}=state;
    const tab=await start(state,site.url,chat(site));
    const prompt='Which element disperses light?',reply='The prism.';
    // Exercise the submit event available to keyboard-driven forms. Model
    // user activation, never dispatch a key or read any editor content.
    await tab.evaluate('(()=>{const button=document.querySelector('+JSON.stringify(site.send)+'),'
      +'form=document.createElement("form");button.before(form);form.append(button);'
      +'form.addEventListener("submit",e=>{e.preventDefault();if(e.isTrusted&&navigator.userActivation.isActive)'
      +'document.querySelector('+JSON.stringify(site.list)+').insertAdjacentHTML("beforeend",'
      +JSON.stringify(turn(site,2,prompt))+')});})()');
    await foreground(tab);
    await tab.evaluate('document.querySelector("form").requestSubmit()',true);
    assert.equal(await tab.evaluate('document.querySelector('+JSON.stringify(site.list)+').childElementCount'),2,
      'browser submit event reached the page with user activation');
    const user=await waitForRow(link,r=>r.text===prompt,'confirmed submitted prompt');
    await update(tab,site,turn(site,2,prompt,reply));
    const answer=await waitForRow(link,r=>r.text===reply,'submitted response');
    assert.equal(user.providerMeta.browser.turnId,answer.providerMeta.browser.turnId);
    assert.deepEqual([user,answer].map(row=>row.providerMeta.browser.role),['user','assistant']);
    assert.equal((await link.rows()).length,2);
    await clean(state);
  });

  journey(site.name+' entry prompt cannot cross into an excluded conversation',async state=>{
    const {browser,link}=state;
    const tab=await start(state,site.url,chat(site));
    await action(browser,/exclude.*conversation/i,/excluded/i);
    await tab.navigate(site.entry,chat(site,true));
    await tab.focus();
    await foreground(tab);
    await send(tab,site,turn(site,3,'NEVER_ARCHIVE assigned to excluded thread'));
    await foreground(tab);
    await tab.evaluate('history.pushState({},"",'+JSON.stringify(site.url)+')');
    await foreground(tab);
    await update(tab,site,turn(site,3,'NEVER_ARCHIVE assigned to excluded thread','NEVER_ARCHIVE reply'));
    await foreground(tab);
    assert.equal(link.attempts.length,0);
    assert.ok(!(await storage(browser)).includes('NEVER_ARCHIVE'));
    await action(browser,/allow future messages/i,/connected.*collector/i);
    await tab.focus();
    await foreground(tab);
    await send(tab,site,turn(site,4,'New, permitted question'));
    await waitForRow(link,r=>r.text==='New, permitted question','fresh post-exclusion send');
    assert.equal((await link.rows()).length,1);
    await clean(state);
  });
}

journey('discard one permanent rejection without removing archived history or replaying its contents',async state=>{
  const {browser,link}=state;
  const tab=await start(state,articleUrl,article('Archived'));
  const original=await waitForRow(link,r=>r.uri===articleUrl,'accepted article');
  await acknowledged(browser);
  const uri=fixtureOrigin+'/rejected';
  link.setMode({uri,status:400});
  await tab.navigate(uri,article('RejectedFixture'));
  await tab.focus();
  await eventually(()=>link.attempts.some(call=>call.item.uri===uri),'item-specific rejection',35_000);
  const popup=await browser.popup();
  await popup.status(/rejected/i);
  assert.ok((await storage(browser)).includes('RejectedFixture'),'retained for an explicit decision');
  await popup.click(/discard rejected item/i);
  await eventually(async()=>!(await storage(browser)).includes('RejectedFixture'),'local rejected body removed');
  await popup.status(/last verified receipt/i);
  assert.ok(await popup.js('document.body.innerText.includes('+JSON.stringify(original.captureId.slice(-8))+')'));
  await popup.dismiss();
  link.setMode('online');
  await state.restart();
  await state.browser.page(fixtureOrigin+'/later',article('Later'));
  await waitForRow(link,r=>r.text.includes('Later telescope'),'healthy delivery after restart');
  assert.equal(link.attempts.filter(call=>call.item.uri===uri).length,1);
  assert.equal((await link.rows()).length,2);
  assert.deepEqual((await link.history(original)).map(row=>row.captureId),[original.captureId]);
  await clean(state);
});
