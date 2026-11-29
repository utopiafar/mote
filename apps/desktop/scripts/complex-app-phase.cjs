require('../../../scripts/fixture-background.cjs');
const { app, BrowserWindow, safeStorage, shell } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { join, dirname } = require('node:path');
const { randomUUID } = require('node:crypto');
const statePath = process.env.MOTE_COMPLEX_STATE;
const phase = process.env.MOTE_COMPLEX_PHASE;
if (!statePath || !phase) throw new Error('This runner requires a generated fixture state and explicit phase');
const state = JSON.parse(readFileSync(statePath, 'utf8'));
// Exercise the real main/IPC browser handoff, loading its URL in a generated
// browser fixture instead of launching the user's browser or resurrecting the
// retired embedded window. Install before importing main's child_process API.
const opened = [];
const childProcess = require('node:child_process'), nativeExecFile = childProcess.execFile;
const promisify = require('node:util').promisify;
childProcess.execFile = function(file, args, ...rest) {
  if (file !== '/usr/bin/open') return nativeExecFile.call(this, file, args, ...rest);
  opened.push(args.at(-1));
  const callback = rest.at(-1);
  if (typeof callback === 'function') queueMicrotask(() => callback(null, '', ''));
  return { kill() {} };
};
childProcess.execFile[promisify.custom] = async (file, args, ...rest) => {
  if (file !== '/usr/bin/open') return promisify(nativeExecFile)(file, args, ...rest);
  opened.push(args.at(-1)); return { stdout: '', stderr: '' };
};
shell.openExternal = async url => { opened.push(url); };
const corpus = require('./complex-inputs.cjs')(state.marker);
app.setPath('userData', state.profile);
process.env.MOTE_PROFILE='default';
for(const key of ['MOTE_URL','MOTE_TOKEN','MOTE_ENV_FILE'])delete process.env[key];
const timeout = setTimeout(() => { process.stderr.write('Complex app phase timeout: ' + phase + '\n'); app.exit(1); }, phase === 'central' ? 180000 : 45000);
const nativeFetch = global.fetch;
const alteredReceipts = new Set();
if (phase === 'bad-ack') global.fetch = async (url, options) => {
  const response = await nativeFetch(url, options);
  if (/\/api\/captures(?:\/batch)?$/.test(String(url)) && response.ok) {
    const receipt = await response.json();
    const wrongId = 'synthetic-wrong-ack';
    const body=Array.isArray(receipt.results)?{...receipt,results:receipt.results.map(result=>({...result,id:wrongId}))}:{...receipt,id:wrongId};
    for(const result of Array.isArray(receipt.results)?receipt.results:[receipt])alteredReceipts.add(result.id);
    return new Response(JSON.stringify(body), { status: response.status, headers: { 'content-type': 'application/json' } });
  }
  return response;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function bounded(promise,label,maxMs=15000){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+' timed out')),maxMs);})]);}finally{clearTimeout(timer);}}
