import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {EvidenceDependencies,QueryScope} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {AssistantCardPublication} from '../src/assistant-cards.js';
import {StoreError} from '../src/evidence-store.js';
import {publishMobileLayoutOutputs} from '../src/mobile-layout-parsers/outputs.js';

const all:QueryScope={kind:'all'};
const dependencies=(ids:string[]):EvidenceDependencies=>({version:1,complete:true,ids});

async function fixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-assistant-feed-'));
 const config:ConfigurationPlatformOptions={path:directory+'/mote.yaml',privateCredential:{token:'generated-feed-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token},cards=node.featureServices.assistantCards;
 const publish=async (input:AssistantCardPublication,expectedRevision:number|undefined=undefined,scope:QueryScope=all)=>await cards.publish(input,expectedRevision,scope,async ids=>{if((await Promise.all(ids.map(async id=>!await node.featureServices.evidenceReader.memories.isCurrentEvidence(id)))).some(Boolean))throw new StoreError('Generated evidence is no longer current',409);});
 const capture=async(text:string)=>{const id=randomUUID();await node.store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:text});return id;};
 const item=(id:string,title:string,extra:Partial<AssistantCardPublication>={}):AssistantCardPublication=>({id,kind:'activity',matterId:null,version:'one',state:'open',title,body:'Generated body for '+title,evidence:[],evidenceDependencies:dependencies([]),...extra});
 const query=(values:Record<string,string>={})=>new URLSearchParams({scope:JSON.stringify(all),...values});
 const feed=async(values:Record<string,string>={})=>{const response=await node.app.inject({url:'/api/assistant-cards?'+query(values),headers});assert.equal(response.statusCode,200,response.body);return response.json();};
 const setCreated=async (id:string,at:string)=>await node.store.db.run('UPDATE assistant_cards SET created_at=$1 WHERE id=$2', [at,id]);
 const saveInsight=async (id:string,at:string,title:string,answer:string)=>await node.store.db.run('INSERT INTO insights(id,created_at,json) VALUES($1,$2,$3)', [id,at,JSON.stringify({answer,artifact:{id,title,html:'<p>Generated</p>',createdAt:at,skillId:'personal-insight',skillVersion:'1'}})]);
 return {node,cards,headers,publish,capture,item,query,feed,setCreated,saveInsight};
}

