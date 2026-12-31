import assert from 'node:assert/strict';
import test from 'node:test';
import {browserCentral} from '../../server/test/helpers/browser-central.js';
import {connectBrowser,reading} from '../../server/test/helpers/browser-collector.js';
import {mountExperience} from './experience-fixtures.js';
import {injectedApi} from './fixtures/chat-dom.js';
import type {Api} from '../src/api.js';

test('the owner opens both receipted visits from one live footprint without starting analysis',async t=>{
  const central=await browserCentral(t),browser=await connectBrowser(central);
  const visit=(n:number)=>({...reading('visit-'+n,'https://observation.example.invalid/'+n,
    'Observed spectrum '+n,new Date(Date.now()-10000+n*1000).toISOString()),title:'Orchidprism observations'});
  const first=await browser.put(visit(1)),second=await browser.put(visit(2));
  await central.service.materialOrganizer.tick(100);
  const requests:string[]=[];
  const api=injectedApi(central.service.app,{authorization:'Bearer '+central.token},path=>{requests.push(path);}) as Api;
  const ui=await mountExperience(t,api,'#/browsing-footprint');
  const rows=()=>[...ui.d.querySelectorAll('.ip-row')].filter(row=>row.querySelector('strong')?.textContent==='Orchidprism observations');
  await ui.until(()=>rows().length>0,'authorized Browser topic in the bundled footprint page');
  assert.equal(rows().length,1);
  const [row]=rows();
  assert.match(row.textContent??'',/浏览 2 次，前台共 11 秒/);
  assert.equal(row.querySelector('a')?.href,visit(2).uri);
  assert.equal(row.querySelector('[aria-label="移除"]'),null);
  await ui.click(row.querySelector('summary')!);
  for(const [label,receipt] of [['第 2 次浏览',second],['第 1 次浏览',first]] as const){
    await ui.click(ui.button(label,row));
    assert.equal(ui.opened.at(-1),'capture:'+receipt.id);
    const original=await central.owner('GET','/api/capture-browser/'+receipt.id);
    assert.equal(original.provenance.sourceId,browser.sourceId);
    assert.equal(original.ocrText,receipt===first?visit(1).text:visit(2).text);
  }
  assert.ok(requests.some(path=>path.startsWith('/api/plugins/browsing-footprint/summary')));
  assert.ok(!requests.some(path=>path.includes('/analyze')));
});