let handled = false; let phaseSucceeded = false;
function step(name){ process.stdout.write(JSON.stringify({phase,step:name,at:new Date().toISOString(),fixtureOnly:true})+'\n'); }
step('runner-started');
async function until(fn, maxMs = 15000) { const start = Date.now(); while (Date.now() - start < maxMs) { const value = await bounded(Promise.resolve().then(fn),'Fixture condition',Math.min(15000,maxMs-(Date.now()-start))); if (value) return value; await sleep(40); } throw new Error('Fixture condition did not become true'); }
function persist() { writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 }); }
app.on('browser-window-created', (_event, window) => {
  step('window-created');
  window.webContents.once('did-finish-load', () => {
    step('window-finished-load');
    if (handled || !window.webContents.getURL().startsWith('file:')) return;
    handled = true;
    const js = source => bounded(window.webContents.executeJavaScript(source),'Collector UI call');
    const noteValue = () => js('window.mote.noteDraft()');
    (async () => {
      step('waiting-for-note-controls');
      await until(() => js('typeof window.mote !== "undefined" && !document.querySelector("#note-text").disabled'));
      assert.equal((await js('window.mote.status()')).running, false);step('collector-controls-ready');
      if (phase === 'draft') {
        const initial = await noteValue(); state.draftId = initial.id;
        // Exercise actual DOM input and autosave; no screenshots are requested.
        for (const [index, item] of corpus[0].text.split('\n\n').entries()) {
          const text = corpus[0].text.split('\n\n').slice(0, index + 1).join('\n\n');
          await js(`document.querySelector('#note-text').value=${JSON.stringify(text)}; document.querySelector('#note-text').dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));`);
        }
        await js(`document.querySelector('#note-description').value=${JSON.stringify(corpus[0].description)}; document.querySelector('#note-description').dispatchEvent(new InputEvent('input',{bubbles:true}));`);
        // Quit without waiting for the most recent write: the app must drain pending note work.
        state.phases = ['draft-dom-input']; persist(); clearTimeout(timeout); phaseSucceeded = true; app.quit(); return;
      }
      if (phase === 'offline') {
        const restored = await noteValue(); assert.equal(restored.id, state.draftId); assert.equal(restored.text, corpus[0].text); assert.equal(restored.description, corpus[0].description);
        state.ids = [];
        for (const [index, input] of corpus.entries()) {
          if (index > 0) {
            await js(`document.querySelector('#note-text').value=${JSON.stringify(input.text)}; document.querySelector('#note-text').dispatchEvent(new InputEvent('input',{bubbles:true})); document.querySelector('#note-description').value=${JSON.stringify(input.description)}; document.querySelector('#note-description').dispatchEvent(new InputEvent('input',{bubbles:true}));`);
            await until(async () => (await noteValue()).text === input.text);
          }
          const before = await noteValue(); state.ids.push(before.id);
          await js('document.querySelector("#note-form").requestSubmit()');
          await until(async () => (await noteValue()).id !== before.id);
          await until(() => js('!document.querySelector("#note-text").disabled && document.querySelector("#save-note").disabled'));
        }
        assert.equal((await js('window.mote.status()')).queueDepth, corpus.length);
        // A new draft with identical text is permitted; no text keyword or content deduplication exists.
        const last = await noteValue(); assert.notEqual(last.id, state.ids.at(-1));
        state.phases.push('exit-rebuild-offline-save'); persist(); clearTimeout(timeout); phaseSucceeded = true; app.quit(); return;
      }
      const connection = JSON.parse(readFileSync(state.connectionPath, 'utf8'));
      if (phase === 'bad-ack') {
        const status = await js('window.mote.status()');
        assert.equal(status.queueDepth, corpus.length);
        assert.equal(status.config.tokenConfigured,true,'The generated queue retains its paired Central across turns');
        await js('window.mote.retry()');
        const failed = await until(async () => {
          const status = await js('window.mote.status()');
          return alteredReceipts.size && status.lastUploadError ? status : false;
        });
        assert.match(failed.lastUploadError, /Invalid batch receipts|确认格式无效/);
        assert.deepEqual([...alteredReceipts].sort(),[...state.ids].sort());assert.equal(failed.queueDepth, corpus.length);
        state.phases.push('central-accepted-app-rejected-wrong-ack'); persist(); clearTimeout(timeout); phaseSucceeded = true; app.quit(); return;
      }
      if (phase === 'recovery') {
        await js('window.mote.retry()');
        await until(async () => (await js('window.mote.status()')).queueDepth === 0);
        for (let i = 0; i < state.ids.length; i++) {
          const response = await nativeFetch(connection.url + '/api/captures/' + state.ids[i], { headers: { Authorization: 'Bearer ' + connection.token } });
          assert.equal(response.status, 200); const evidence = await response.json();
          assert.equal(evidence.ocrText, corpus[i].text); assert.equal(evidence.attributionContext?.recordContextStatements?.find(item=>item.captureId===state.ids[i])?.description ?? '', corpus[i].description); assert.equal(evidence.source, 'note'); assert.equal(evidence.blobHash, null);
        }
        state.phases.push('rebuild-retry-exact-central-evidence'); persist(); clearTimeout(timeout); phaseSucceeded = true; app.quit(); return;
      }
      if (phase === 'central') {
        step('opening-central');await js('window.mote.openCentral()');step('central-opened');
        const url = new URL(await until(() => opened[0]));
        assert.equal(url.origin, new URL(connection.url).origin);
        assert.equal(url.search, '');
        assert.equal(url.href.includes(connection.token), false);
        assert.match(new URLSearchParams(url.hash.split('?')[1]).get('loginTicket'), /^[A-Za-z0-9_-]{43}$/);
        const central = new BrowserWindow({ width: 1280, height: 850, show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
        await central.loadURL(url.href);
        const run = source => bounded(central.webContents.executeJavaScript(source),'Central UI call');
        await until(() => run('document.querySelector("[data-session=ready]") !== null'));
        assert.equal(await run('typeof require'), 'undefined');
        const session = await run('JSON.parse(localStorage.getItem("mote.connection") || sessionStorage.getItem("mote.connection"))');
        assert.ok(session.viewScope); assert.ok(session.token); assert.equal(Object.hasOwn(session, 'url'), false);
        assert.equal(await run('location.hash.includes("loginTicket")'), false);
        for (const [index, id] of state.ids.entries()) {
          const evidence = await run(`fetch('/api/capture-browser/${id}',{headers:{Authorization:'Bearer '+${JSON.stringify(session.token)}}}).then(r=>{if(!r.ok)throw Error('Evidence HTTP '+r.status);return r.json();})`);
          assert.equal(evidence.ocrText, corpus[index].text);
        }
        assert.equal(await run('Boolean(window.__moteFixtureInjected)'), false);
        if (phase === 'query-ui') {
          // Fault injection is confined to this generated window; no query reaches the model provider.
          await run(`window.__motePending=[];const originalFetch=window.fetch.bind(window);window.fetch=(url,options)=>String(url).endsWith('/api/query')?new Promise(resolve=>window.__motePending.push({body:JSON.parse(options.body),signal:options.signal,resolve})):originalFetch(url,options);void 0;`);
          await run(`Array.from(document.querySelectorAll('nav button')).find(button=>button.textContent.includes('问一问')).click()`);
          await until(()=>run(`Boolean(document.querySelector('select[aria-label="问答设备"]'))`));
          const select = async (label,value) => { await run(`{const select=document.querySelector('select[aria-label="${label}"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,${JSON.stringify(value)});select.dispatchEvent(new Event('change',{bubbles:true}));}`); await sleep(70); };
          await select('问答设备',state.deviceId);
          const question='仅供UI故障恢复验证的合成问题';
          await run(`{const input=document.querySelector('textarea[aria-label="向 Mote 提问"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(question)});input.dispatchEvent(new Event('input',{bubbles:true}));}`);
          const submit = async index => { await until(()=>run(`!document.querySelector('button[aria-label="发送问题"]').disabled`)); await run('document.querySelector(".ask-form").requestSubmit()'); await until(()=>run(`window.__motePending.length>${index}`)); };
          const resolve = async (index,text,status=200) => { const body=status===200?{answer:text,runId:randomUUID(),citations:[{id:state.ids[0],capturedAt:state.startedAt,appName:'记录',excerpt:'合成UI验证'}],trace:[]}:{error:'SyntheticFixtureError',message:text};await run(`window.__motePending[${index}].resolve(new Response(${JSON.stringify(JSON.stringify(body))},{status:${status},headers:{'content-type':'application/json'}}));`);await sleep(70); };
          if(process.env.MOTE_COMPLEX_RAPID_SCOPE==='1') {
            await until(()=>run(`!document.querySelector('button[aria-label="发送问题"]').disabled`));
            for(let round=0;round<10;round++) {
              const device=round%2===0?'':state.deviceId;
              await run(`{const select=document.querySelector('select[aria-label="问答设备"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,${JSON.stringify(device)});select.dispatchEvent(new Event('change',{bubbles:true}));}`);
              // Deliberately no settling delay between selecting a device and submitting.
              await run('document.querySelector(".ask-form").requestSubmit()');
              await until(()=>run(`window.__motePending.length>${round}`));
              await sleep(50); // Observe whether a late scope effect wrongly cancels this new request.
              assert.equal(await run(`window.__motePending[${round}].signal.aborted`),false,'New-scope request was aborted after immediate submit');
              assert.equal(await run(`window.__motePending[${round}].body.deviceId`),device||undefined);
              await resolve(round,'RAPID_SCOPE_FIXTURE_'+round);
              await until(()=>run('Boolean(document.querySelector(".answer-panel"))'));
            }
            process.stdout.write(JSON.stringify({ok:true,fixtureOnly:true,providerRequests:0,rapidScopeSubmitRounds:10,newRequestsNeverAborted:true})+'\n');clearTimeout(timeout);phaseSucceeded=true;app.quit();return;
          }
          await submit(0);assert.equal(await run('window.__motePending[0].body.deviceId'),state.deviceId);
          await select('选择时间范围','all');assert.equal(await run('window.__motePending[0].signal.aborted'),true);
          await resolve(0,'STALE_FIXTURE_ANSWER');assert.equal(await run('Boolean(document.querySelector(".answer-panel"))'),false);
          await submit(1);await resolve(1,'FRESH_FIXTURE_ANSWER');await until(()=>run('Boolean(document.querySelector(".answer-panel"))'));
          await select('选择时间范围','week');assert.equal(await run('Boolean(document.querySelector(".answer-panel"))'),false);
          await submit(2);await resolve(2,'合成服务故障：请重试',502);await until(()=>run(`document.querySelector('[role="alert"]')?.textContent.includes('合成服务故障')`));
          assert.equal(await run(`document.querySelector('textarea[aria-label="向 Mote 提问"]').value`),question);
          await run(`document.querySelector('[role="alert"] button').click()`);await until(()=>run('window.__motePending.length===4'));
          assert.deepEqual(await run('window.__motePending[3].body'),await run('window.__motePending[2].body'));
          await resolve(3,'RECOVERED_FIXTURE_ANSWER');await until(()=>run('document.querySelector(".answer-panel")?.textContent.includes("RECOVERED_FIXTURE_ANSWER")'));
          await select('问答设备','');assert.equal(await run('Boolean(document.querySelector(".answer-panel"))'),false);
          process.stdout.write(JSON.stringify({ok:true,fixtureOnly:true,providerRequests:0,scopeChangeAbortsAndIgnoresLateResult:true,completedAnswerClearedOnScopeChange:true,errorKeepsQuestion:true,retryPreservesScope:true,deviceChangeClearsAnswer:true})+'\n');
          clearTimeout(timeout);phaseSucceeded=true;app.quit();return;
        }
        state.phases.push('real-browser-ticket-auth-and-evidence'); persist(); clearTimeout(timeout); phaseSucceeded = true; app.quit(); return;
      }
      throw new Error('Unknown generated fixture phase');
    })().catch(error => { process.stderr.write(`Complex app ${phase} failed: ${error.message}\n`); app.exit(1); });
  });
});
app.on('quit', () => process.stdout.write(JSON.stringify({ ok:phaseSucceeded, phase, fixtureOnly:true }) + '\n'));
void app.whenReady().then(()=>{
  if(phase==='draft'){
    const path=join(state.profile,'config.json'),saved=JSON.parse(readFileSync(path,'utf8'));
    const connection=JSON.parse(readFileSync(state.connectionPath,'utf8'));
    assert.ok(safeStorage.isEncryptionAvailable(),'Use the system protection for the generated fixture credential');
    writeFileSync(path,JSON.stringify({...saved,encryptedToken:safeStorage.encryptString(connection.token).toString('base64')}),{mode:0o600});
  }
  require('../dist/main');
}).catch(error=>{process.stderr.write(String(error)+'\n');app.exit(1);});
