require('./fixture-background.cjs');
require('./fixture-language.cjs');
/** Real Chromium/Electron HTTP/1.1 E2E journey verifying that opening a cold
 * image-heavy Library view does not head-of-line block navigating to other lazy pages. */
const {app,BrowserWindow}=require('electron');
const {mkdtempSync,readFileSync,writeFileSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {resolve,join}=require('node:path');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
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

  const {url,token}=conn;
  const headers={Authorization:'Bearer '+token};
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

  await win.loadURL(url);
  await js(`sessionStorage.setItem('mote.connection',${JSON.stringify(JSON.stringify({token,viewScope:randomUUID()}))});location.hash='#/library?view=segments';location.reload();`);
  await until(()=>js(`document.querySelector('[data-page="archive"][data-session="ready"]') && document.querySelectorAll('.session-card').length >= 1`),'Library segments ready');

  // Open the 16-image session to trigger a cold thumbnail burst over real Chromium HTTP/1.1.
  await js(`document.querySelector('.session-card').click()`);
  await until(()=>js(`document.querySelectorAll('.session-image').length >= 10`),'16 cold session images mounted');
  await until(async()=>(await getMetrics()).mediaTotal>=1,'cold thumbnails started loading');

  // Immediately navigate to a cold lazy page (#/feed) while thumbnails are still in flight.
  const navStart=Date.now();
  await js(`location.hash='#/feed'`);
  await until(()=>js(`document.querySelector('[data-page="assistantFeed"][data-session="ready"]') && !document.querySelector('[data-page-loading]')`),'Feed lazy page rendered');
  const navToFeedMs=Date.now()-navStart;

  // Navigate to a second cold lazy page (#/goals).
  const navGoalsStart=Date.now();
  await js(`location.hash='#/goals'`);
  await until(()=>js(`document.querySelector('[data-page="assistantGoals"][data-session="ready"]') && !document.querySelector('[data-page-loading]')`),'Goals lazy page rendered');
  const navToGoalsMs=Date.now()-navGoalsStart;

  const metricsAfterNav=await getMetrics();
  assert.ok(metricsAfterNav.mediaPeak<=2,`expected Chromium media lane peak <= 2 concurrent thumbnails, got ${metricsAfterNav.mediaPeak}`);
  assert.ok(navToFeedMs<2500,`expected switching to cold Feed page < 2500ms during cold thumbnail burst, got ${navToFeedMs}ms`);
  assert.ok(navToGoalsMs<2500,`expected switching to cold Goals page < 2500ms, got ${navToGoalsMs}ms`);

  // Return to Library segments, wait for all visible-in-viewport thumbnails to finish loading, then leave and return to verify session LRU reuse.
  await js(`location.hash='#/library?view=segments'`);
  await until(()=>js(`document.querySelectorAll('.session-card').length >= 1`),'return to segments');
  await js(`document.querySelector('.session-card').click()`);
  await until(()=>js(`document.querySelectorAll('.session-image img').length >= 6`),'visible thumbnails rendered in Chromium');
  // Wait for the visible viewport's queued 2-at-a-time thumbnail wave to finish completely.
  let stableCount=0,prevCount=-1;
  await until(async()=>{
    const count=await js(`document.querySelectorAll('.session-image img').length`);
    const m=await getMetrics();
    if(m.mediaActive===0&&count===prevCount&&count>=6){stableCount++;return stableCount>=4;}
    prevCount=count;stableCount=0;return false;
  },'visible thumbnails settled');
  const renderedCount=await js(`document.querySelectorAll('.session-image img').length`);
  const mediaTotalLoaded=(await getMetrics()).mediaTotal;

  // Switch away and back; all visible thumbnails must come from session Blob LRU with ZERO additional fetches.
  await js(`location.hash='#/goals'`);
  await until(()=>js(`!!document.querySelector('[data-page="assistantGoals"][data-session="ready"]')`),'away to goals');
  await js(`location.hash='#/library?view=segments'`);
  await until(()=>js(`document.querySelectorAll('.session-card').length >= 1`),'back to segments');
  await js(`document.querySelector('.session-card').click()`);
  await until(()=>js(`document.querySelectorAll('.session-image img').length >= ${renderedCount}`),'revisited thumbnails rendered');
  await delay(200);
  const mediaTotalRevisit=(await getMetrics()).mediaTotal;
  assert.equal(mediaTotalRevisit,mediaTotalLoaded,`expected revisit to reuse session LRU cache with zero extra requests (before=${mediaTotalLoaded}, after=${mediaTotalRevisit}, rendered=${renderedCount})`);
  assert.equal(consoleErrors.length,0,'unexpected renderer console errors: '+consoleErrors.join('; '));

  console.log(JSON.stringify({
    status:'passed',
    actualElectronRenderer:true,
    fixtureOnly:true,
    mediaPeak:metricsAfterNav.mediaPeak,
    mediaTotalLoaded,
    mediaTotalRevisit,
    navToFeedMs,
    navToGoalsMs,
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
