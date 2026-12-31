import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {browserCentral} from './helpers/browser-central.js';
import {connectBrowser,historyScope,reading} from './helpers/browser-collector.js';
import {turn} from './helpers/browser-discovery.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {BROWSING_FOOTPRINT_BUILD_ID,type BrowsingFootprintSummaryResponse} from '@mote/shared/browsing-footprint';

const a='https://library.example.invalid',b='https://journal.example.invalid';
const title='Finchglass optical bench',text='Finchglass optical bench observations of the violet spectrum.';
const optics=(id:string,uri:string,at:string)=>({...reading(id,uri,text,at),title});
type Fixture=Awaited<ReturnType<typeof setup>>;

async function setup(t:import('node:test').TestContext){
  const host=await browserCentral(t),browser=await connectBrowser(host);
  const start=Date.now()-90_000;
  const at=(seconds:number)=>new Date(start+seconds*1000).toISOString();
  const {owner,service}=host;
  async function desktop(uri:string,when:string){
    const id=randomUUID();
    await owner('POST','/api/captures',{id,deviceId:'generated-desktop',deviceName:'Generated Mac',platform:'macos',
      source:'screen',capturedAt:when,durationMs:0,appId:'com.google.Chrome',appName:'Chrome',windowTitle:title,ocrText:text,
      ocr:{status:'completed',updatedAt:when},
      privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
      metadata:{version:1,observedAt:when,collector:{method:'accessibility'},capture:{browserUrl:uri,textSource:'ax',trigger:'manual'}}},201);
    return id;
  }
  const publish=async()=>{
    await service.materialOrganizer.tick(100);
    await service.materials.index!.tick();
  };
  const search=async()=>(await owner('GET','/api/context/search?query=Finchglass')).items as {id:string}[];
  const path='/api/browser/footprint?'+new URLSearchParams({sourceId:browser.sourceId,after:at(0),before:at(80)});
  return {...host,...browser,at,desktop,publish,search,path};
}

async function forget(f:Fixture,origin:string|null){
  const {selection}=await historyScope(f.owner,f.sourceId,origin);
  await f.owner('POST','/api/browser/history/forget',selection);
  await f.publish();
}

test('control: equal excerpts at different URLs have independent receipts and remain searchable',async t=>{
  const f=await setup(t);
  const mac=await f.desktop(a+'/unrelated',f.at(1));
  const article=await f.put(optics('one',a+'/1',f.at(1)));
  await f.publish();
  const results=await f.search();
  assert.ok(results.some(row=>row.id===mac));
  assert.ok(results.some(row=>row.id===article.id));
  assert.equal((await historyScope(f.owner,f.sourceId,null)).count,1);
  await forget(f,null);
  assert.deepEqual((await f.search()).map(row=>row.id),[mac]);
});

test('overlapping desktop accessibility and Browser evidence yield one retrieval result, preserving both originals and promoting the survivor',async t=>{
  const f=await setup(t);
  const mac=await f.desktop(a+'/1',f.at(7));
  const article=await f.put(optics('one',a+'/1',f.at(7)));
  await f.publish();
  for(const id of [mac,article.id]){
    const raw=await f.owner('GET','/api/capture-browser/'+id);
    assert.equal(raw.ocrText,text);
  }
  assert.deepEqual((await f.search()).map(row=>row.id),[article.id],'prefer explicit page evidence over overlapping desktop text');
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:false});
  assert.deepEqual((await f.search()).map(row=>row.id),[mac]);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:true});
  assert.deepEqual((await f.search()).map(row=>row.id),[article.id]);
  await forget(f,a);
  assert.deepEqual((await f.search()).map(row=>row.id),[mac]);
});

async function readings(f:Fixture){
  const one=optics('one',a+'/1',f.at(8));
  const original=await f.put(one);
  assert.equal((await f.put(one)).duplicate,true);
  const two=await f.put(optics('two',a+'/2',f.at(19)));
  const question=await f.put({...optics('answer',b+'/question/90/answer/19',f.at(26)),
    providerMeta:{browser:{version:1,kind:'answer',answerId:'19',foregroundMs:3700}}});
  const other=await f.put({...reading('other',b+'/seeds','Meadowmint botanical seeds',f.at(52)),title:'Meadowmint garden'});
  await f.put({...turn('assistant','Finchglass conversation must not be counted as a visit',2),observedAt:f.at(41)});
  await f.put(optics('outside',a+'/old',f.at(-120)));
  await f.publish();
  return {ids:[original.id,two.id,question.id] as string[],other:other.id as string};
}

