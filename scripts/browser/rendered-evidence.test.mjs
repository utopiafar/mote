import assert from 'node:assert/strict';
import {chat,send,sites,turn,update} from './chat-render-fixture.mjs';
import {clean,foreground,journey,readingWindow,start} from './observation-fixture.mjs';
import {storage,waitForRow} from './popup-fixture.mjs';
import {articleUrl,question,secrets} from './site-fixtures.mjs';

const lead='Use this calibration string.',end='Keep the entire string.';
const short='const prism = 17;';
const long='const prism = "'+'violet'.repeat(32)+'optical-end";';
function example(line,overflow){
  return '<p>'+lead+'</p><pre style="inline-size:min(34ch,80vw);white-space:pre;font:1rem/2 monospace;overflow-y:visible;overflow-x:'
    +overflow+'"><code>'+line+'<span hidden>NEVER_ARCHIVE hidden code</span></code></pre>'
    +'<details><summary aria-label="More notes"></summary><p>NEVER_ARCHIVE folded notes</p></details>'
    +'<p>'+end+'</p>';
}

// Test the actual generated layout. The first glyph is exposed, the last
// glyph of a long line has a layout box outside the scrollport, and the
// code has never been scrolled. No fixed viewport or font metrics.
async function checkCode(tab,overflow,wide){
  const rendered=await tab.evaluate('(()=>{const box=document.querySelector("pre"),rect=box.getBoundingClientRect(),'
    +'node=box.querySelector("code").firstChild,r=document.createRange();'
    +'function glyph(i){r.setStart(node,i);r.setEnd(node,i+1);return r.getBoundingClientRect()}'
    +'const first=glyph(0),last=glyph(node.length-1);'
    +'return {overflow:getComputedStyle(box).overflowX,atStart:box.scrollLeft===0,'
    +'firstVisible:box.contains(document.elementFromPoint((first.left+first.right)/2,(first.top+first.bottom)/2)),'
    +'lastRendered:last.width>0&&last.height>0,outside:last.left>=rect.right,'
    +'folded:!document.querySelector("details").open}})()');
  assert.deepEqual(rendered,{overflow,atStart:true,firstVisible:true,lastRendered:true,outside:wide,folded:true});
  if(wide&&overflow==='auto')
    assert.equal(await tab.evaluate('((box)=>box.scrollWidth>box.clientWidth)(document.querySelector("pre"))'),true);
}

for(const site of sites){
  for(const wide of [false,true]){
    journey(site.name+(wide?' entire horizontally scrollable code':' control: short code')+' in a finalized reply',async state=>{
      const {link}=state,tab=await start(state,site.url,chat(site,true));
      const prompt='Show the calibration example.',line=wide?long:short;
      await send(tab,site,turn(site,2,prompt));
      const user=await waitForRow(link,r=>r.text===prompt,'confirmed code request');
      await update(tab,site,turn(site,2,prompt,example(line,'auto')));
      await checkCode(tab,'auto',wide);
      const assistant=await waitForRow(link,r=>r.providerMeta.browser.role==='assistant','final reply with code');
      const expected=[lead,line,end].join('\n');
      assert.equal(assistant.providerMeta.browser.turnId,user.providerMeta.browser.turnId);
      assert.equal(assistant.providerMeta.browser.final,true);
      assert.equal(assistant.text,expected,'retain the complete code line between the two paragraphs');
      assert.deepEqual((await link.history(assistant)).map(row=>row.text),[expected]);
      assert.deepEqual(link.attempts.map(call=>call.item.text),[prompt,expected]);
      await clean(state);
    });
  }

  journey(site.name+' a clipped code line with no scrolling affordance cannot yield a partial final',async state=>{
    const {browser,link}=state,tab=await start(state,site.url,chat(site,true));
    const prompt='Show the source.',next='A new question.';
    await send(tab,site,turn(site,2,prompt));
    await waitForRow(link,r=>r.text===prompt,'confirmed prompt before clipped reply');
    await update(tab,site,turn(site,2,prompt,example(long,'clip')));
    await checkCode(tab,'clip',true);
    await foreground(tab);
    await send(tab,site,turn(site,3,next));
    await waitForRow(link,r=>r.text===next,'visible send after an incomplete reply');
    assert.deepEqual(link.attempts.map(call=>call.item.text),[prompt,next],'never submit a partial or hidden reply');
    assert.deepEqual((await link.rows()).map(row=>row.text).sort(),[prompt,next].sort());
    assert.ok(!(await storage(browser)).includes(lead),'no incomplete reply left queued');
    await clean(state);
  });
}

