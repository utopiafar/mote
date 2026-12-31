import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {isAbsolute,join} from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import ts from 'typescript';
import {fixtureOrigin,temporary,unpack} from './bundle-fixture.mjs';
import {chats,question} from './site-fixtures.mjs';

const headed=process.env.MOTE_BROWSER_HEADFUL==='1';
export const manualGate={skip:!headed&&'UNRUN native consent gate. Set MOTE_BROWSER_HEADFUL=1 and answer Chrome prompts manually.'};
const pages=[fixtureOrigin,question,...chats.map(site=>site.base)].map(url=>new URL(url).origin);
const fixtureHosts=['http://127.0.0.1/*',...pages.map(origin=>origin+'/*')];
const dialogModule='fixture-permissions.js';
const grantKey='fixture.simulatedOrigins';

export async function eventually(check,label,timeout=15_000){
  const end=Date.now()+timeout;
  do{
    const value=await check();
    if(value)return value;
    await sleep(100);
  }while(Date.now()<end);
  assert.fail('Timed out waiting for '+label);
}

// Chrome for Testing, never the user's browser or profile. Use the inherited
// debugging pipe only. No DevTools TCP listener, external automation service,
// downloaded driver, default user data or external DNS.
function launch(extension,profile,language){
  const executable=process.env.MOTE_BROWSER_CHROMIUM;
  assert.ok(executable&&isAbsolute(executable),'Set MOTE_BROWSER_CHROMIUM to the absolute Chrome for Testing / Chromium executable');
  const child=spawn(executable,[
    '--remote-debugging-pipe','--user-data-dir='+profile,'--load-extension='+extension,
    '--disable-extensions-except='+extension,'--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--disable-component-update','--disable-sync','--disable-default-apps',
    '--disable-features=MediaRouter,OptimizationHints','--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--lang='+language,'--accept-lang='+language,
    ...(process.platform==='darwin'?['--use-mock-keychain']:[]),
    ...(headed?[]:['--headless=new']),'about:blank',
  ],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  let next=0,buffer='',failure;
  const pending=new Map(),events=new Set();
  function failed(error){
    failure=error;
    for(const waiter of pending.values())waiter.reject(error);
    pending.clear();
  }
  child.on('error',failed);
  child.once('exit',(code,signal)=>failed(Error('Isolated Chromium exited '+(signal??code))));
  child.stdio[3].on('error',failed);
  child.stdio[4].on('error',failed);
  child.stdio[4].setEncoding('utf8').on('data',chunk=>{
    buffer+=chunk;
    for(let i;(i=buffer.indexOf('\0'))!==-1;){
      const line=buffer.slice(0,i);
      buffer=buffer.slice(i+1);
      if(!line)continue;
      const msg=JSON.parse(line);
      if(msg.method){for(const handle of events)handle(msg);continue;}
      const call=pending.get(msg.id);
      if(!call)continue;
      pending.delete(msg.id);
      if(msg.error)call.reject(Error(call.method+' failed ('+msg.error.code+'): '+msg.error.message,{cause:msg.error}));
      else call.resolve(msg.result);
    }
  });
  const send=(method,params={},sessionId)=>{
    if(failure)return Promise.reject(failure);
    const id=++next;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('Chrome did not respond to '+method));},headed?60_000:20_000);
      pending.set(id,{method,resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
      child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
  };
  async function close(){
    if(child.exitCode!==null||child.signalCode!==null||!child.pid)return;
    const exit=once(child,'exit');
    const kill=setTimeout(()=>child.kill('SIGKILL'),5000);
    try{await send('Browser.close').catch(()=>{});await exit;}finally{clearTimeout(kill);}
  }
  return {send,events,close};
}

// Parse just the permission dependency in the packaged entry points. Keep
// offsets in the original JS for both module substitution and DevTools.
function permissionReferences(path,source){
  const file=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  assert.equal(file.parseDiagnostics.length,0,'Cannot inspect '+path);
  const refs=[];
  function visit(node){
    if(ts.isPropertyAccessExpression(node)&&node.name.text==='permissions'&&
      ts.isIdentifier(node.expression)&&node.expression.text==='chrome'){
      const member=node.parent;
      assert.ok(ts.isPropertyAccessExpression(member),'Expected a direct permission method in '+path);
      const method=member.name.text;
      assert.ok(['request','getAll','remove','onRemoved'].includes(method),'Unsupported permission dependency '+method);
      refs.push({method,start:node.getStart(file),end:node.end,member});
    }
    ts.forEachChild(node,visit);
  }
  visit(file);
  return refs;
}

