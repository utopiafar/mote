import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {eventually} from './chromium-fixture.mjs';
import {chat,insert,send,sites,turn,update} from './chat-render-fixture.mjs';
import {conversationView} from './conversation-view-fixture.mjs';
import {clean,foreground,journey,start} from './observation-fixture.mjs';
import {storage,waitForRow} from './popup-fixture.mjs';
import {article,articleUrl,secrets} from './site-fixtures.mjs';

const prompt='How does the lens work?',answer='Two surfaces bend the light.';
const next='Which coating?',result='A silver coating.';
const find=(link,text)=>waitForRow(link,r=>r.text===text,'archived '+text);
async function open(state,site,{entry=false,empty=false}={}){
  const tab=await start(state,entry?site.entry:site.url,chat(site,empty));
  await foreground(tab,2300);
  return tab;
}

async function verifyPair(link,site,q,a){
  const user=await find(link,q),assistant=await find(link,a);
  const u=user.providerMeta.browser,v=assistant.providerMeta.browser;
  assert.deepEqual([user.uri,assistant.uri],[site.url,site.url]);
  assert.deepEqual([u.role,v.role],['user','assistant']);
  assert.ok(u.final&&v.final&&u.sessionId&&u.turnId);
  assert.equal(u.sessionId,v.sessionId);
  assert.equal(u.turnId,v.turnId);
  assert.notEqual(user.externalId,assistant.externalId);
  return [user,assistant];
}

// A second, independently clicked send is also a delivery barrier. A silent
// adapter, broken permission or blocked collector cannot pass a negative.
async function control(state,tab,site){
  await send(tab,site,turn(site,9,next));
  await find(state.link,next);
  await update(tab,site,turn(site,9,next,result));
  return verifyPair(state.link,site,next,result);
}
async function only(state,expected){
  const {link}=state;
  assert.deepEqual((await link.rows()).map(r=>r.text).sort(),[...expected].sort());
  for(const row of await link.rows())assert.deepEqual((await link.history(row)).map(r=>r.text),[row.text]);
  await clean(state);
}

