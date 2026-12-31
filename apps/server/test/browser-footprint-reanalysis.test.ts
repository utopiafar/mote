import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {
  BROWSING_FOOTPRINT_BUILD_ID,type BrowsingAnalyzeResponse,type BrowsingFootprintItem,
  type BrowsingFootprintSummaryResponse,
} from '@mote/shared/browsing-footprint';
import {browserCentral} from './helpers/browser-central.js';
import {connectBrowser,historyScope,reading} from './helpers/browser-collector.js';

const chrome='com.google.Chrome',safari='com.apple.Safari';
const origin='https://prism.example.invalid',uri=origin+'/bench',title='Generated prism bench';
const text='Cobaltprism measurements of dispersed light.';
const independentlyRead='https://garden.example.invalid/fern';

async function day(t:TestContext){
  const host=await browserCentral(t),browser=await connectBrowser(host);
  const {owner,service}=host;
  const date=new Date(Date.now()-86_400_000).toISOString().slice(0,10);
  const at=(seconds:string)=>date+'T12:00:'+seconds+'.000Z';
  async function capture(appId:string,url:string,windowTitle:string,ocrText:string,capturedAt:string){
    const id=randomUUID();
    await owner('POST','/api/captures',{id,deviceId:'generated-desktop',deviceName:'Generated Mac',platform:'macos',
      source:'screen',capturedAt,durationMs:0,appId,appName:appId===chrome?'Chrome':'Safari',windowTitle,ocrText,
      ocr:{status:'completed',updatedAt:capturedAt},privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
      metadata:{version:1,observedAt:capturedAt,collector:{method:'accessibility'},
        capture:{browserUrl:url,textSource:'ax',trigger:'manual'}}},201);
    return id;
  }
  const mac=await capture(chrome,uri,title,text,at('10'));
  const other=await capture(safari,independentlyRead,'Fern journal','Generated field notes on ferns.',at('02'));
  const path='/api/plugins/browsing-footprint/';
  const range=new URLSearchParams({from:date,to:date,tz:'UTC'});
  async function analyze(){
    // Use ordinary Analyze, including when a previously saved digest exists.
    const result:BrowsingAnalyzeResponse=await owner('POST',path+'analyze',{date,timeZone:'UTC'});
    assert.deepEqual(result.failed,[]);
    assert.deepEqual([...result.analyzedDates,...result.skippedDates],[date]);
    return result;
  }
  const summary=async():Promise<BrowsingFootprintSummaryResponse>=>owner('GET',path+'summary?'+range);
  async function visible(){
    const day=await summary();
    const ids=async(filter:string)=>{
      const {items}:{items:BrowsingFootprintItem[]}=await owner('GET',path+'items?'+range+filter);
      return items.map(item=>item.evidenceId);
    };
    return {visits:day.items.map(item=>[item.evidenceId,item.url]),total:day.totalItems,
      desktop:await ids('&appId='+chrome),browser:await ids('&appId=mote.browser'),latest:await ids('&limit=1')};
  }
  const original={visits:[[mac,uri],[other,independentlyRead]],total:2,desktop:[mac],browser:[],latest:[mac]};
  assert.equal((await analyze()).itemsSaved,2);
  assert.deepEqual(await visible(),original);
  assert.deepEqual((await summary()).digests.map(d=>d.date),[date]);
  const publish=async()=>{
    await service.materialOrganizer.tick(100);
    await service.materials.index!.tick();
  };
  const page=await browser.put({...reading('mirror',uri,text,at('11')),title});
  await publish();
  const preferred={visits:[[page.id,uri],[other,independentlyRead]],total:2,desktop:[],browser:[page.id],latest:[page.id]};
  assert.deepEqual(await visible(),preferred);
  assert.deepEqual((await summary()).digests,[],'the original desktop digest includes a suppressed input');

  async function exclude(excludedApps:string){
    const path='/api/plugin-builds/'+encodeURIComponent(BROWSING_FOOTPRINT_BUILD_ID);
    const current=await owner('GET',path);
    await owner('PATCH',path+'/configuration',{operationId:randomUUID(),expectedRevision:current.revision,
      configuration:{...current.configuration,autoAnalyze:false,excludedApps}});
  }
  async function forget(){
    const {count,selection}=await historyScope(owner,browser.sourceId,origin);
    assert.equal(count,1);
    await owner('POST','/api/browser/history/forget',selection);
    await publish();
    assert.deepEqual((await owner('GET','/api/browser/history')).items,[]);
  }
  return {original,preferred,visible,analyze,exclude,forget,owner,mac};
}

test('control: without another analysis, withdrawing the mirror restores both desktop visits',async t=>{
  const f=await day(t);
  await f.exclude('mote.browser');
  assert.deepEqual(await f.visible(),f.original);
  await f.exclude('');
  assert.deepEqual(await f.visible(),f.preferred);
  await f.forget();
  assert.deepEqual(await f.visible(),f.original);
});

for(const operation of ['exclude','forget']){
  test('repeat footprint analysis with a mirror, then '+operation+' Browser and recover both Mac visits',async t=>{
    const f=await day(t);
    await f.analyze();
    assert.deepEqual(await f.visible(),f.preferred,'exactly one copy during Browser priority');
    if(operation==='exclude')await f.exclude('mote.browser');
    else await f.forget();
    assert.equal((await f.owner('GET','/api/capture-browser/'+f.mac)).ocrText,text,'independent Mac original survived');
    const immediately=await f.visible();
    await f.analyze();
    const afterAnalyze=await f.visible();
    assert.deepEqual({immediately,afterAnalyze},{immediately:f.original,afterAnalyze:f.original},
      'a second desktop visit must not make the mirrored visit disappear from the saved day');
  });
}