// Written only into the disposable test module. Chrome's host grants stay
// fixed. The app sees a separate, initially empty set across popup/worker boots.
const dialogSource=`
  const hosts=chrome.runtime.getManifest().host_permissions;
  const key=${JSON.stringify(grantKey)};
  const local=chrome.storage.local;
  const read=async()=> (await local.get(key))[key]??[];
  let action;
  const requests=[];
  export const permissions={
    async request(...args){
      const current=action;
      action=undefined;
      const gesture=navigator.userActivation?.isActive===true;
      const clicked=!!current&&window.event?.type==='click'&&window.event.currentTarget===current.button;
      const exact=clicked&&gesture&&args.length===1&&Object.keys(args[0]??{}).length===1&&
        Array.isArray(args[0]?.origins)&&args[0].origins.length===1&&args[0].origins[0]===current.origin;
      requests.push({args:structuredClone(args),gesture,clicked,exact});
      if(!exact||!current.allow)return false;
      const origins=await read();
      if(!origins.includes(current.origin))await local.set({[key]:[...origins,current.origin]});
      return true;
    },
    async getAll(){return {origins:await read()};},
    async remove({origins}){
      const before=await read(),after=before.filter(origin=>!origins.includes(origin));
      if(after.length===before.length)return false;
      await local.set({[key]:after});
      return true;
    },
    onRemoved:{addListener(listener){
      chrome.storage.onChanged.addListener((changes,area)=>{
        if(area!=='local')return;
        const change=changes[key];
        if(!change)return;
        const lost=(change.oldValue??[]).filter(origin=>!change.newValue?.includes(origin));
        if(lost.length)listener({origins:lost});
      });
    }},
  };
  // A decision expires when that specific button's synchronous click ends.
  export function respond(button,origin,allow){
    if(!hosts.includes(origin)||typeof allow!=='boolean'||action)throw Error('Invalid synthetic dialog action');
    action={button,origin,allow};
    try{button.click();}finally{action=undefined;}
    return requests.splice(0);
  }
`;

// Always unpack and validate a separate copy. Only popup and worker references
// to the permissions dependency change. No Chrome object or global is replaced.
export async function syntheticExtension(t,bytes,{control=false}={}){
  const {directory,manifest}=await unpack(t,bytes);
  const hosts=control?[fixtureOrigin+'/*']:fixtureHosts;
  const popup=control?'control.js':'popup.js';
  const worker=manifest.background.service_worker;
  const htmlPath=join(directory,manifest.action.default_popup);
  const html=await readFile(htmlPath,'utf8');
  const tags=html.match(/<script\b[^>]*>/gi);
  assert.equal(tags?.length,1,'Expected one bundled popup entry point');
  assert.ok(tags[0].includes('src="'+popup+'"'));
  if(!tags[0].includes('type="module"')){
    await writeFile(htmlPath,html.replace(tags[0],tags[0].replace('<script','<script type="module"')));
  }
  for(const entry of [popup,worker]){
    const path=join(directory,entry);
    let source=await readFile(path,'utf8');
    const refs=permissionReferences(entry,source);
    const required=entry===popup?['request']:control?[]:['getAll','remove','onRemoved'];
    assert.deepEqual(new Set(refs.map(ref=>ref.method)),new Set(required),'Unexpected permission interface in '+entry);
    if(!refs.length)continue;
    for(const {start,end} of refs.reverse())source=source.slice(0,start)+'fixturePermissions'+source.slice(end);
    await writeFile(path,'import {permissions as fixturePermissions} from "/'+dialogModule+'";\n'+source);
  }
  await writeFile(join(directory,dialogModule),dialogSource,{flag:'wx'});
  const synthetic={...manifest,name:'Synthetic permission dialog (offline fixture only)',
    background:{...manifest.background,type:'module'},host_permissions:hosts,optional_host_permissions:[]};
  await writeFile(join(directory,'manifest.json'),JSON.stringify(synthetic));
  return {directory,manifest:synthetic,synthetic:true};
}

