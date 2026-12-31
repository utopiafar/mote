import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {buildZip,controlZip,inspectZip,unpack} from './bundle-fixture.mjs';

test('control: a local MV3 ZIP unpacks, while mandatory hosts, excess privileges and missing assets fail',async t=>{
  const {manifest}=await unpack(t,controlZip());
  assert.equal(manifest.name,'Generated permissions control');
  for(const change of [
    {manifest_version:2},{incognito:'spanning'},{host_permissions:['<all_urls>']},
    {optional_host_permissions:['<all_urls>']},{content_scripts:[{matches:['https://*/*'],js:['control.js']}]},
    {action:{default_popup:'absent.html'}},{background:{service_worker:'https://remote.example.invalid/worker.js'}},
    {content_security_policy:{extension_pages:"script-src 'self' https://remote.example.invalid"}},
    ...['history','cookies','tabs','webRequest','webNavigation','debugger','nativeMessaging','declarativeNetRequest']
      .map(name=>({optional_permissions:[name]})),
  ])assert.throws(()=>inspectZip(controlZip(change)),assert.AssertionError);
});

test('shipping command produces reproducible standalone Mote Browser ZIPs with local English and Chinese resources',async t=>{
  const first=await buildZip(t),second=await buildZip(t);
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest(first),digest(second),'Two separate output directories must yield byte-identical ZIPs');
  const {manifest,asset}=inspectZip(first);
  const dictionary=locale=>JSON.parse(asset('_locales/'+locale+'/messages.json'));
  const en=dictionary('en'),zh=dictionary('zh_CN');
  assert.deepEqual(Object.keys(zh).sort(),Object.keys(en).sort());
  assert.ok(['en','zh_CN'].includes(manifest.default_locale));
  for(const key of Object.keys(en)){
    assert.ok(en[key].message.trim());
    assert.ok(zh[key].message.trim());
  }
  assert.ok(Object.values(zh).some(entry=>/\p{Script=Han}/u.test(entry.message)));
  const name=manifest.name.replace(/__MSG_(.+)__/,(_,key)=>en[key].message);
  assert.match(name,/Mote Browser/i);
});