test('assistant feed filters, categories, discoveries and cursors use generated data',async t=>{
 await t.test('FE1-01 a three-day window keeps today and yesterday, not last week',async t=>{
  const f=await fixture(t),now=Date.now();
  const today=await f.publish(f.item(randomUUID(),'FE1-01 today')),yesterday=await f.publish(f.item(randomUUID(),'FE1-01 yesterday')),lastWeek=await f.publish(f.item(randomUUID(),'FE1-01 last week'));
  await f.setCreated(today.id,new Date(now).toISOString());await f.setCreated(yesterday.id,new Date(now-24*60*60*1000).toISOString());await f.setCreated(lastWeek.id,new Date(now-8*24*60*60*1000).toISOString());
  const page=await f.feed({window:'3d',tz:'UTC',limit:'50'});
  const ids=page.items.map((value:{id:string})=>value.id);
  assert.ok(ids.includes(today.id));assert.ok(ids.includes(yesterday.id));assert.ok(!ids.includes(lastWeek.id));
 });

 await t.test('FE1-02 unread excludes read cards and counts drop after marking read',async t=>{
  const f=await fixture(t),first=await f.publish(f.item(randomUUID(),'FE1-02 first')),second=await f.publish(f.item(randomUUID(),'FE1-02 second'));
  let page=await f.feed({unread:'1',limit:'50'});assert.deepEqual(page.items.map((value:{id:string})=>value.id).sort(),[first.id,second.id].sort());
  await f.cards.feedback(first.id,{expectedRevision:first.revision,action:'read'},all);
  page=await f.feed({unread:'1',limit:'50'});assert.deepEqual(page.items.map((value:{id:string})=>value.id),[second.id]);
  await f.cards.feedback(second.id,{expectedRevision:second.revision,action:'read'},all);
  page=await f.feed({unread:'1',limit:'50'});assert.deepEqual(page.items,[]);
 });

 await t.test('FE1-03 an activity kind excludes suggestions and questions',async t=>{
  const f=await fixture(t),activity=await f.publish(f.item(randomUUID(),'FE1-03 activity')),suggestion=await f.publish(f.item(randomUUID(),'FE1-03 suggestion',{kind:'suggestion'})),question=await f.publish(f.item(randomUUID(),'FE1-03 question',{kind:'question'}));
  const page=await f.feed({kinds:'activity',limit:'50'});
  const ids=page.items.map((value:{id:string})=>value.id);
  assert.ok(ids.includes(activity.id));assert.ok(!ids.includes(suggestion.id));assert.ok(!ids.includes(question.id));
 });

 await t.test('FE1-04 model categories count correctly and an uncategorized card still lists',async t=>{
  const f=await fixture(t),workA=await f.publish(f.item(randomUUID(),'FE1-04 work A',{category:'工作'})),workB=await f.publish(f.item(randomUUID(),'FE1-04 work B',{category:'工作'})),life=await f.publish(f.item(randomUUID(),'FE1-04 life',{category:'生活'})),plain=await f.publish(f.item(randomUUID(),'FE1-04 plain'));
  const page=await f.feed({limit:'50'});
  assert.deepEqual(page.categories,[{name:'工作',count:2},{name:'生活',count:1}]);
  const plainItem=page.items.find((value:{id:string})=>value.id===plain.id);assert.ok(plainItem);assert.equal(plainItem.category,undefined);
  const work=await f.feed({category:'工作',limit:'50'});
  assert.deepEqual(work.items.map((value:{id:string})=>value.id).sort(),[workA.id,workB.id].sort());
  assert.deepEqual(work.categories,[{name:'工作',count:2},{name:'生活',count:1}],'counts keep the other categories visible');
  assert.ok(!work.items.some((value:{id:string})=>value.id===life.id));
 });

 await t.test('FE1-05 overlong or control-character annotations are dropped without losing the card',async t=>{
  const f=await fixture(t),card=await f.publish(f.item(randomUUID(),'FE1-05 annotated',{category:'工作',subject:'x'.repeat(41),action:'bad\u0001action',gist:'y'.repeat(121)}));
  const page=await f.feed({q:'FE1-05',limit:'50'}),saved=page.items.find((value:{id:string})=>value.id===card.id);
  assert.ok(saved);assert.equal(saved.category,'工作');assert.equal(saved.subject,undefined);assert.equal(saved.action,undefined);assert.equal(saved.gist,undefined);
 });

 await t.test('FE1-06 deleting the cited original withdraws the card on the next feed read',async t=>{
  const f=await fixture(t),original=await f.capture('Generated FE1-06 original'),card=await f.publish(f.item(randomUUID(),'FE1-06 deleted source',{evidence:[{id:original,quote:'Generated FE1-06 original'}],evidenceDependencies:dependencies([original])}));
  assert.ok((await f.feed({q:'FE1-06',limit:'50'})).items.some((value:{id:string})=>value.id===card.id));
  const deletion=await f.node.app.inject({method:'DELETE',url:'/api/captures/'+original,headers:f.headers});assert.equal(deletion.statusCode,200,deletion.body);
  assert.ok(!(await f.feed({q:'FE1-06',limit:'50'})).items.some((value:{id:string})=>value.id===card.id));
 });

 await t.test('FE1-07 searching a gist returns the card and paginates without repeats',async t=>{
  const f=await fixture(t),first=await f.publish(f.item(randomUUID(),'FE1-07 first',{gist:'Generated searchable needle'})),second=await f.publish(f.item(randomUUID(),'FE1-07 second',{gist:'Generated searchable needle'})),other=await f.publish(f.item(randomUUID(),'FE1-07 other',{gist:'Generated different text'}));
  const page=await f.feed({q:'needle',limit:'1'});assert.equal(page.items.length,1);assert.ok(page.nextCursor);
  const secondPage=await f.feed({q:'needle',limit:'1',cursor:page.nextCursor});assert.equal(secondPage.items.length,1);
  const ids=[page.items[0].id,secondPage.items[0].id];assert.deepEqual(ids.sort(),[first.id,second.id].sort());assert.equal(secondPage.nextCursor,null);
  assert.ok(!ids.includes(other.id));
  const decoded=JSON.parse(Buffer.from(page.nextCursor,'base64url').toString());decoded.id=randomUUID();
  const tampered=await f.node.app.inject({url:'/api/assistant-cards?'+f.query({q:'needle',limit:'1',cursor:Buffer.from(JSON.stringify(decoded)).toString('base64url')}),headers:f.headers});
  assert.equal(tampered.statusCode,400,tampered.body);
 });

 await t.test('FE1-08 discoveries can be selected alone and merge with cards by time',async t=>{
  const f=await fixture(t),now=Date.now(),insightA=randomUUID(),insightB=randomUUID(),cardA=await f.publish(f.item(randomUUID(),'FE1-08 card A')),cardB=await f.publish(f.item(randomUUID(),'FE1-08 card B'));
  await f.saveInsight(insightA,new Date(now-1000).toISOString(),'Generated discovery A','# Generated discovery A\n\nGenerated body A');
  await f.saveInsight(insightB,new Date(now-3000).toISOString(),'Generated discovery B','Generated body B');
  await f.setCreated(cardA.id,new Date(now-2000).toISOString());await f.setCreated(cardB.id,new Date(now-4000).toISOString());
  const alone=await f.feed({kinds:'discovery',limit:'50'});assert.deepEqual(alone.items.map((value:{id:string})=>value.id),[insightA,insightB]);
  const seen:string[]=[];let cursor:string|undefined;
  for(let page=0;page<4;page++){
   const body=await f.feed({kinds:'activity,discovery',limit:'1',...(cursor?{cursor}:{})});
   assert.equal(body.items.length,1);seen.push(body.items[0].id);cursor=body.nextCursor??undefined;
  }
  assert.deepEqual(seen,[insightA,cardA.id,insightB,cardB.id]);
  assert.equal(new Set(seen).size,seen.length);assert.equal(cursor,undefined);
 });

 await t.test('FE1-09 the same card falls in each timezone own today',async t=>{
  const f=await fixture(t),card=await f.publish(f.item(randomUUID(),'FE1-09 boundary')),now=new Date(),utcStart=new Date(now);utcStart.setUTCHours(0,0,0,0);
  // Shanghai is UTC+8. When the UTC date is already behind Shanghai, a time
  // just after UTC midnight is still the previous Shanghai day; before 16:00Z
  // the previous Shanghai morning is already the current Shanghai day.
  const shanghaiStart=utcStart.getTime()+(now.getUTCHours()>=16?16:-8)*60*60*1000;
  const boundary=new Date(now.getUTCHours()>=16?utcStart.getTime()+60*1000:shanghaiStart+60*1000).toISOString();
  await f.setCreated(card.id,boundary);
  const shanghai=await f.feed({window:'today',tz:'Asia/Shanghai',limit:'50'}),utc=await f.feed({window:'today',tz:'UTC',limit:'50'});
  const shanghaiExpected=Date.parse(boundary)>=shanghaiStart&&Date.parse(boundary)<shanghaiStart+24*60*60*1000,utcExpected=Date.parse(boundary)>=utcStart.getTime()&&Date.parse(boundary)<utcStart.getTime()+24*60*60*1000;
  assert.notEqual(shanghaiExpected,utcExpected,'the generated boundary distinguishes the two local days');
  assert.equal(shanghai.items.some((value:{id:string})=>value.id===card.id),shanghaiExpected);
  assert.equal(utc.items.some((value:{id:string})=>value.id===card.id),utcExpected);
 });

 await t.test('feed rejects a limit above the page contract and a cursor for other filters',async t=>{
  const f=await fixture(t);await f.publish(f.item(randomUUID(),'FE1 limit one'));await f.publish(f.item(randomUUID(),'FE1 limit two'));
  const tooMany=await f.node.app.inject({url:'/api/assistant-cards?'+f.query({limit:'51'}),headers:f.headers});assert.equal(tooMany.statusCode,400);
  const first=await f.feed({limit:'1'}),other=await f.node.app.inject({url:'/api/assistant-cards?'+f.query({limit:'1',window:'week',cursor:first.nextCursor}),headers:f.headers});
  assert.equal(other.statusCode,400,other.body);
 });
});