for(const site of sites){
  const check=(name,run)=>journey(site.name+' '+name,run);

  for(const empty of [true,false]){
    check('control: visible send in a '+(empty?'blank':'populated')+' conversation, then finalized response',async state=>{
      const tab=await open(state,site,{empty});
      const pair=await control(state,tab,site);
      await only(state,[next,result]);
      await conversationView(state.link,pair);
    });

    check(empty?'#1 hydration after a settled blank list':'#1 virtualized history at both ends of a loaded list',async state=>{
      const tab=await open(state,site,{empty});
      const {link,browser}=state;
      assert.equal(link.attempts.length,0);
      if(!empty){
        await insert(tab,site,turn(site,2,'NEVER_ARCHIVE scrollback','NEVER_ARCHIVE earlier'),'afterbegin');
        await foreground(tab);
        await tab.evaluate('document.querySelector('+JSON.stringify(site.list)+').firstElementChild.remove()');
        // Even a page-generated click is not a user's new send.
        await tab.evaluate('document.querySelector('+JSON.stringify(site.send)+').click()');
      }
      await insert(tab,site,turn(site,3,'NEVER_ARCHIVE hydrated'));
      await foreground(tab);
      await update(tab,site,turn(site,3,'NEVER_ARCHIVE hydrated','NEVER_ARCHIVE delayed answer'));
      await foreground(tab);
      const before={writes:link.attempts.length,queued:(await storage(browser)).includes(secrets)};
      await control(state,tab,site);
      assert.deepEqual(before,{writes:0,queued:false},'history must stay local even when loaded one row at a time');
      await only(state,[next,result]);
    });
  }

  check('#1 a real send cannot authorize an additional historical turn',async state=>{
    const tab=await open(state,site);
    await send(tab,site,turn(site,2,prompt));
    await find(state.link,prompt);
    await update(tab,site,turn(site,2,prompt,answer));
    await verifyPair(state.link,site,prompt,answer);
    await insert(tab,site,turn(site,3,'NEVER_ARCHIVE restored tail','NEVER_ARCHIVE restored reply'));
    await foreground(tab);
    await control(state,tab,site);
    await only(state,[prompt,answer,next,result]);
  });

  check('control: a clicked send without durable row identity reports unsupported and fails closed',async state=>{
    const tab=await open(state,site);
    const ambiguous=site.name==='Doubao'?
      '<div data-testid="user-message" data-message-status="sent"><div data-testid="message_text_content">NEVER_ARCHIVE unknown</div></div>':
      '<user-query aria-busy="false"><div class="query-text">NEVER_ARCHIVE unknown</div></user-query>';
    await send(tab,site,ambiguous);
    await foreground(tab);
    const popup=await state.browser.popup();
    await popup.status(/unsupported|unrecognized/i);
    await popup.dismiss();
    assert.equal(state.link.attempts.length,0);
    assert.ok(!(await storage(state.browser)).includes(secrets));
    await tab.navigate(site.url,chat(site),true);
    await tab.focus();
    await foreground(tab);
    await control(state,tab,site);
    await only(state,[next,result]);
  });

  check('#2 a mounted but hidden toolbar does not finalize a stalled generation',async state=>{
    const tab=await open(state,site);
    await send(tab,site,turn(site,2,prompt));
    await find(state.link,prompt);
    const checkpoints=[];
    for(const partial of ['NEVER_ARCHIVE prefix','NEVER_ARCHIVE continued']){
      await update(tab,site,turn(site,2,prompt,partial,{phase:'hidden'}));
      await foreground(tab);
      checkpoints.push((await storage(state.browser)).includes(secrets));
    }
    await update(tab,site,turn(site,2,prompt,answer,{phase:'done'}));
    const [,reply]=await verifyPair(state.link,site,prompt,answer);
    assert.deepEqual((await state.link.history(reply)).map(r=>r.text),[answer],'partial versions are not originals');
    assert.deepEqual(checkpoints,[false,false]);
    await only(state,[prompt,answer]);
  });

  check('#2 an unconfirmed user bubble plus a pending reply cannot prove send success',async state=>{
    const tab=await open(state,site);
    const failed='NEVER_ARCHIVE unsent question';
    await send(tab,site,turn(site,2,failed,'NEVER_ARCHIVE waiting',{status:null,phase:'stream'}));
    await foreground(tab);
    await update(tab,site,turn(site,2,failed,undefined,{status:'failed'}));
    await foreground(tab);
    await control(state,tab,site);
    await only(state,[next,result]);
  });

  for(const phase of ['stopped','error']){
    check('#2 '+phase+' with a visible failure state and inactive spinner is not a final answer',async state=>{
      const tab=await open(state,site);
      await send(tab,site,turn(site,2,prompt));
      await find(state.link,prompt);
      await update(tab,site,turn(site,2,prompt,'NEVER_ARCHIVE fragment',{phase:'stream'}));
      await foreground(tab);
      await update(tab,site,turn(site,2,prompt,'NEVER_ARCHIVE incomplete',{phase}));
      await foreground(tab);
      await control(state,tab,site);
      await only(state,[prompt,next,result]);
    });
  }

  for(const scenario of ['new conversation URL','bodyless loading row','reply first seen after refocus']){
    check('#3 '+scenario,async state=>{
      const entry=scenario==='new conversation URL',loading=scenario==='bodyless loading row';
      const tab=await open(state,site,{entry,empty:entry});
      await send(tab,site,loading?turn(site,2,prompt,'',{phase:'placeholder'}):turn(site,2,prompt));
      if(entry){
        // The user bubble is rendered before the server assigns the SPA ID.
        await foreground(tab);
        assert.equal(state.link.attempts.length,0,'no write under an unassigned URL');
        await tab.evaluate('history.pushState({},"",'+JSON.stringify(site.url)+')');
      }else if(!loading){
        await find(state.link,prompt);
        const cover=await state.browser.page(articleUrl,article());
        await eventually(()=>tab.evaluate('document.hidden'),'chat hidden');
        await cover.close();
        await tab.focus();
      }
      await foreground(tab);
      await update(tab,site,turn(site,2,prompt,answer));
      await foreground(tab);
      await control(state,tab,site);
      await only(state,[prompt,answer,next,result]);
      const [first]=await verifyPair(state.link,site,prompt,answer);
      assert.notEqual(first.providerMeta.browser.turnId,(await find(state.link,next)).providerMeta.browser.turnId);
    });
  }

  check('control: background completion of an already confirmed turn stays out after refocus',async state=>{
    const tab=await open(state,site);
    await send(tab,site,turn(site,2,prompt));
    await find(state.link,prompt);
    const cover=await state.browser.page(articleUrl,article());
    await eventually(()=>tab.evaluate('document.hidden'),'chat hidden');
    await update(tab,site,turn(site,2,prompt,'NEVER_ARCHIVE background reply'));
    await sleep(1600);
    assert.equal(await tab.evaluate('document.hidden'),true);
    await cover.close();
    await tab.focus();
    await foreground(tab);
    await control(state,tab,site);
    await only(state,[prompt,next,result]);
  });

  check('#8 late prompt confirmation cannot reverse the turn in Library',async state=>{
    const tab=await open(state,site);
    await send(tab,site,turn(site,2,prompt,answer,{status:'sending'}));
    await foreground(tab);
    await update(tab,site,turn(site,2,prompt,answer));
    const rows=await verifyPair(state.link,site,prompt,answer);
    await only(state,[prompt,answer]);
    await conversationView(state.link,rows);
    assert.ok(rows[0].providerMeta.browser.order<rows[1].providerMeta.browser.order);
  });
}