journey('control: an ordinary article excerpt stops at the visible edge of the same scrollable code',async state=>{
  const html='<title>Calibration</title><article><h1>Calibration</h1>'
    +example(long.replace('optical-end',secrets),'auto')+'</article>';
  const tab=await start(state,articleUrl,html);
  await checkCode(tab,'auto',true);
  const row=await waitForRow(state.link,r=>r.uri===articleUrl,'viewport-only code excerpt');
  assert.equal(row.providerMeta.browser.kind,'article');
  for(const piece of [lead,'const prism',end])assert.ok(row.text.includes(piece));
  assert.ok(!row.text.includes('violet'.repeat(32)),'unseen columns are outside the article excerpt');
  await clean(state);
});

// Two simultaneously visible answers. The smaller one is fully identifiable
// even when the dominant answer has conflicting identity signals.
function questionPage({id,permalink,zop},text){
  return '<title>Optics</title><h1>Refraction</h1><section class="AnswerItem"'
    +(id?' data-answer-id="'+id+'"':'')+' data-zop=\'{"type":"answer","itemId":'+zop+'}\'>'
    +(permalink?'<meta itemprop="url" content="'+question+'/answer/'+permalink+'">':'')
    +'<div class="RichContent-inner"><div class="RichText" style="min-height:32vh">'+text
    +' <a href="'+question+'/answer/71">Quoted answer</a></div></div></section>'
    +'<section class="AnswerItem" data-answer-id="72"><div class="RichContent-inner">'
    +'<div class="RichText" style="min-height:8vh">Adjacent zircon</div></div></section>';
}

async function visibleAnswers(tab){
  assert.equal(await tab.evaluate('(()=>{const rows=[...document.querySelectorAll(".RichText")];'
    +'const areas=rows.map(node=>{const r=node.getBoundingClientRect();'
    +'return r.top>=0&&r.bottom<=innerHeight&&node.contains(document.elementFromPoint('
    +'(r.left+r.right)/2,(r.top+r.bottom)/2))?r.height*r.width:0});'
    +'return areas.length===2&&areas[0]>areas[1]&&areas[1]>0})()'),true,'both answers visible with a clear dominant row');
}

for(const [label,id,zop] of [
  ['matching exact signals','51','"51"'],
  ['exact string with an unsafe numeric hint','9007199254740993','9007199254740993'],
]){
  journey('control: Zhihu '+label+' wins over the quoted answer',async state=>{
    const tab=await start(state,question,questionPage({id,permalink:id,zop},'Glass prism'));
    await visibleAnswers(tab);
    const row=await waitForRow(state.link,r=>r.text.includes('Glass prism'),'unambiguous answer');
    assert.equal(row.providerMeta.browser.answerId,id);
    assert.equal(row.uri,question+'/answer/'+id);
    assert.deepEqual(state.link.attempts.map(a=>a.item.uri),[row.uri]);
    await clean(state);
  });
}

for(const [label,identity] of [
  ['own ID and string metadata',{id:'51',zop:'"52"'}],
  ['permalink and safe numeric metadata',{permalink:'51',zop:'52'}],
]){
  journey('Zhihu conflicting '+label+' must not credit either answer or its neighbour',async state=>{
    const {browser,link}=state;
    const tab=await start(state,question,questionPage(identity,'NEVER_ARCHIVE conflicting answer'));
    await visibleAnswers(tab);
    link.setMode('hold');
    let before;
    try{
      await foreground(tab,readingWindow);
      await visibleAnswers(tab);
      const saved=await storage(browser);
      before={writes:link.attempts.map(a=>a.item.providerMeta.browser.answerId),
        queued:saved.includes(secrets)||saved.includes('Adjacent zircon')};
    }finally{link.setMode('online');}
    const since=await tab.evaluate('(()=>{const now=performance.now();document.querySelector(".AnswerItem").remove();return now})()');
    const next=await waitForRow(link,r=>r.text.includes('Adjacent zircon'),'neighbour earns its own dwell after becoming dominant');
    const elapsed=await tab.evaluate('performance.now()')-since;
    assert.deepEqual(before,{writes:[],queued:false},'no dwell or upload for the ambiguous foreground interval');
    assert.equal(next.uri,question+'/answer/72');
    const {answerId,foregroundMs}=next.providerMeta.browser;
    assert.equal(answerId,'72');
    assert.ok(foregroundMs>=2000&&foregroundMs<=elapsed,'only the independent foreground interval counts');
    assert.deepEqual(link.attempts.map(a=>a.item.uri),[next.uri]);
    assert.deepEqual((await link.rows()).map(row=>row.captureId),[next.captureId]);
    await clean(state);
  });
}