test('mobile tracks filter before counting and paging, preserve links, and apply to older versions',async t=>{
 const f=await fixture(t),db=f.node.store.db,now=Date.now(),appName='Generated digest';
 const capture=async(quote:string,platform='android')=>{
  const id=randomUUID();
  await f.node.store.ingest({id,deviceId:'generated-handset',deviceName:'Generated',source:'screen',platform,appName,appId:'test.mobile',
   capturedAt:new Date(now-1000).toISOString(),ocrText:quote,durationMs:0});
  return {id,quote,offset:0};
 };
 const proposal=(proof:Awaited<ReturnType<typeof capture>>,title:string,minutes:number,overrides:Partial<AssistantCardPublication>={})=>
  f.item(randomUUID(),title,{evidence:[proof],evidenceDependencies:dependencies([proof.id]),category:'资讯',
   activity:{kind:'milestone',at:new Date(now-minutes*60_000).toISOString()},...overrides});
 const one=await capture('Generated post on wetland species'),two=await capture('Generated habitat comparison','ios');
 const first=await f.publish(proposal(one,'Generated wetland research',2,{matterId:randomUUID()}));
 const second=await f.publish(proposal(two,'Generated browsing',4,{gist:'Wetland comparison'}));
 const chat=await f.publish(proposal(await capture('Both parties agreed on a visit.'),'Chat confirmed a visit',3,{category:'生活'}));
 const withoutTrack=(id:string)=>db.run("UPDATE assistant_card_versions SET private_json=private_json-'track'-'sourceApp' WHERE card_id=$1",[id]);
 // Simulate a head written before server-side classification.
 await withoutTrack(second.id);
 const legacy=await f.publish(proposal(await capture('Generated dashboard tabs'),'Generated navigation',1));
 await withoutTrack(legacy.id);
 await db.run("UPDATE assistant_card_versions SET private_json=jsonb_set(private_json,'{action}',to_jsonb('停在工作台'::text)) WHERE card_id=$1", [legacy.id]);
 const query={kinds:'activity',window:'3d',tz:'Asia/Shanghai'};
 const page=await f.feed(query);
 assert.deepEqual(page.items.map((row:any)=>[row.id,row.track]),[[first.id,'browsing'],[chat.id,'main'],[second.id,'browsing']]);
 assert.equal(page.items[0].matterId,first.matterId);
 assert.equal(page.items[2].sourceApp,appName);
 assert.deepEqual(page.categories,[{name:'资讯',count:2},{name:'生活',count:1}]);
 assert.equal((await f.cards.get(legacy.id,all)).id,legacy.id);
 assert.equal((await f.cards.history(legacy.id,{scope:all})).items.length,1);
 assert.equal((await db.get<{private_json:{track:string}}>('SELECT private_json FROM assistant_card_versions WHERE card_id=$1', [first.id]))?.private_json.track,'browsing');
 const unread=await f.feed({...query,unread:'1'});
 assert.deepEqual(unread.items.map((row:any)=>row.id),[chat.id]);
 assert.deepEqual(unread.categories,[{name:'生活',count:1}]);
 const search={...query,q:'wetland',category:'资讯',limit:'1'};
 const a=await f.feed(search),b=await f.feed({...search,cursor:a.nextCursor});
 assert.deepEqual([a.items[0].id,b.items[0].id,b.nextCursor],[first.id,second.id,null]);
 assert.deepEqual(b.categories,[{name:'资讯',count:2}]);
 const url='/api/assistant-cards?'+f.query(query);
 const response=await f.node.app.inject({url,headers:f.headers});
 const headers={...f.headers,'if-none-match':String(response.headers.etag)};
 assert.equal((await f.node.app.inject({url,headers})).statusCode,304);
 const matter={id:randomUUID()};
 await f.cards.followActivity(second.id,second.revision,()=>matter,()=>matter);
 const changed=await f.node.app.inject({url,headers});
 assert.equal(changed.statusCode,200);
 assert.equal(changed.json().items[2].matterId,matter.id);
 const read=await f.cards.feedback(first.id,{action:'read',expectedRevision:first.revision},all);
 const update=proposal(two,'Generated passive rewrite',0,{id:first.id,version:'second'});
 const current=await f.publish(update,read.revision);
 assert.deepEqual([current.title,current.readAt,current.activity],[first.title,read.readAt,first.activity]);
 assert.equal((await f.cards.history(first.id,{scope:all})).items[0]?.activity?.kind,'detail');
});