// A restart must reuse this test's package, profile and extension ID.
const isolatedProfiles=new Map();
export async function chromium(t,extension,{profile,language='en-US'}={}){
  if(profile!==undefined)assert.equal(isolatedProfiles.get(profile)?.extension,extension,'Only restart this test’s disposable profile');
  const directory=profile??await temporary(t);
  if(!profile)t.after(()=>isolatedProfiles.delete(directory));
  if(extension.synthetic)t.diagnostic('SYNTHETIC permission dialog. Fixed offline manifest hosts. Native acceptance untested.');
  else if(headed)t.diagnostic('Fresh consent: manually approve only the exact fixture host shown by Chrome.');
  const browser=await open(t,extension,directory,language);
  if(extension.synthetic)assert.deepEqual(await browser.nativeGrants(),[...extension.manifest.host_permissions].sort());
  if(!profile)assert.deepEqual(await browser.grants(),[],extension.synthetic?
    'synthetic dialog must start empty':'package must start with no host permissions');
  return browser;
}

// Only CDP target/session/context loss during discovery is retryable. Exceptions
// in the worker and failures of actual permission operations must surface.
function retryLostWorker(error){
  const reason=error.cause?.message?.replace(/\.$/,'');
  if(!['No target with given id found','Session with given id not found','No session with given id',
    'Cannot find default execution context','Cannot find context with specified id',
    'Execution context was destroyed','Inspected target navigated or closed','Target closed'].includes(reason))throw error;
}

// The logpoint re-evaluates the argument in the caller's scope. Restrict it
// to the control's literal and the app's single host pattern calculation.
function requestArgument(call){
  assert.equal(call.arguments.length,1);
  const [arg]=call.arguments;
  assert.ok(ts.isObjectLiteralExpression(arg)&&arg.properties.length===1);
  const [property]=arg.properties;
  assert.ok(ts.isPropertyAssignment(property)&&property.name.text==='origins');
  const list=property.initializer;
  assert.ok(ts.isArrayLiteralExpression(list)&&list.elements.length===1);
  const [host]=list.elements;
  assert.ok(ts.isStringLiteral(host)||(ts.isCallExpression(host)&&ts.isIdentifier(host.expression)&&
    host.arguments.length===1&&ts.isIdentifier(host.arguments[0])),'Unexpected request origin expression');
  return arg.getText();
}

// Observe the real call without replacing a function or answering the prompt.
async function observeNativeRequest(view,events,base,click,origin){
  const scripts=[],requests=[];
  const marker='fixture-native-request';
  const observe=({sessionId,method,params})=>{
    if(sessionId!==view.sessionId)return;
    if(method==='Debugger.scriptParsed'&&params.url.startsWith(base))scripts.push(params);
    if(method==='Runtime.consoleAPICalled'&&params.args[0]?.value===marker)requests.push(params.args[1]?.value);
  };
  events.add(observe);
  try{
    await view.command('Runtime.enable');
    await view.command('Debugger.enable');
    let installed=0;
    for(const {scriptId,url} of scripts){
      const {scriptSource}=await view.command('Debugger.getScriptSource',{scriptId});
      for(const {method,member,start} of permissionReferences(url,scriptSource)){
        if(method!=='request')continue;
        const call=member.parent;
        assert.ok(ts.isCallExpression(call)&&call.expression===member);
        const argument=requestArgument(call);
        const file=member.getSourceFile();
        const location=offset=>{
          const {line,character}=file.getLineAndCharacterOfPosition(offset);
          return {scriptId,lineNumber:line,columnNumber:character};
        };
        const {locations}=await view.command('Debugger.getPossibleBreakpoints',{
          start:location(start),end:location(call.arguments.pos),
        });
        const calls=locations.filter(point=>point.type==='call');
        assert.equal(calls.length,1,'Expected one observable permissions.request call in '+url);
        const {lineNumber,columnNumber}=calls[0];
        const condition='(console.debug("'+marker+'",JSON.stringify({args:('+argument
          +'),gesture:navigator.userActivation.isActive})),false)';
        await view.command('Debugger.setBreakpoint',{location:{scriptId,lineNumber,columnNumber},condition});
        installed++;
      }
    }
    assert.ok(installed,'No direct permission request in the unmodified popup');
    await click();
    await eventually(()=>requests.length,'gesture-triggered permission request');
    assert.deepEqual(requests.map(value=>JSON.parse(value)),[{args:{origins:[origin]},gesture:true}]);
  }finally{
    events.delete(observe);
    await view.command('Debugger.disable');
  }
}

