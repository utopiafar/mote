require('./fixture-background.cjs');
require('./fixture-language.cjs');
/** Real Chromium/Electron HTTP/1.1 E2E journey verifying end-to-end Central client anti-HoL guarantees:
 * 1. Cold 16-image Library burst caps media lane concurrency (<= 2) and never blocks cold lazy page switches.
 * 2. Concurrent 5 MiB async file streaming preserves exact SHA-256 while keeping /api/nav-state P95 < 200ms.
 * 3. Opening a cold mote.file Material loads /source-view directly with zero redundant /read waterfall.
 * 4. Revisiting the cold image session reuses the session Blob LRU with zero extra thumbnail requests.
 * 5. Zero renderer console errors and zero server GET /api/* event-loop stalls (>= 100ms active ELU). */
const {app,BrowserWindow}=require('electron');
const {mkdtempSync,readFileSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {resolve,join}=require('node:path');
const {spawn}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');

const repo=resolve(__dirname,'..');
const root=mkdtempSync(join(tmpdir(),'mote-hol-e2e-'));
app.setPath('userData',join(root,'browser'));
app.on('window-all-closed',()=>{});

let server,win;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,timeoutMs=25000){
  const end=Date.now()+timeoutMs;
  while(Date.now()<end){
    if(await fn())return;
    await delay(40);
  }
  throw Error('Timed out waiting for: '+label);
}