test('idle UI, zero-duration settings and empty comments cannot create suggestions or feed cards',async t=>{
 const f=await fixture(t);
 for(const text of ['工作台 消息 通讯录 我的','Settings','Settings 0ms','工作台 待办 0 未读 0','Top comments 0 Reply','评论区 加载中','还没有评论 说点什么','0 comments Add a comment']){
  const id=randomUUID();
  await f.node.store.ingest({id,deviceId:'generated-handset',deviceName:'Generated',platform:'android',source:'screen',
   capturedAt:new Date().toISOString(),ocrText:text,durationMs:0});
  for(const kind of ['activity','suggestion'] as const){
   const item=f.item(randomUUID(),'Generated organization offer',{kind,evidence:[{id,quote:text}],evidenceDependencies:dependencies([id])});
   assert.equal(await f.cards.publishProposal(item,undefined,all,()=>{}),undefined);
  }
  assert.equal((await f.node.store.evidence([id]))[0]?.ocrText,text);
 }
 assert.deepEqual(await f.cards.ideaCandidates(all,Date.now()),[]);
 assert.deepEqual((await f.feed()).items,[]);
 assert.equal((await f.node.store.db.get('SELECT count(*) AS n FROM assistant_card_versions'))?.n,0);
});

test('mobile provenance separates quoted first-person posts, confirmed actions and old inbox-only suggestions',async t=>{
 const f=await fixture(t),appId='test.generated',db=f.node.store.db;
 const mobile=async(quote:string,title:string,body:string)=>{
  const id=randomUUID();
  await f.node.store.ingest({id,deviceId:'generated-mobile',deviceName:'Generated',platform:'android',source:'screen',
   appId,appName:'Generated reader',capturedAt:new Date().toISOString(),ocrText:quote,durationMs:0});
  return f.item(randomUUID(),title,{body,evidence:[{id,quote,offset:0}],evidenceDependencies:dependencies([id])});
 };
 const annotate=async (item:AssistantCardPublication,fact:NonNullable<Parameters<typeof publishMobileLayoutOutputs>[3]['fact']>)=>
  await publishMobileLayoutOutputs(db,item.evidence[0]!.id,{packageName:appId,screenHeight:640,screenWidth:360},
   {matched:true,parserId:'generated',parserVersion:'1',confidence:1,fact});
 const article=await mobile('I booked a canoe.','Generated canoe story','I booked a canoe.');
 await annotate(article,{kind:'content_view',app:appId,title:'Generated canoe story',bodyPreview:article.body});
 assert.equal((await f.publish(article)).track,'browsing');
 const comment=await mobile('Comment: I confirmed a second date.','Generated discussion','I confirmed a second date.');
 assert.equal((await f.publish(comment)).track,'browsing');
 const chat=await mobile('双方约定明天复核样稿','私聊敲定校样时间','双方约定明天复核样稿。');
 assert.equal((await f.publish(chat)).track,'main');
 const payment=await mobile('Generated payment receipt','Generated purchase','Generated payment received.');
 await annotate(payment,{kind:'payment_receipt',app:appId,currency:'CNY',merchant:'Generated store',amount:2});
 assert.equal((await f.publish(payment)).track,'main');
 const idle=await mobile('Generated inbox tabs and counters','整理工作台消息列表','只显示未读标记和切换入口。');
 assert.equal(await f.cards.publishProposal({...idle,kind:'suggestion'},undefined,all,()=>{}),undefined);
 const legacy=await f.publish({...idle,kind:'suggestion',title:'Generated possible task',body:'Generated potential follow-up.'});
 await db.run("UPDATE assistant_card_versions SET private_json=(private_json-'track'-'sourceApp')||jsonb_build_object('title',$1::text,'body',$2::text) WHERE card_id=$3", [idle.title,idle.body,legacy.id]);
 assert.equal((await f.cards.get(legacy.id,all)).body,idle.body);
 assert.deepEqual(await f.cards.ideaCandidates(all,Date.now()),[]);
 const shell=await mobile('12:30 Like 12:31 View replies','补齐评论正文','只看到时间和点赞按钮。');
 assert.equal(await f.cards.publishProposal({...shell,kind:'suggestion'},undefined,all,()=>{}),undefined);
 const search=await f.feed({q:'Generated reader'});
 assert.deepEqual(new Set(search.items.map((row:{id:string})=>row.id)),new Set([article.id,comment.id]));
});