test('default Library feed groups related foreground visits without hiding a directly searched original',async t=>{
  const f=await setup(t),{ids}=await readings(f);
  const range=new URLSearchParams({sourceId:f.sourceId,after:f.at(0),before:f.at(80)});
  const list=async(query='')=>(await f.owner('GET','/api/library/browse?'+range+(query?'&query='+encodeURIComponent(query):''))).items;
  assert.equal((await historyScope(f.owner,f.sourceId,a)).count,3);
  const hits=await f.search();
  assert.ok(ids.every(id=>hits.some(row=>row.id===id)));
  const feed=await list();
  assert.equal(feed.length,3,'one optical topic, one unrelated garden topic and one conversation');
  assert.equal((await list('Meadowmint')).length,1);
});

// Proposed owner projection. Evidence refs keep this navigable and allow the
// same checks after a scoped erasure. No page text or generated model summary
// is accepted in place of the underlying visible originals.
test('owner footprint groups related visits, accounts for foreground time once, and withdraws exact references when a site is forgotten',async t=>{
  const f=await setup(t),{ids,other}=await readings(f);
  assert.equal((await historyScope(f.owner,f.sourceId,null)).count,6);
  const read=async()=>(await f.owner('GET',f.path)).items as {
    title:string;foregroundMs:number;visits:number;evidenceRefs:string[];
  }[];
  const topics=await read();
  assert.equal(topics.length,2);
  const optics=topics.find(topic=>topic.title.includes('Finchglass'));
  assert.ok(optics);
  assert.equal(optics.visits,3);
  assert.equal(optics.foregroundMs,5600*2+3700);
  assert.deepEqual([...optics.evidenceRefs].sort(),ids.map(id=>'capture:'+id).sort());
  assert.ok(topics.some(topic=>topic.evidenceRefs.includes('capture:'+other)));
  await f.collector('GET',f.path,undefined,403);
  await forget(f,a);
  const remaining=await read();
  assert.deepEqual(remaining.flatMap(item=>item.evidenceRefs).sort(),[ids[2],other].map(id=>'capture:'+id).sort());
  assert.equal(remaining.reduce((n,row)=>n+row.foregroundMs,0),5600+3700);
  await forget(f,null);
  assert.deepEqual(await read(),[]);
});

test('the installed footprint consumes current topics and honors source selection, pause and site-only withdrawal',async t=>{
  const f=await setup(t);
  const first=await f.put(optics('one',a+'/a',f.at(10)));
  const second=await f.put(optics('two',b+'/b',f.at(18)));
  const chat=await f.put(turn('assistant','Never a reading topic',1));
  await f.publish();
  const query=new URLSearchParams({from:f.at(0).slice(0,10),to:f.at(100).slice(0,10),tz:'UTC'});
  const path='/api/plugins/browsing-footprint/';
  const summary=async()=>await f.owner('GET',path+'summary?'+query) as BrowsingFootprintSummaryResponse;
  const read=async()=> (await summary()).items.filter(item=>item.source==='browser');
  await f.collector('GET',path+'summary?'+query,undefined,403);
  const initial=await summary();
  assert.equal(initial.totalItems,1);
  assert.deepEqual(initial.topTopics,[{topic:title,count:2}]);
  const [item]=initial.items;
  assert.equal(item.source,'browser');
  assert.equal(item.evidenceId,second.id);
  assert.equal(item.browser?.foregroundMs,11200);
  assert.deepEqual(item.browser?.evidenceRefs,['capture:'+second.id,'capture:'+first.id]);
  assert.ok(!JSON.stringify(initial).includes(chat.id));
  assert.deepEqual((await f.owner('GET',path+'items?'+query+'&appId=mote.browser&kind=article')).items,[item]);
  assert.deepEqual((await f.owner('GET',path+'items?'+query+'&kind=video')).items,[]);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:false});
  assert.deepEqual(await read(),[]);
  assert.deepEqual((await f.owner('GET',f.path)).items,[]);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:true});
  assert.deepEqual(await read(),[item]);
  await authorizeFixtureModels(f.service,{excludedSourceIds:[f.sourceId]});
  assert.deepEqual(await read(),[]);
  assert.equal((await f.owner('GET',f.path)).items.length,1,'the owner can still inspect local history');
  await authorizeFixtureModels(f.service,{excludedSourceIds:[]});
  assert.deepEqual(await read(),[item]);
  await forget(f,b);
  assert.deepEqual((await read()).map(row=>row.browser?.evidenceRefs),[['capture:'+first.id]]);
  await forget(f,a);
  assert.deepEqual((await summary()).topTopics,[]);
  assert.equal((await f.owner('GET','/api/capture-browser/'+chat.id)).ocrText,'Never a reading topic');
});

