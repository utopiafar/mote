require('./fixture-background.cjs');
require('./fixture-language.cjs');
/** Real renderer + isolated host receipts, generated originals, no providers or personal screenshots. */
const {app,BrowserWindow}=require('electron');
const {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os'),{resolve,join}=require('node:path'),{spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const repo=resolve(__dirname,'..'),root=mkdtempSync(join(tmpdir(),'mote-activity-ui-')),out=join(repo,'.mote/activity-ui');
mkdirSync(out,{recursive:true});app.setPath('userData',join(root,'browser'));app.on('window-all-closed',()=>{});
let server,window;const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){const end=Date.now()+25000;while(Date.now()<end){if(await fn())return;await delay(80);}throw Error('Timed out: '+label);}
async function run(){
 await app.whenReady();const connectionFile=join(root,'connection.json');server=spawn(process.execPath,[join(repo,'scripts/operations-fixture-server.mjs'),connectionFile,'--activity'],{cwd:repo,env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['ignore','ignore','pipe']});let failure='';server.stderr.on('data',buffer=>failure+=buffer);
 let connection;await until(()=>{if(server.exitCode!==null)throw Error(failure);try{connection=JSON.parse(readFileSync(connectionFile,'utf8'));return Boolean(connection.url&&connection.token);}catch{return false;}},'fixture server');const {url,token}=connection;
 const headers={Authorization:'Bearer '+token},read=async path=>{const response=await fetch(url+path,{headers});assert(response.ok,path);return response.json();};
 const inspectorPath='/api/plugin-builds/bundled%3Aagent-view',build=await read(inspectorPath);
 assert.equal(build.observed,'stopped');
 const enable=await fetch(url+inspectorPath,{method:'PATCH',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({
  expectedRevision:build.revision,operationId:require('node:crypto').randomUUID(),selection:{packageId:build.packageId,version:build.version,configurationRevision:0},
 })});
 assert.equal(enable.status,200);assert.equal((await enable.json()).observed,'active');
 const actual=await read('/api/work-activity/memory-source%3Agenerated-activity-diaries');assert.equal(actual.progress.total,4);assert.equal(actual.progress.completed,1);assert.equal(actual.branches.length,2);
 window=new BrowserWindow({width:1360,height:1000,show:false,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});const wc=window.webContents,errors=[];wc.on('console-message',(_event,level,message)=>{if(level>=3)errors.push(message);});const js=code=>wc.executeJavaScript(code);
 const click=label=>until(()=>js(`(()=>{const button=[...document.querySelectorAll('button')].find(button=>button.getClientRects().length&&button.textContent.trim()===${JSON.stringify(label)});if(!button||button.disabled)return false;button.click();return true;})()`),'button '+label);
 const expand=async name=>{
  const selector=JSON.stringify('[data-activity-section="'+name+'"]');
  await until(()=>js(`!!document.querySelector(${selector})`),'section '+name);
  await js(`{const panel=document.querySelector(${selector});if(!panel.open)panel.querySelector('summary').click()}`);
  await until(()=>js(`document.querySelector(${selector})?.open`),'expanded '+name);
 };
 const screenshot=async name=>{await delay(100);await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');assert(await js('document.documentElement.scrollWidth<=innerWidth'),'page overflow '+name);writeFileSync(join(out,name+'.png'),(await wc.capturePage()).toPNG());};
 await window.loadURL(url);await js(`sessionStorage.setItem('mote.connection',${JSON.stringify(JSON.stringify({token,viewScope:require('node:crypto').randomUUID()}))});location.hash='#/preferences';location.reload();`);
 await until(()=>js(`[...document.querySelectorAll('.content button')].some(button=>button.textContent.includes('后台任务'))`),'Background tasks in Settings');
 await js(`[...document.querySelectorAll('.content button')].find(button=>button.textContent.includes('后台任务')).click()`);
 await until(()=>js(`location.hash.startsWith('#/activity')&&document.querySelector('.content h1')?.textContent==='后台任务'&&document.querySelectorAll('.activity-card').length>=3`),'Activity login');
 assert(await js(`!document.querySelector('.activity-advanced').open`),'Advanced is folded');assert(await js(`!document.querySelector('.operation-title')`),'technical operations are progressively disclosed');
 await screenshot('activity-desktop');window.setSize(390,844);await screenshot('activity-mobile');window.setSize(1360,1000);
 await js(`document.querySelector('.activity-card').click()`);await until(()=>js(`!!document.querySelector('.activity-detail h1')`),'work detail');
 // Open the memory work by its stable ID instead of relying on activity order.
 await js(`location.hash='#/activity?work=memory-source%3Agenerated-activity-diaries'`);await until(()=>js(`document.querySelector('.activity-detail h1')?.textContent==='整理 合成日记 的记忆'`),'memory goal');
 assert(await js(`document.body.innerText.includes('已处理 1 / 4 条资料')`));assert(await js(`document.querySelector('progress').value===1&&document.querySelector('progress').max===4`),'actual distinct-item progress');
 await screenshot('work-overview-desktop');window.setSize(390,844);await screenshot('work-overview-mobile');window.setSize(1360,1000);
 await expand('branches');await until(()=>js(`document.querySelectorAll('.activity-branch').length===2`),'branches');await screenshot('work-branches-desktop');window.setSize(390,844);await screenshot('work-branches-mobile');window.setSize(1360,1000);
 await fetch(url+'/api/fixture/activity-complete',{method:'POST',headers});await until(()=>js(`document.body.innerText.includes('已处理 3 / 4 条资料')`),'host coverage update');assert(await js(`document.querySelector('progress').value===3&&document.querySelector('progress').max===4`),'unassigned input remains unfinished');
 await until(()=>js(`!!document.querySelector('.activity-detail')&&!document.querySelector('.activity-results')`),'no saved artifacts for zero candidates');
 await expand('evidence');await until(()=>js(`document.querySelectorAll('.activity-proof').length===3`),'evidence links');await screenshot('work-evidence-desktop');window.setSize(390,844);await screenshot('work-evidence-mobile');window.setSize(1360,1000);
 await js(`document.querySelector('.activity-proof[aria-label="来源资料 1"]').click()`);await until(()=>js(`!!document.querySelector('[role="dialog"]')&&document.body.innerText.includes('Generated diary evidence')`),'generated original evidence');await js(`document.querySelector('[role="dialog"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);await until(()=>js(`!document.querySelector('[role="dialog"]')`),'evidence dialog closes');
 await click('查看 Agent 可访问范围');await until(()=>js(`document.querySelector('.content h1')?.textContent==='Agent 视角'`),'Agent Inspector');
 await until(()=>js(`!!document.querySelector('.agent-browser .agent-tree')`),'read-only scope view');
 await js(`location.hash='#/activity?work=query%3Agenerated-activity-query'`);await until(()=>js(`!!document.querySelector('.activity-detail')&&document.body.innerText.includes('交叉核对')`),'semantic query work');assert.equal(await js(`document.querySelectorAll('.activity-detail progress').length`),0,'open-ended work has no invented percentage');await screenshot('query-work-desktop');window.setSize(390,844);await screenshot('query-work-mobile');window.setSize(1360,1000);
 await expand('technical');await click('查看 Agent 实际输入');await until(()=>js(`!!document.querySelector('.agent-recorded')`),'actual query input view');assert.equal(await js(`new URLSearchParams(location.hash.split('?')[1]).get('runId')`),'generated-activity-query');
 await until(()=>js(`document.querySelector('.agent-recorded-content')?.innerText.includes('Generated candidate')`),'automatic run read');
 const timeline=await js(`document.querySelector('.agent-recorded-content').innerText`);
 for(const label of ['Generated inspector question','Generated delivered context','Generated diary evidence 0','模型候选输出','打开这次回答的原始依据'])assert(timeline.includes(label),label);
 assert.equal(await js(`document.querySelector('.agent-event-details').open`),false);
 assert.equal(await js(`document.querySelector('.agent-final-heading a').getAttribute('href')`),'#/activity?work=query%3Agenerated-activity-query');
 await screenshot('agent-run-desktop');window.setSize(390,844);await screenshot('agent-run-mobile');window.setSize(1360,1000);
 await js(`document.querySelector('.agent-final-heading a').click()`);await until(()=>js(`!!document.querySelector('.activity-detail')`),'query return');await expand('technical');await click('技术执行记录');await until(()=>js(`document.querySelector('.content h1')?.textContent==='处理任务'`),'existing technical Processing');await screenshot('technical-processing-desktop');
 await js(`location.hash='#/activity'`);await until(()=>js(`document.querySelector('.content h1')?.textContent==='后台任务'`),'Activity return');await click('需要处理');await until(()=>js(`document.querySelectorAll('.activity-card').length===1`),'needs attention filter');await click('已完成');await until(()=>js(`document.querySelectorAll('.activity-card').length===10`),'completed filter');await screenshot('completed-desktop');await click('进行中');
 await js(`document.querySelector('.activity-advanced').open=true`);await until(()=>js(`!![...document.querySelectorAll('.activity-advanced button')].find(button=>button.textContent==='技术执行记录')`),'Advanced entry');
 // Language is a settings control; switch there and return to the work under test.
 await js(`location.hash='#/preferences/session'`);await until(()=>js(`!!document.querySelector('select[aria-label="界面语言"]')`),'settings language control');
 await js(`window.confirm=()=>true;const select=document.querySelector('select[aria-label="界面语言"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,'en');select.dispatchEvent(new Event('change',{bubbles:true}));`);await until(()=>js(`document.documentElement.lang==='en'&&!!document.querySelector('.language-selector select')`),'English preferences');await js(`location.hash='#/activity'`);await until(()=>js(`document.querySelector('.content h1')?.textContent==='Background tasks'`),'English Activity');await screenshot('activity-english-desktop');window.setSize(390,844);await screenshot('activity-english-mobile');
 await js(`location.hash='#/activity?work=memory-source%3Agenerated-activity-diaries'`);await until(()=>js(`!!document.querySelector('.activity-detail h1')&&document.body.innerText.includes('Processed 3 / 4 records')`),'English work');await screenshot('work-english-mobile');window.setSize(1360,1000);await screenshot('work-english-desktop');
 // The shell's date and mobile input minimums must fit inside the Pulse toolbar.
 await js("location.hash='#/life-pulse'");
 await until(()=>js("!!document.querySelector('.lp-select select')"),'Life Pulse comparison control');
 for(const width of [390,1440]){
  window.setContentSize(width,width===390?844:900);
  await until(()=>js(`window.innerWidth===${width}`),'Pulse viewport '+width);
  for(const selector of ['.lp-period input','.lp-select select']){
   const fits=await js(`(()=>{const el=document.querySelector(${JSON.stringify(selector)}),r=el.getBoundingClientRect(),p=el.parentElement.getBoundingClientRect();
    return r.width>0&&r.height>0&&r.left>=p.left-1&&r.right<=p.right+1&&r.top>=p.top-1&&r.bottom<=p.bottom+1})()`);
   assert(fits,`${selector} exceeds its label at ${width}px`);
  }
 }
 assert.equal(errors.length,0,'renderer errors: '+errors.join('\n'));const report={ok:true,fixtureOnly:true,physicalDevice:false,liveModels:false,checks:['Life Pulse toolbar at 390/1440','Settings to Background tasks navigation','390/1360 responsive layout','actual distinct-item coverage','unassigned inputs remain pending','goal/branches/results/evidence/details','zero candidate results','real generated original evidence','Agent Inspector navigation and recorded run timeline','semantic query stages without percent','existing Processing behind Advanced','state filters','English layout','no console errors'],screenshots:out};writeFileSync(join(out,'report.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
}
run().catch(async error=>{console.error(error);if(window){writeFileSync(join(out,'failure.png'),(await window.webContents.capturePage()).toPNG());console.error((await window.webContents.executeJavaScript('document.body.innerText')).slice(-3000));}process.exitCode=1;}).finally(async()=>{window?.destroy();if(server&&server.exitCode===null){server.kill('SIGTERM');await Promise.race([new Promise(resolve=>server.once('exit',resolve)),delay(2000)]);if(server.exitCode===null)server.kill('SIGKILL');}rmSync(root,{recursive:true,force:true});app.exit(process.exitCode||0);});
