import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {BROWSING_FOOTPRINT_BUILD_ID,type BrowsingFootprintSummaryResponse} from '@mote/shared/browsing-footprint';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {browserCentral} from './helpers/browser-central.js';
import {connectBrowser,reading} from './helpers/browser-collector.js';

const deviceId='generated-desktop',chrome='com.google.Chrome',safari='com.apple.Safari';
const uri='https://spectra.example.invalid/bench',title='Generated optical bench';
const query='Copperprism',body=query+' violet spectrum measurements.';

async function overlap(t:TestContext){
  const host=await browserCentral(t),browser=await connectBrowser(host);
  const {owner,service}=host;
  const date=new Date(Date.now()-86_400_000).toISOString().slice(0,10);
  const at=(seconds:number)=>date+'T12:00:'+String(seconds).padStart(2,'0')+'.000Z';
  async function desktop(seconds:number,text=body,url=uri,appId=chrome){
    const id=randomUUID(),capturedAt=at(seconds);
    await owner('POST','/api/captures',{id,deviceId,deviceName:'Generated Mac',platform:'macos',
      source:'screen',capturedAt,durationMs:0,appId,appName:appId===chrome?'Chrome':'Safari',
      windowTitle:appId===chrome?title:'Generated field journal',ocrText:text,
      ocr:{status:'completed',updatedAt:capturedAt},privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
      metadata:{version:1,observedAt:capturedAt,collector:{method:'accessibility'},
        capture:{browserUrl:url,textSource:'ax',trigger:'manual'}}},201);
    return id;
  }
  const publish=async()=>{
    await service.materialOrganizer.tick(100);
    await service.materials.index!.tick();
  };
  const mac=await desktop(10);
  const article=async()=>{
    const received=await browser.put({...reading('page',uri,body,at(11)),title});
    await publish();
    return received.id as string;
  };
  return {date,owner,service,desktop,publish,mac,article,sourceId:browser.sourceId};
}

test('Footprint reapplies app and domain exclusions to saved Mac visits, filtered lists and daily summaries',async t=>{
  const {date,owner,desktop,mac,article}=await overlap(t);
  const other=await desktop(2,'Meadowmint field notes','https://journal.example.invalid/plants',safari);
  const path='/api/plugins/browsing-footprint/';
  const range=new URLSearchParams({from:date,to:date,tz:'UTC'});
  const summary=async():Promise<BrowsingFootprintSummaryResponse>=>owner('GET',path+'summary?'+range);
  const items=async(filter:string)=>(await owner('GET',path+'items?'+range+filter)).items.map(
    (row:{evidenceId:string})=>row.evidenceId);
  async function exclude(excludedApps:string){
    const build='/api/plugin-builds/'+encodeURIComponent(BROWSING_FOOTPRINT_BUILD_ID);
    const current=await owner('GET',build);
    await owner('PATCH',build+'/configuration',{expectedRevision:current.revision,operationId:randomUUID(),
      configuration:{...current.configuration,autoAnalyze:false,excludedApps}});
  }
  async function visible(){
    const day=await summary();
    return {summary:day.items.map(row=>row.evidenceId),total:day.totalItems,digests:day.digests.map(row=>row.date),
      apps:day.byApp.map(row=>row.appId).sort(),latest:await items('&limit=1'),
      chrome:await items('&appId='+chrome),webpages:await items('&kind=webpage'),articles:await items('&kind=article')};
  }

  // Analyze once, while only desktop observations exist. All subsequent
  // changes must take effect on read, including for the saved narrative.
  const analysis=await owner('POST',path+'analyze',{date,timeZone:'UTC'});
  assert.equal(analysis.itemsSaved,2);
  const initial=await summary();
  assert.deepEqual(initial.items.map(row=>[row.evidenceId,row.url]),[[mac,uri],[other,'https://journal.example.invalid/plants']]);
  assert.equal(initial.digests.length,1);
  const page=await article();
  const preferred=await summary();
  assert.deepEqual(preferred.items.map(row=>row.evidenceId),[page,other]);
  assert.deepEqual(preferred.digests,[]);

  await exclude('mote.browser');
  assert.deepEqual(await visible(),{summary:[mac,other],total:2,digests:[date],apps:[safari,chrome],
    latest:[mac],chrome:[mac],webpages:[mac,other],articles:[]});

  await exclude('Chrome');
  const noChrome=await visible();
  await exclude('spectra.example.invalid');
  const noDomain=await visible();
  await exclude('');
  assert.deepEqual((await summary()).items.map(row=>row.evidenceId),[page,other]);

  assert.deepEqual({noDomain,noChrome},{
    noDomain:{summary:[other],total:1,digests:[],apps:[safari],latest:[other],chrome:[],webpages:[other],articles:[]},
    noChrome:{summary:[page,other],total:2,digests:[],apps:[safari,'mote.browser'],latest:[page],
      chrome:[],webpages:[other],articles:[page]},
  });
});

test('Ask search keeps only the Browser match for a mirrored Mac page and preserves independent desktop evidence',async t=>{
  const {owner,service,mac,article,desktop,publish,sourceId}=await overlap(t);
  const page=await article();
  const {evidenceReader,diagnostics}=service;
  const agent=evidenceReader.agent({diagnostics});
  const ownerHits=await owner('GET','/api/context/search?query='+query);
  assert.deepEqual(ownerHits.items.map((row:{id:string})=>row.id),[page]);

  const desktopOnly=await agent.search({query,deviceId});
  assert.ok(desktopOnly.some(row=>row.sourceType==='screen'&&row.ocrText.includes(body)));
  assert.ok(desktopOnly.every(row=>row.deviceId===deviceId));
  const excluded=evidenceReader.agent({diagnostics,exposurePolicy:new EvidenceExposurePolicy([{sourceId,allow:false}])});
  const fallback=await excluded.search({query});
  assert.ok(fallback.some(row=>row.deviceId===deviceId&&row.ocrText.includes(body)));
  assert.ok(fallback.every(row=>row.deviceId===deviceId));
  // Open the candidates before the next desktop sample changes the segment.
  // Count every hit even if two addresses lead to the same original.
  const broad=await agent.search({query});
  const originals=await Promise.all(broad.map(async hit=>{
    const opened=await owner('GET','/api/capture-browser/'+hit.id);
    return opened.browserOrigin?.originalId??opened.id;
  }));

  // Same app, window and time bucket. Searching for the mirrored text
  // should still find this segment once it also contains a different sample.
  const extra=await desktop(15,'Notebook calibration visible only on the desktop.');
  await publish();
  const segments=await owner('GET','/api/materials?kind=mote.screen-segment&deviceId='+deviceId);
  assert.equal(segments.items.length,1);
  const [mixed]=segments.items;
  const members=await owner('GET','/api/materials/'+mixed.id+'/members?revision='+mixed.revision);
  assert.deepEqual(members.items.map((row:{ref:string})=>row.ref),['capture:'+mac,'capture:'+extra]);
  const independent=await agent.search({query});
  assert.ok(independent.some(row=>(row.provenance as {uri?:string})?.uri?.startsWith(mixed.ref+'#')));
  assert.ok(independent.some(row=>row.deviceId!==deviceId&&row.ocrText===body));

  assert.deepEqual(originals,[page],'the material index must not reintroduce a copy suppressed by original search');
});
