import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {pageHash,parseConnectionInvitation} from '@mote/shared';
import {browserCentral} from '../../server/test/helpers/browser-central.js';
import type {Api} from '../src/api.js';
import {mountExperience} from './experience-fixtures.js';
import {injectedApi} from './fixtures/chat-dom.js';

async function catalog(t:TestContext,fixture?:Awaited<ReturnType<typeof browserCentral>>){
  const central=fixture??await browserCentral(t);
  const writes:{path:string;body:any}[]=[];
  const api=injectedApi(central.service.app,{authorization:'Bearer '+central.token},(path,init)=>{
    if(init.method&&init.method!=='GET')writes.push({path,body:typeof init.body==='string'?JSON.parse(init.body):undefined});
  }) as Api;
  const ui=await mountExperience(t,api,pageHash('connections'));
  await ui.until(()=>Boolean(ui.d.querySelector('.connections-heading a')),'Connections');
  await ui.click(ui.d.querySelector('.connections-heading a')!);
  const cards=()=>[...ui.d.querySelectorAll<HTMLElement>('.discovery-source-catalog a[href], .discovery-source-catalog button:enabled')];
  const card=(name:RegExp)=>cards().find(el=>name.test(el.querySelector('h3')?.textContent??''));
  await ui.until(()=>Boolean(card(/连接设备/)),'working source catalog');
  const invitations=()=>writes.filter(entry=>entry.path.endsWith('invitations'));
  const action=(name:RegExp,scope:ParentNode=ui.d)=>{
    const button=[...scope.querySelectorAll('button:enabled')].find(el=>name.test(el.getAttribute('aria-label')||el.textContent||''));
    assert.ok(button,'Expected an accessible action '+name);
    return ui.click(button);
  };
  async function guide(){
    const entry=card(/Mote Browser|浏览器/);
    assert.ok(entry,'The Sources catalog needs a separate Browser entry');
    await ui.click(entry);
    await ui.until(()=>/Chrome/.test(ui.d.body.textContent??''),'Chrome installation guide');
    return ui.d.body.textContent??'';
  }
  return {...central,ui,guide,card,action,invitations};
}

test('control: the owner can open the existing device setup without authorizing a device',async t=>{
  const {ui,card,invitations}=await catalog(t);
  await ui.click(card(/连接设备/)!);
  await ui.until(()=>Boolean(ui.d.querySelector('.device-pair-workspace')),'device setup');
  assert.ok(ui.button('生成连接邀请'));
  assert.equal(invitations().length,0);
});

test('Sources → Browser explains independent capture and issues one pasteable, single-source collector invitation on request',async t=>{
  const {guide,ui,action,invitations,token,client,owner}=await catalog(t);
  const text=await guide();
  for(const topic of [/扩展程序|加载已解压|解压后/,/Mac/,/独立|分别/,/按站点|逐站|每个网站|逐个网站/,/新消息|新增|新对话/,/仅采集|只采集|仅用于采集/,/断开/,/删除/])
    assert.match(text,topic);
  assert.equal(invitations().length,0);
  await action(/生成.*(配对|邀请)/);
  const output=()=>ui.d.querySelector<HTMLInputElement|HTMLTextAreaElement>('textarea[readonly],input[readonly]');
  await ui.until(()=>Boolean(output()?.value),'copyable Browser invitation');
  const field=output()!;
  assert.ok(field.labels?.length||field.getAttribute('aria-label')||field.getAttribute('aria-labelledby'));
  assert.ok(!field.value.includes(token));
  const pair=JSON.parse(field.value);
  assert.deepEqual(Object.keys(pair).sort(),['deviceId','format','sourceId','uri','version']);
  assert.equal(pair.format,'mote.browser');
  assert.equal(pair.version,1);
  assert.match(pair.sourceId,/^[A-Za-z0-9_.:-]+$/);
  assert.match(pair.deviceId,/^[A-Za-z0-9_.:-]+$/);
  const invitation=parseConnectionInvitation(pair.uri);
  assert.deepEqual(invitations().map(write=>write.path),['/api/connections/collector-invitations']);
  const [{body}]=invitations();
  assert.equal(body.deviceId,pair.deviceId);
  assert.deepEqual(body.allowedSourceIds,[pair.sourceId]);
  assert.equal((await owner('GET','/api/connections')).items.length,0);
  const grant=await client()('POST','/api/connections/redeem',{deviceId:pair.deviceId,deviceName:'Generated Browser',
    platform:'other',code:invitation.code,expectedCollectorSourceId:pair.sourceId});
  assert.equal(grant.scope,'collector');
  await client(grant.token)('GET','/api/source-items',undefined,403);
});

test('Browser history deletion requires a separate owner confirmation and preserves independent Mac and unrelated custom evidence',async t=>{
  const central=await browserCentral(t),{owner,service}=central;
  const ours='browser-synthetic';
  const at=new Date().toISOString();
  // Seed through the public owner routes before opening the guide. Identical
  // names and content cannot be used to decide which source to erase.
  const seed=async(id:string,platform:string,browser:boolean)=>{
    await owner('POST','/api/sources',{id,deviceId:'device-'+id,name:'Mote Browser',kind:'custom',platform,initialSync:'new_only',retention:'snapshot'});
    return (await owner('PUT','/api/sources/'+id+'/items',{observedAt:at,externalId:'v1',revision:'1',kind:'event',
      layer:'snapshot',uri:'https://reader.example.invalid/garden',title:'Generated garden',text:'Generated garden',
      ...(browser?{providerMeta:{browser:{version:1,kind:'article',foregroundMs:6200}}}:{})})).id;
  };
  const keep=[await seed('independent-mac','macos',false),await seed('different-custom','import',false)];
  const remove=await seed(ours,'import',true);
  await service.materialOrganizer.tick(100);
  const {guide,ui,action}=await catalog(t,central);
  await guide();
  const target=()=>ui.d.querySelector('[data-source-id="'+ours+'"]');
  await ui.until(()=>Boolean(target()),'the specific Browser source with retained history');
  await action(/删除.*历史|清除.*历史/,target()!);
  const confirm=()=>ui.d.querySelector('[role=alertdialog], [role=dialog] [role=dialog], dialog[open]');
  await ui.until(()=>Boolean(confirm()),'separate history confirmation');
  assert.match(confirm()!.textContent??'',/Mote Browser/);
  assert.match(confirm()!.textContent??'',/Mac/);
  await action(/取消/,confirm()!);
  await owner('GET','/api/capture-browser/'+remove);
  await action(/删除.*历史|清除.*历史/,target()!);
  await action(/确认删除|永久删除/,confirm()!);
  await ui.until(async()=>!(await owner('GET','/api/source-items?sourceId='+ours)).items.length,'Browser source history cleared');
  await owner('GET','/api/capture-browser/'+remove,undefined,404);
  assert.equal((await owner('GET','/api/library/browse?sourceId='+ours)).items.length,0);
  for(const id of keep)await owner('GET','/api/capture-browser/'+id);
});
