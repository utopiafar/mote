import assert from 'node:assert/strict';
import {fixtureOrigin} from './bundle-fixture.mjs';
import {eventually} from './chromium-fixture.mjs';
import {clean,foreground,journey,readingWindow,start} from './observation-fixture.mjs';
import {acknowledged,storage,waitForRow} from './popup-fixture.mjs';
import {answers,article,articleUrl,question} from './site-fixtures.mjs';

const failure=/rejected|failed|unavailable|offline|could not|temporar|unable|retry|not delivered|unsent/i;
async function failFirst(state,status){
  const {browser,link}=state;
  link.setMode({uri:articleUrl,status});
  const tab=await start(state,articleUrl,article('First submission'));
  const first=await eventually(()=>link.attempts.find(call=>call.item.uri===articleUrl),'first source write',35_000);
  assert.equal(first.mode.status,status);
  const popup=await browser.popup();
  await popup.status(failure);
  assert.equal(await popup.js('!!document.querySelector("time[datetime]")'),false,'a rejection is never a receipt');
  await popup.dismiss();
  assert.deepEqual(await link.rows(),[]);
  assert.equal(link.receipts.length,0);
  return tab;
}

// Request a second origin without dropping the first. As with the original
// one-site helper, only the permission dialog is answered by the fixture.
async function allowAnswers(browser){
  const origin=new URL(question).origin;
  const popup=await browser.popup();
  await popup.status(/connected.*collector/i);
  if(await popup.js('!!document.querySelector("input[type=url]")?.getClientRects().length'))
    await popup.fill('input[type=url]',origin);
  await popup.request(/this site|current site/i,origin+'/*',true);
  await eventually(()=>popup.js('document.querySelector("[role=switch]")?.getAttribute("aria-checked")==="true"'),
    'second site enabled');
  await popup.dismiss();
  assert.deepEqual(await browser.grants(),['http://127.0.0.1/*',fixtureOrigin+'/*',origin+'/*'].sort());
}
async function receipt(browser,link,row){
  assert.ok(link.receipts.some(r=>r.id===row.captureId&&r.revision===row.revision&&r.externalId===row.externalId));
  const popup=await browser.popup();
  await popup.status(/last verified receipt/i);
  await eventually(()=>popup.js('document.body.innerText.includes('+JSON.stringify(row.captureId.slice(-8))+')'),
    'popup shows the verified receipt of the healthy item');
  return popup;
}

journey('control: simulated 503 retains and retries one exact revision after a cold restart',async state=>{
  const {link}=state;
  await failFirst(state,503);
  const first=link.attempts[0].item;
  assert.ok((await storage(state.browser)).includes(first.revision));
  link.setMode('online');
  await state.restart();
  const row=await waitForRow(link,r=>r.uri===articleUrl,'recovered original after temporary failure');
  assert.equal(row.revision,first.revision);
  await (await receipt(state.browser,link,row)).dismiss();
  assert.ok(link.attempts.length>=2);
  for(const attempt of link.attempts)assert.deepEqual(attempt.item,first);
  assert.equal((await link.history(row)).length,1);
  await clean(state);
});

for(const status of [null,400]){
  journey((status?'#10 rejected first item':'control: healthy first item')+' followed by another permitted site',async state=>{
    const {browser,link}=state;
    if(status)await failFirst(state,status);
    else{
      await start(state,articleUrl,article('First submission'));
      await waitForRow(link,r=>r.uri===articleUrl,'first site accepted');
      await acknowledged(browser);
    }
    const tab=await browser.page(question,answers);
    await allowAnswers(browser);
    await tab.focus();
    const uri=question+'/answer/51';
    await eventually(async()=>link.attempts.some(a=>a.item.uri===uri)||(await storage(browser)).includes(uri),
      'confirmed observation on site B, queued or attempted',35_000);
    const row=await waitForRow(link,r=>r.uri===uri,'healthy site B reaches Central without retrying site A');
    assert.match(row.text,/Foreground answer 51/);
    const popup=await receipt(browser,link,row);
    if(status){
      await popup.status(/reject|fail|unsent|not delivered|discard|skip/i);
      assert.equal(await popup.js('document.body.innerText.includes("reader.example.invalid")'),true,
        'identify the affected site even while viewing a healthy one');
      assert.equal(await popup.js('[...document.querySelectorAll("button:enabled,a[href]")].some(e=>'
        +'e.getClientRects().length&&/discard|dismiss|review|clear|resolve|acknowledge|forget|remove failed/i'
        +'.test(e.getAttribute("aria-label")||e.innerText))'),true,'action to handle the rejected item separately');
    }
    await popup.dismiss();
    assert.equal(link.attempts.filter(a=>a.item.uri===articleUrl).length,1,'no blind replay of a permanent rejection');
    assert.equal((await link.rows()).some(r=>r.uri===articleUrl),!status);
    await clean(state);
  });
}

journey('#10 permanent 400 is not replayed on restart and does not stop the next valid item',async state=>{
  const {link}=state;
  await failFirst(state,400);
  await state.restart();
  const url=fixtureOrigin+'/corrected';
  const tab=await state.browser.page(url,article('Corrected'));
  await foreground(tab,readingWindow);
  assert.equal(link.attempts.filter(a=>a.item.uri===articleUrl).length,1,'restart must not auto-retry HTTP 400');
  const row=await waitForRow(link,r=>r.uri===url,'same site can still submit a different item');
  await (await receipt(state.browser,link,row)).dismiss();
  assert.deepEqual((await link.rows()).map(r=>r.uri),[url]);
  await clean(state);
});

for(const [name,code] of [['NUL',0],['unpaired high surrogate',0xd800],['unpaired low surrogate',0xdc00]]){
  journey('#10 reject '+name+' before queueing while accepting valid Unicode',async state=>{
    const {browser,link}=state;
    const tab=await start(state,articleUrl,article('Valid 🪐'));
    await waitForRow(link,r=>r.text.includes('Valid 🪐'),'well-formed supplementary character');
    await acknowledged(browser);
    const count=link.attempts.length;
    link.setMode('offline');
    await tab.navigate(fixtureOrigin+'/malformed',article('Generated'));
    await tab.focus();
    // HTML parsing would replace or drop these characters. Construct the
    // actual text node in the document, without passing malformed CDP JSON.
    const rendered=await tab.evaluate('(()=>{const p=document.querySelector("article p");'
      +'p.textContent="InvalidFixture"+String.fromCharCode('+code+')+"Suffix";'
      +'return p.firstChild.data.charCodeAt("InvalidFixture".length);})()');
    assert.equal(rendered,code);
    await foreground(tab,readingWindow);
    const snapshot=await storage(browser);
    assert.deepEqual({attempts:link.attempts.length-count,queued:snapshot.includes('InvalidFixture')},
      {attempts:0,queued:false},'ill-formed text must not become a pending or uploaded original');
    link.setMode('online');
    await tab.navigate(fixtureOrigin+'/later',article('Later 🪐'));
    await waitForRow(link,r=>r.text.includes('Later 🪐'),'valid text following malformed content');
    assert.equal((await link.rows()).length,2);
    assert.ok(!link.attempts.some(a=>a.item.uri===fixtureOrigin+'/malformed'));
    await clean(state);
  });
}
