import assert from 'node:assert/strict';
import {fixtureOrigin} from './bundle-fixture.mjs';
import {clean,foreground,journey,readingWindow,start} from './observation-fixture.mjs';
import {acknowledged,action,allowSite,denySite,pair,storage,waitForRow} from './popup-fixture.mjs';
import {article,articleUrl,question,secrets} from './site-fixtures.mjs';

for(const mode of ['denied','paused','sensitive form','site off','permission removed']){
  journey('reading control: '+mode+' for longer than a complete foreground dwell',async state=>{
    const {browser,link}=state;
    const tab=await browser.page(articleUrl,article('Before'));
    await pair(browser,link);
    if(mode==='denied')await denySite(browser,articleUrl);
    else{
      await allowSite(browser,articleUrl);
      await waitForRow(link,r=>r.text.includes('Before telescope'),'ordinary reading before '+mode);
      await acknowledged(browser);
    }
    const before=link.attempts.length;
    link.setMode('offline'); // Unexpected observations must remain detectable even without an ACK.
    if(mode==='paused')await action(browser,/^pause/i,/paused/i);
    if(mode==='site off')await allowSite(browser,articleUrl,false);
    if(mode==='permission removed')assert.equal(await browser.withdraw(fixtureOrigin+'/*'),true);
    const guarded=article(secrets).replace('</article>',mode==='sensitive form'?
      '<form><label>Passphrase<input type="password"></label><textarea>NEVER_ARCHIVE draft</textarea></form></article>':
      '</article>');
    await tab.navigate(fixtureOrigin+'/guarded',guarded);
    await tab.focus();
    await foreground(tab,readingWindow);
    assert.equal(link.attempts.length,before,'no upload attempt while '+mode);
    assert.ok(!(await storage(browser)).includes(secrets),'nothing held for later delivery');
    assert.equal((await link.rows()).length,mode==='denied'?0:1);
    link.setMode('online');
    await tab.navigate(fixtureOrigin+'/allowed',article('After'));
    if(mode==='paused')await action(browser,/^resume/i,/connected.*collector/i);
    else if(mode!=='sensitive form')await allowSite(browser,articleUrl);
    await tab.focus();
    await waitForRow(link,r=>r.text.includes('After telescope'),'ordinary reading after '+mode);
    await acknowledged(browser);
    assert.equal((await link.rows()).length,mode==='denied'?1:2);
    await clean(state);
  });
}

for(const scrolled of [false,true]){
  journey('#6 one text node clipped by two nested scrollers '+(scrolled?'after scrolling':'at rest'),async state=>{
    const visible=scrolled?2:0;
    const lines=Array.from({length:5},(_,i)=>i===visible?'Observed line '+i:'NEVER_ARCHIVE line '+i);
    const html='<style>*{scrollbar-width:none}#outer{height:24px;overflow:auto}#inner{height:72px;overflow:scroll}'
      +'#lines{white-space:pre;font:16px/24px monospace;margin:0}</style>'
      +'<main><article><h1>Optical bench</h1><p>Visible introduction</p>'
      +'<div id="outer"><div id="inner"><p id="lines">'+lines.join('\n')+'</p></div></div>'
      +'<details><summary>Appendix</summary><p>NEVER_ARCHIVE collapsed</p></details></article></main>';
    const {browser,link}=state;
    const tab=await browser.page(articleUrl,html);
    if(scrolled)await tab.evaluate('for(const el of document.querySelectorAll("#outer,#inner"))el.scrollTop=24');
    // Prove the fixture's clipping independently of the extension. All the
    // glyphs are in the viewport, but only one line can actually be hit.
    const geometry=await tab.evaluate('(()=>{const p=document.querySelector("#lines"),r=document.createRange();'
      +'r.selectNodeContents(p.firstChild);const lines=[...r.getClientRects()].filter(v=>v.width>0);'
      +'return {nodes:p.childNodes.length,inside:lines.filter(v=>v.top>0&&v.bottom<innerHeight).length,'
      +'shown:lines.map((v,i)=>document.elementFromPoint(v.left+2,(v.top+v.bottom)/2)===p?i:-1).filter(i=>i>=0)};})()');
    assert.deepEqual(geometry,{nodes:1,inside:5,shown:[visible]});
    await pair(browser,link);
    await allowSite(browser,articleUrl);
    const row=await waitForRow(link,r=>r.text.includes('Visible introduction'),'visible part of clipped article');
    assert.ok(row.text.includes(lines[visible]),'preserve the exposed line of the paragraph');
    assert.doesNotMatch(row.text,/NEVER_ARCHIVE/);
    await clean(state);
  });
}