test('publication fills missing activity metadata from the cited original without promoting a detail',async t=>{
 const f=await fixture(t),initial=await f.capture('Generated initial decision.'),next=await f.capture('Generated new supporting context.');
 const head=await f.publish(f.item(randomUUID(),'Generated stable headline',{
  activity:{kind:'milestone',at:'2026-09-30T13:00:00.000Z'},evidence:[{id:initial,quote:'Generated initial decision.'}],evidenceDependencies:dependencies([initial]),
 }));
 const read=await f.cards.feedback(head.id,{action:'read',expectedRevision:head.revision},all);
 const supplement=f.item(head.id,'Generated unsolicited rewrite',{version:'two',reminderReason:'Generated detail',
  evidence:[{id:next,quote:'Generated new supporting context.'}],evidenceDependencies:dependencies([next])});
 const current=await f.publish(supplement,read.revision);
 assert.deepEqual([current.title,current.activity,current.readAt],[head.title,head.activity,read.readAt]);
 const latest=(await f.cards.history(head.id,{scope:all})).items[0]!;
 assert.deepEqual(latest.activity,{kind:'detail',at:'2026-10-01T00:00:00.000Z'});
 assert.equal(latest.reminderReason,undefined);
 assert.equal((await f.publish({...supplement,version:'three'},current.revision)).revision,current.revision);
});
