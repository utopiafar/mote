import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {strFromU8,strToU8,unzipSync,zipSync} from 'fflate';

const root=fileURLToPath(new URL('../../',import.meta.url));
export async function temporary(t){
  const directory=await mkdtemp(join(tmpdir(),'mote-mv3-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return directory;
}

export async function buildZip(t){
  const output=await temporary(t);
  const result=spawnSync('npm',['run','bundle:browser','--','--out-dir',output],{
    cwd:root,encoding:'utf8',timeout:90_000,env:{...process.env,npm_config_offline:'true'},
  });
  assert.ifError(result.error);
  assert.equal(result.status,0,'npm run bundle:browser -- --out-dir <dir> must ship a loadable ZIP\n'+
    (result.stderr||result.stdout).slice(-1200));
  return readFile(join(output,'mote-browser.zip'));
}

// Inspect the artifact Chrome will load. No build-tree fallback.
export function inspectZip(bytes){
  const files=unzipSync(bytes);
  for(const path of Object.keys(files)){
    assert.match(path,/^[\w.-]+(?:\/[\w.-]+)*\/?$/);
    assert.ok(!path.split('/').some(part=>part==='..'||part==='.'||part.startsWith('.')));
    assert.doesNotMatch(path,/^(node_modules|__MACOSX)\/|\.(?:pem|key|map|ts|tsx)$/i);
  }
  const asset=path=>{
    assert.equal(typeof path,'string');
    assert.ok(Object.hasOwn(files,path)&&files[path].length,'Packaged local asset required: '+path);
    return strFromU8(files[path]);
  };
  const manifest=JSON.parse(asset('manifest.json'));
  assert.equal(manifest.manifest_version,3);
  assert.equal(manifest.incognito,'not_allowed');
  assert.deepEqual(manifest.host_permissions??[],[]);
  assert.deepEqual(manifest.content_scripts??[],[]);
  assert.equal(manifest.externally_connectable,undefined);
  assert.equal(manifest.update_url,undefined);
  assert.equal(manifest.sandbox,undefined);
  const allowed=new Set(['storage','alarms','scripting','activeTab']);
  for(const name of [...(manifest.permissions??[]),...(manifest.optional_permissions??[])])
    assert.ok(allowed.has(name),'Unexpected extension capability '+name);
  for(const name of ['storage','scripting'])assert.ok(manifest.permissions.includes(name));
  const patterns=manifest.optional_host_permissions??[];
  assert.ok(patterns.includes('https://*/*'),'Must be able to opt into an ordinary HTTPS origin');
  assert.ok(patterns.every(pattern=>/^(https?:\/\/\*\/\*|http:\/\/(127\.0\.0\.1|localhost)\/\*)$/.test(pattern)));
  assert.ok(patterns.includes('http://*/*')||patterns.includes('http://127.0.0.1/*'),'Isolated loopback Central');
  const csp=manifest.content_security_policy?.extension_pages;
  if(csp){
    const directives=csp.split(';').map(line=>line.trim()).filter(Boolean);
    assert.ok(directives.some(value=>/^script-src\s+'self'$/.test(value)));
    assert.ok(directives.filter(value=>/^(script-src-|worker-src|object-src)/.test(value))
      .every(value=>/^\S+\s+'(self|none)'$/.test(value)));
  }
  asset(manifest.background.service_worker);
  asset(manifest.action.default_popup);
  for(const icon of Object.values(manifest.icons??{}))asset(icon);
  return {files,manifest,asset};
}

export async function unpack(t,bytes){
  const {files,manifest}=inspectZip(bytes);
  const directory=await temporary(t);
  for(const [path,data] of Object.entries(files)){
    if(path.endsWith('/'))continue;
    const target=join(directory,path);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,data,{flag:'wx'});
  }
  return {directory,manifest};
}

// Independent, generated control. It knows no Mote protocol and never writes
// to Central. It exercises real Chrome host grants, injection and withdrawal.
export const fixtureOrigin='https://reader.example.invalid';
export function controlZip(overrides={}){
  const manifest={manifest_version:3,name:'Generated permissions control',version:'1.0',incognito:'not_allowed',
    permissions:['storage','scripting','activeTab'],optional_host_permissions:['http://127.0.0.1/*','https://*/*'],
    background:{service_worker:'worker.js'},action:{default_popup:'popup.html'},...overrides};
  return zipSync({
    'manifest.json':strToU8(JSON.stringify(manifest)),
    'worker.js':strToU8('chrome.runtime.onInstalled.addListener(() => {});'),
    'popup.html':strToU8('<!doctype html><meta charset="utf-8"><button>Allow</button><output></output><script src="control.js"></script>'),
    'control.js':strToU8([
      'document.querySelector("button").onclick=async()=>{',
      'const yes=await chrome.permissions.request({origins:["'+fixtureOrigin+'/*"]});',
      'document.querySelector("output").textContent=yes?"granted":"denied";',
      '};',
    ].join('\n')),
  });
}