async function open(t,extension,directory,language){
  const {send,events,close}=launch(extension.directory,directory,language);
  t.after(close);
  const targets=async()=> (await send('Target.getTargets')).targetInfos;
  function evaluated({result,exceptionDetails}){
    if(exceptionDetails)throw Error('Chrome evaluation failed: '+(exceptionDetails.exception?.description??exceptionDetails.text));
    return result;
  }
  const attach=async targetId=>{
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    const command=(name,params)=>send(name,params,sessionId);
    // Only generated user actions get a gesture. Inspection and DOM mutations
    // in site fixtures cannot grant host permissions.
    const evaluate=async(expression,userGesture=false)=>{
      return evaluated(await command('Runtime.evaluate',{expression,userGesture,awaitPromise:true,returnByValue:true})).value;
    };
    return {targetId,sessionId,command,evaluate,close:()=>send('Target.closeTarget',{targetId})};
  };
  // A target may precede extension bindings. Re-enumerate until the live worker matches.
  const {version,background:{service_worker:script}}=extension.manifest;
  const expectedId=isolatedProfiles.get(directory)?.id;
  let lastProbe='no matching target';
  const {background,base}=await eventually(async()=>{
    for(const {type,url,targetId} of await targets()){
      if(type!=='service_worker'||!url.startsWith('chrome-extension://'))continue;
      const id=new URL(url).host;
      const base='chrome-extension://'+id+'/';
      if((expectedId&&id!==expectedId)||url!==base+script)continue;
      lastProbe='target or execution context unavailable';
      const view=await attach(targetId).catch(retryLostWorker);
      if(!view)continue;
      const state=await view.evaluate(`(()=>{
        const api=globalThis.chrome;
        if(!api?.runtime?.id||typeof api.runtime.getManifest!=='function')return null;
        const manifest=api.runtime.getManifest();
        return {id:api.runtime.id,href:globalThis.location?.href,version:manifest.version,script:manifest.background?.service_worker,
          canRead:typeof api.permissions?.getAll==='function'};
      })()`).catch(retryLostWorker);
      if(state?.id===id&&state.href===url&&state.version===version&&state.script===script&&state.canRead){
        isolatedProfiles.set(directory,{id,extension});
        return {background:view,base};
      }
      if(state!==undefined)lastProbe=state===null?'chrome.runtime unavailable':JSON.stringify(state);
      await send('Target.detachFromTarget',{sessionId:view.sessionId}).catch(retryLostWorker);
    }
  },'MV3 worker '+script+' v'+version+' with matching extension ID and chrome.permissions.getAll').catch(error=>{
    t.diagnostic('Last MV3 worker probe: '+lastProbe);
    throw error;
  });
  const nativeGrants=async()=> (await background.evaluate('chrome.permissions.getAll()')).origins.sort();
  const key=JSON.stringify(grantKey);
  const grants=extension.synthetic?
    async()=>((await background.evaluate('chrome.storage.local.get('+key+')'))[grantKey]??[]).sort():nativeGrants;
  const withdraw=async origin=>{
    if(!extension.synthetic)return background.evaluate('chrome.permissions.remove('+JSON.stringify({origins:[origin]})+')');
    // An external withdrawal changes only the dialog's persisted choices.
    // The worker observes it through the adapter's onRemoved listener.
    const current=await grants();
    if(!current.includes(origin))return false;
    await background.evaluate('chrome.storage.local.set('+JSON.stringify({[grantKey]:current.filter(host=>host!==origin)})+')');
    return true;
  };
  const popupUrl=new URL(extension.manifest.action?.default_popup??'',base).href;
  async function popup(){
    const find=async()=> (await targets()).find(info=>info.url===popupUrl);
    let target=await find();
    if(!target){
      await background.evaluate('chrome.action.openPopup()',true);
      target=await eventually(find,'real action popup');
    }
    const view=await attach(target.targetId);
    const js=view.evaluate;
    await eventually(()=>js('document.readyState==="complete" && !!document.body'),'popup document');
    const control=pattern=>'[...document.querySelectorAll("button:enabled,[role=switch],input[type=checkbox]:enabled")].find(e=>'
      +'!e.disabled&&e.getClientRects().length&&'+pattern+'.test(e.getAttribute("aria-label")||e.labels?.[0]?.innerText||e.innerText))';
    const click=async pattern=>{
      const expression='(()=>{const el='+control(pattern)+';if(!el)return false;el.click();return true;})()';
      await eventually(()=>js(expression,true),'popup control '+pattern);
    };
    const status=async pattern=>eventually(()=>js('[...document.querySelectorAll("[role=status],[role=alert],[aria-live]")]'
      +'.some(e=>e.getClientRects().length&&'+pattern+'.test(e.innerText))'),'announced state '+pattern,headed?60_000:15_000);
    const fill=async (selector,text)=>{
      const expression='(()=>{const e=[...document.querySelectorAll('+JSON.stringify(selector)+')].find(e=>e.getClientRects().length);'
        +'if(!e)return false;if(!e.labels?.length&&!e.hasAttribute("aria-label")&&!e.hasAttribute("aria-labelledby"))return false;'
        +'Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),"value").set.call(e,'+JSON.stringify(text)+');'
        +'e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));return true;})()';
      await eventually(()=>js(expression),'labelled popup field '+selector);
    };
    const dismiss=async()=>{
      if(await find())await js('window.close()').catch(()=>{});
      await eventually(async()=>!await find(),'popup dismissal');
    };
    const request=async(pattern,origin,decision)=>{
      assert.ok(fixtureHosts.includes(origin),'Unexpected fixture origin');
      if(!extension.synthetic){
        assert.equal(decision,undefined,'Native dialogs require a human decision');
        return observeNativeRequest(view,events,base,()=>click(pattern),origin);
      }
      // Load the popup's existing module before entering the synchronous click.
      const {objectId}=evaluated(await view.command('Runtime.evaluate',{
        expression:'import('+JSON.stringify(base+dialogModule)+')',awaitPromise:true,
      }));
      try{
        const requests=await eventually(async()=>evaluated(await view.command('Runtime.callFunctionOn',{
          objectId,userGesture:true,returnByValue:true,arguments:[{value:origin},{value:decision??true}],
          functionDeclaration:'function(origin,allow){const el='+control(pattern)+';return el&&this.respond(el,origin,allow);}',
        })).value,'synthetic dialog for '+pattern);
        assert.deepEqual(requests,[{args:[{origins:[origin]}],gesture:true,clicked:true,exact:true}]);
      }finally{await view.command('Runtime.releaseObject',{objectId});}
    };
    return {js,click,status,fill,dismiss,request};
  }

  // These HTTPS origins only exist inside the generated page target. Serve
  // the exact document locally before navigation. Everything else is denied,
  // even if fixture markup accidentally includes a third-party subresource.
  async function page(url,html){
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const view=await attach(targetId);
    let current,content,error,navigation=0;
    const serve=async({params:{requestId,request,resourceType}})=>{
      if(resourceType!=='Document'||request.url.split('#')[0]!==current)
        return view.command('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
      await view.command('Fetch.fulfillRequest',{requestId,responseCode:200,
        responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'},{name:'Cache-Control',value:'no-store'}],
        body:Buffer.from(content).toString('base64')});
    };
    events.add(event=>{
      if(event.sessionId===view.sessionId&&event.method==='Fetch.requestPaused')
        void serve(event).catch(e=>{error=e;});
    });
    await view.command('Fetch.enable',{patterns:[{urlPattern:'*'}]});
    const navigate=async(url,html,reload=false)=>{
      assert.ok(pages.includes(new URL(url).origin),'Only generated fixture documents are allowed');
      current=new URL(url).href.split('#')[0];
      const marker='fixture-ready-'+(++navigation);
      content='<!doctype html><meta charset="utf-8">'+html+'<meta name="'+marker+'">';
      const result=await view.command(reload?'Page.reload':'Page.navigate',reload?{ignoreCache:true}:{url});
      assert.ok(!result.errorText,result.errorText);
      await eventually(async()=>{
        if(error)throw error;
        try{return await view.evaluate('document.readyState==="complete"&&!!document.querySelector("meta[name='+marker+']")&&location.href==='+JSON.stringify(url));}
        catch(e){if(/context.*(destroyed|found)/i.test(e.message))return false;throw e;}
      },'synthetic document');
    };
    await navigate(url,html);
    const focus=async()=>{
      await view.command('Page.bringToFront');
      await eventually(()=>view.evaluate('document.visibilityState==="visible"&&document.hasFocus()'),'visible focused tab');
    };
    await focus();
    return {...view,navigate,focus};
  }
  return {profile:directory,close,background,grants,nativeGrants,withdraw,popup,page};
}