test('Footprint app and kind filters cannot restore a mirrored visit while its Browser page is visible',async t=>{
  const f=await setup(t),when=f.at(10),date=when.slice(0,10);
  const mac=await f.desktop(a+'/bench',when);
  const path='/api/plugins/browsing-footprint/';
  const query=new URLSearchParams({from:date,to:date,tz:'UTC'});
  const ids=async(filter:string)=>(await f.owner('GET',path+'items?'+query+'&'+filter)).items
    .map((row:{evidenceId:string})=>row.evidenceId);
  await f.owner('POST',path+'analyze',{date,timeZone:'UTC'});
  assert.deepEqual(await ids('appId=com.google.Chrome'),[mac]);
  assert.deepEqual(await ids('kind=webpage'),[mac]);
  const page=await f.put(optics('bench',a+'/bench',when));
  await f.publish();
  assert.deepEqual(await ids('kind=article'),[page.id]);
  assert.deepEqual(await ids('appId=com.google.Chrome'),[]);
  assert.deepEqual(await ids('kind=webpage'),[]);
  await forget(f,a);
  assert.deepEqual(await ids('kind=webpage'),[mac]);
});

test('a saved daily summary respects exclusion of an input omitted from its visit list',async t=>{
  const f=await setup(t),date=f.at(0).slice(0,10),path='/api/plugins/browsing-footprint/';
  // Equal titles in the same app produce one heuristic visit. Both original
  // captures were available to the author of the digest.
  await f.desktop(a+'/first',date+'T00:00:01.000Z');
  await f.desktop(b+'/second',date+'T00:00:21.000Z');
  const query=new URLSearchParams({from:date,to:date,tz:'UTC'});
  const summary=async():Promise<BrowsingFootprintSummaryResponse>=>f.owner('GET',path+'summary?'+query);
  await f.owner('POST',path+'analyze',{date,timeZone:'UTC'});
  const day=await summary();
  assert.equal(day.items.length,1);
  assert.equal(day.digests.length,1);
  const omitted=day.items[0].url===a+'/first'?b:a;
  const build='/api/plugin-builds/'+encodeURIComponent(BROWSING_FOOTPRINT_BUILD_ID);
  const current=await f.owner('GET',build);
  await f.owner('PATCH',build+'/configuration',{expectedRevision:current.revision,operationId:randomUUID(),
    configuration:{...current.configuration,autoAnalyze:false,excludedApps:new URL(omitted).hostname}});
  const filtered=await summary();
  assert.deepEqual(filtered.items,day.items);
  assert.deepEqual(filtered.digests,[]);
});

test('topic representatives are scoped before pagination, and direct search still returns each visit',async t=>{
  const f=await setup(t);
  await readings(f);
  const range=new URLSearchParams({sourceId:f.sourceId,after:f.at(0),before:f.at(80),limit:'1'});
  async function pages(query?:string){
    const refs:string[]=[];
    const params=new URLSearchParams(range);
    if(query)params.set('query',query);
    do{
      const page=await f.owner('GET','/api/library/browse?'+params);
      assert.equal(page.items.length,1);
      assert.ok(!refs.includes(page.items[0].ref));
      refs.push(page.items[0].ref);
      if(!page.nextCursor)break;
      params.set('cursor',page.nextCursor);
      assert.ok(refs.length<8);
    }while(true);
    return refs;
  }
  assert.equal((await pages()).length,3);
  assert.equal((await pages('Finchglass')).length,4);
  const first=await f.owner('GET',f.path+'&limit=1');
  assert.equal(first.nextOffset,1);
  const second=await f.owner('GET',f.path+'&limit=1&offset='+first.nextOffset);
  assert.equal(second.nextOffset,null);
  assert.notEqual(first.items[0].title,second.items[0].title);
});

test('Mac-only discovery is independent of Browser priority, content and time scope',async t=>{
  const f=await setup(t),uri=a+'/mirror';
  const mac=await f.desktop(uri,f.at(6)),other=await f.desktop(uri,f.at(59));
  const page=await f.put(optics('matched',uri,f.at(7)));
  await f.publish();
  const hits=async(filter:Record<string,string>)=>(await f.owner('GET','/api/context/search?'+
    new URLSearchParams({query:'Finchglass',...filter}))).items.map((item:{id:string})=>item.id).sort();
  assert.deepEqual(await hits({}),[other,page.id].sort());
  assert.deepEqual(await hits({source:'screen'}),[mac,other].sort());
  assert.deepEqual(await hits({deviceId:'generated-desktop'}),[mac,other].sort());
  assert.deepEqual(await hits({before:f.at(7)}),[mac]);
  assert.deepEqual(await hits({sourceId:f.sourceId}),[page.id]);
});