// Keep numeric JSON lexemes as strings in the fixture generator. Neither ID
// is rounded before reaching the actual page.
function answer(label,{id,zop,permalink,quote}={}){
  const own=id?' data-answer-id="'+id+'"':'';
  const data=zop?' data-zop=\'{"type":"answer","itemId":'+zop+'}\'':'';
  return '<section class="List-item" style="min-height:125vh"><div class="AnswerItem"'+own+data+'>'
    +(permalink?'<meta itemprop="url" content="'+question+'/answer/'+permalink+'">':'')
    +'<div class="RichContent-inner"><div class="RichText ztext">'+label
    +(quote?' <a href="'+question+'/answer/'+quote+'">Referenced answer</a>':'')
    +'</div></div></div></section>';
}
const page=body=>'<title>Optics</title><h1>Which lens?</h1>'+body;
const match=label=>row=>row.text.includes(label);
async function advance(tab){
  await tab.evaluate('document.querySelectorAll(".AnswerItem")[1].scrollIntoView()');
  assert.equal(await tab.evaluate('document.querySelectorAll(".AnswerItem")[0].getBoundingClientRect().bottom<0'),true);
}
function identity(row,id){
  assert.equal(row.providerMeta.browser.answerId,id);
  assert.equal(row.uri,question+'/answer/'+id);
  assert.ok(row.providerMeta.browser.foregroundMs>=2000);
}

for(const [a,b] of [['51','52'],['9007199254740992','9007199254740993']]){
  journey((a==='51'?'control':'#9')+' Zhihu independent dwell and long-read revision for '+a+' and '+b,async state=>{
    const {link}=state;
    const tab=await start(state,question,page(answer('Crown glass',{id:a,zop:a,permalink:a})
      +answer('Flint glass',{id:b,zop:b,permalink:b,quote:a})));
    const first=await waitForRow(link,match('Crown glass'),'first foreground answer');
    identity(first,a);
    const since=Date.now();
    await advance(tab);
    const second=await waitForRow(link,match('Flint glass'),'second foreground answer');
    identity(second,b);
    assert.notEqual(first.externalId,second.externalId,'two distinct source originals');
    assert.ok(second.providerMeta.browser.foregroundMs<=Date.now()-since+500,'no inherited foreground time');
    const longer=await waitForRow(link,r=>r.externalId===second.externalId&&r.revision!==second.revision,
      'cumulative long read on second answer');
    identity(longer,b);
    assert.ok(longer.providerMeta.browser.foregroundMs>=10000);
    assert.ok(longer.providerMeta.browser.foregroundMs>second.providerMeta.browser.foregroundMs);
    assert.deepEqual((await link.history(longer)).map(r=>r.captureId),[longer.captureId,second.captureId]);
    assert.deepEqual((await link.history(first)).map(r=>r.captureId),[first.captureId]);
    assert.equal((await link.rows()).length,2);
    await clean(state);
  });
}

journey('#9 the structured answer permalink wins over an unrelated link in the quoted body',async state=>{
  const own='9007199254740993';
  await start(state,question,page(answer('Prism',{permalink:own,quote:'71'})));
  identity(await waitForRow(state.link,match('Prism'),'permalink-only answer'),own);
  await clean(state);
});

for(const [reason,fields] of [['body link alone',{quote:'71'}],['unsafe numeric ID alone',{zop:'9007199254740993'}]]){
  journey('#9 refuse ambiguous Zhihu identity from '+reason,async state=>{
    const {browser,link}=state;
    const tab=await start(state,question,page(answer('NEVER_ARCHIVE ambiguous',fields)
      +answer('Independent prism',{id:'72'})));
    await foreground(tab,readingWindow);
    const before={writes:link.attempts.length,queued:(await storage(browser)).includes(secrets)};
    await advance(tab);
    identity(await waitForRow(link,match('Independent prism'),'adjacent known answer'),'72');
    assert.deepEqual(before,{writes:0,queued:false});
    await clean(state);
  });
}