async function run(){
  await app.whenReady();
  const connFile=join(root,'connection.json');
  server=spawn(process.execPath,[join(repo,'scripts/hol-e2e-fixture-server.mjs'),join(root,'vault'),connFile],{
    cwd:repo,
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},
    stdio:['ignore','ignore','pipe'],
  });
  let stderr='';
  server.stderr.on('data',chunk=>{stderr+=chunk.toString();});

  let conn;
  await until(()=>{
    if(server.exitCode!==null)throw Error('Fixture server exited: '+stderr);
    try{conn=JSON.parse(readFileSync(connFile,'utf8'));return Boolean(conn.url&&conn.token);}catch{return false;}
  },'fixture server startup');

  const {url,token,fileId,fileSha256,fileBytesLength,materialRef,materialParagraph}=conn;
  const headers={Authorization:'Bearer '+token,'x-mote-ingress-version':'2'};
  const getMetrics=async()=>{const r=await fetch(url+'/api/fixture/metrics',{headers});assert.equal(r.status,200);return r.json();};

  win=new BrowserWindow({
    width:1360,
    height:900,
    show:false,
    webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false},
  });
  const wc=win.webContents;
  const consoleErrors=[];
  wc.on('console-message',(_e,level,message)=>{if(level>=3)consoleErrors.push(message);});
  const js=code=>wc.executeJavaScript(code);

  // Journey 1: Cold 16-image view + immediate lazy page switches (Feed, Goals, Memory, Preferences).
  await win.loadURL(url);
  await js(`sessionStorage.setItem('mote.connection',${JSON.stringify(JSON.stringify({token,viewScope:randomUUID()}))});location.hash='#/library?view=segments';location.reload();`);
  await until(()=>js(`document.querySelector('[data-page="archive"][data-session="ready"]') && document.querySelectorAll('.session-card').length >= 1`),'Library segments ready');

  await js(`document.querySelector('.session-card').click()`);
  await until(()=>js(`document.querySelectorAll('.session-image').length >= 10`),'16 cold session images mounted');
  await until(async()=>(await getMetrics()).mediaTotal>=1,'cold thumbnails started loading');

  const measureNav=async(hash,pageId)=>{
    const start=Date.now();
    await js(`location.hash=${JSON.stringify(hash)}`);
    await until(()=>js(`document.querySelector('[data-page=${JSON.stringify(pageId)}][data-session="ready"]') && !document.querySelector('[data-page-loading]')`),`${pageId} lazy page rendered`);
    return Date.now()-start;
  };

  const navToFeedMs=await measureNav('#/feed','assistantFeed');
  const navToGoalsMs=await measureNav('#/goals','assistantGoals');
  const navToMemoryMs=await measureNav('#/assistant/memory','assistantMemory');
  const navToPreferencesMs=await measureNav('#/preferences','about');

  const metricsAfterNav=await getMetrics();
  assert.ok(metricsAfterNav.mediaPeak<=2,`expected Chromium media lane peak <= 2 concurrent thumbnails, got ${metricsAfterNav.mediaPeak}`);
  assert.ok(navToFeedMs<2500,`expected switching to cold Feed page < 2500ms during cold thumbnail burst, got ${navToFeedMs}ms`);
  assert.ok(navToGoalsMs<2500,`expected switching to cold Goals page < 2500ms, got ${navToGoalsMs}ms`);
  assert.ok(navToMemoryMs<2500,`expected switching to cold Memory page < 2500ms, got ${navToMemoryMs}ms`);
  assert.ok(navToPreferencesMs<2500,`expected switching to cold Preferences page < 2500ms, got ${navToPreferencesMs}ms`);

  // Journey 2: Concurrent 5 MiB async file streaming + rapid /api/nav-state & /api/storage-statistics reads.
  const navStateLatencies=[];
  const streamPromise=(async()=>{
    const res=await fetch(`${url}/api/files/${encodeURIComponent(fileId)}/content`,{headers});
    assert.equal(res.status,200);
    const buf=Buffer.from(await res.arrayBuffer());
    assert.equal(buf.length,fileBytesLength);
    assert.equal(createHash('sha256').update(buf).digest('hex'),fileSha256);
  })();
  const concurrentReadsPromise=(async()=>{
    const storageRes=await fetch(`${url}/api/storage-statistics`,{headers});
    assert.equal(storageRes.status,200);
    for(let i=0;i<8;i++){
      const t0=performance.now();
      const res=await fetch(`${url}/api/nav-state`,{headers});
      assert.equal(res.status,200);
      await res.text();
      navStateLatencies.push(performance.now()-t0);
    }
  })();
  await Promise.all([streamPromise,concurrentReadsPromise]);
  navStateLatencies.sort((a,b)=>a-b);
  const navStateP95Ms=Math.round(navStateLatencies[Math.min(navStateLatencies.length-1,Math.floor(navStateLatencies.length*0.95))]*10)/10;
  assert.ok(navStateP95Ms<200,`expected concurrent /api/nav-state P95 < 200ms during 5 MiB stream, got ${navStateP95Ms}ms`);

  // Journey 3: Cold mote.file Material detail loads /source-view directly without redundant /read waterfall.
  const metricsBeforeMaterial=await getMetrics();
  await js(`location.hash='#/library?view=materials&sourceId=hol-files-source'`);
  await until(()=>js(`!!document.querySelector('[data-reference=${JSON.stringify(materialRef)}]')`),'seeded mote.file Material listed').catch(async err=>{
    const diag=await js(`({hash:location.hash,page:document.querySelector('[data-page]')?.getAttribute('data-page'),refs:[...document.querySelectorAll('[data-reference]')].map(e=>e.getAttribute('data-reference')).slice(0,5),text:(document.body.textContent||'').slice(0,400)})`);
    throw Error(err.message+' | dom='+JSON.stringify(diag));
  });
  await js(`document.querySelector('[data-reference=${JSON.stringify(materialRef)}]').click()`);
  await until(()=>js(`(document.querySelector('.source-material-blocks')?.textContent||'').includes(${JSON.stringify(materialParagraph)})`),'source-view decoded paragraph rendered');
  await delay(150);
  const metricsAfterMaterial=await getMetrics();
  assert.ok(metricsAfterMaterial.materialSourceViewCalls>metricsBeforeMaterial.materialSourceViewCalls,'expected /source-view to be called for mote.file detail');
  assert.equal(metricsAfterMaterial.materialReadCalls,metricsBeforeMaterial.materialReadCalls,'expected zero redundant /read calls before toggling raw structure');

  // Journey 4: Return to Library segments, settle visible thumbnails, leave and return to verify session Blob LRU reuse.
  await js(`location.hash='#/library?view=segments'`);
  await until(()=>js(`document.querySelectorAll('.session-card').length >= 1`),'return to segments');
  await js(`document.querySelector('.session-card').click()`);
  await until(()=>js(`document.querySelectorAll('.session-image img').length >= 6`),'visible thumbnails rendered in Chromium');
  let stableCount=0,prevCount=-1;
  await until(async()=>{
    const count=await js(`document.querySelectorAll('.session-image img').length`);
    const m=await getMetrics();
    if(m.mediaActive===0&&count===prevCount&&count>=6){stableCount++;return stableCount>=4;}
    prevCount=count;stableCount=0;return false;
  },'visible thumbnails settled');
  const renderedCount=await js(`document.querySelectorAll('.session-image img').length`);
  const mediaTotalLoaded=(await getMetrics()).mediaTotal;

  await js(`location.hash='#/goals'`);
  await until(()=>js(`!!document.querySelector('[data-page="assistantGoals"][data-session="ready"]')`),'away to goals');
  await js(`location.hash='#/library?view=segments'`);
  await until(()=>js(`document.querySelectorAll('.session-card').length >= 1`),'back to segments');
  await js(`document.querySelector('.session-card').click()`);
  await until(()=>js(`document.querySelectorAll('.session-image img').length >= ${renderedCount}`),'revisited thumbnails rendered');
  await delay(200);
  const finalMetrics=await getMetrics();
  assert.equal(finalMetrics.mediaTotal,mediaTotalLoaded,`expected revisit to reuse session LRU cache with zero extra requests (before=${mediaTotalLoaded}, after=${finalMetrics.mediaTotal}, rendered=${renderedCount})`);

  // Journey 5: Zero renderer console errors and zero server event-loop stalls across entire E2E run.
  assert.equal(consoleErrors.length,0,'unexpected renderer console errors: '+consoleErrors.join('; '));
  assert.equal(finalMetrics.eventLoopStalls.length,0,'unexpected GET /api/* event-loop stalls: '+JSON.stringify(finalMetrics.eventLoopStalls));

  console.log(JSON.stringify({
    status:'passed',
    actualElectronRenderer:true,
    fixtureOnly:true,
    mediaPeak:metricsAfterNav.mediaPeak,
    mediaTotalLoaded,
    mediaTotalRevisit:finalMetrics.mediaTotal,
    navToFeedMs,
    navToGoalsMs,
    navToMemoryMs,
    navToPreferencesMs,
    navStateP95Ms,
    materialSourceViewCalls:metricsAfterMaterial.materialSourceViewCalls-metricsBeforeMaterial.materialSourceViewCalls,
    materialReadCalls:metricsAfterMaterial.materialReadCalls-metricsBeforeMaterial.materialReadCalls,
    eventLoopStalls:finalMetrics.eventLoopStalls.length,
  }));
}

run().catch(err=>{
  console.error(err);
  process.exitCode=1;
}).finally(async()=>{
  win?.destroy();
  if(server&&server.exitCode===null){
    server.kill('SIGTERM');
    await Promise.race([new Promise(r=>server.once('exit',r)),delay(2000)]);
    if(server.exitCode===null)server.kill('SIGKILL');
  }
  rmSync(root,{recursive:true,force:true});
  app.exit(process.exitCode||0);
});
