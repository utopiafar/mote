import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import {uiRulesSchema,uiSnapshotSchema,extractUiPages,uiPageText} from '@mote/shared';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const uiPageFixture={
 platform:'android' as const,
 snapshot:{
  appId:'dev.generated.reader',appVersion:'8.0.78',activity:'dev.generated.reader.ArticleActivity',
  observedAt:'2026-10-10T08:00:00Z',truncated:false,
  nodes:[
   {id:'root',resourceId:'dev.generated.reader:id/article',role:'android.view.ViewGroup',bounds:{x:0,y:0,width:320,height:40},text:''},
   {id:'title',parentId:'root',childIndex:0,resourceId:'dev.generated.reader:id/title',role:'android.widget.TextView',bounds:{x:0,y:0,width:320,height:40},text:'Generated UI article heading'},
   {id:'body',parentId:'root',childIndex:1,resourceId:'dev.generated.reader:id/body',role:'android.widget.TextView',bounds:{x:0,y:40,width:320,height:80},text:'Generated visible body paragraph.'},
  ],
 },
 rules:[{
  formatVersion:3 as const,id:'generated-article-android-8.0.78',version:'1',platform:'android' as const,
  appId:'dev.generated.reader',appVersion:'8.0.78',activity:'dev.generated.reader.ArticleActivity',kind:'article',
  region:{resourceId:'dev.generated.reader:id/article'},
  fields:{
   title:{select:{resourceId:'dev.generated.reader:id/title'},required:true},
   body:{select:{resourceId:'dev.generated.reader:id/body'},cardinality:'many' as const,required:true},
  },
 }],
};

test('UI pages ingest, retry, browse, index and export without an image or OCR job',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-ui-e2e-')),token='generated-ui-page-owner-token-000000';
 const config:ConfigurationPlatformOptions={path:(dir)+'/mote.yaml',privateCredential:{token:token,tokenPath:join(dir,'token')},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 const {app,store}=await buildApp(config,{agent:{configured:false,query:async()=>{throw Error('No live models');},close:async()=>{}}});
 t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
 const f=uiPageFixture;
 const page=extractUiPages(uiSnapshotSchema.parse(f.snapshot),uiRulesSchema.parse(f.rules),f.platform)[0]!;
 const at=page.observations.lastAt;
 const record={id:randomUUID(),deviceId:'fixture-page',deviceName:'Generated',platform:f.platform,capturedAt:at,durationMs:0,source:'ui_page',appId:f.snapshot.appId,appName:'Generated App',ocrText:uiPageText(page),privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},metadata:{version:1,observedAt:at,collector:{method:'accessibility'},uiPage:page}};
 const headers={authorization:`Bearer ${token}`};
 for(const status of [201,200]){const response=await app.inject({method:'POST',url:'/api/captures',headers,payload:record});assert.equal(response.statusCode,status,response.body);}
 const storedPage={...page,observations:{...page.observations,firstAt:new Date(page.observations.firstAt).toISOString(),lastAt:new Date(page.observations.lastAt).toISOString()}};
 const detail=await app.inject({url:`/api/capture-browser/${record.id}`,headers});assert.equal(detail.statusCode,200);assert.deepEqual(detail.json().metadata.uiPage,storedPage);assert.equal(detail.json().blobHash,null);
 const list=await app.inject({url:'/api/capture-browser?source=ui_page',headers});assert.equal(list.statusCode,200);assert.equal(list.json().totalCount,1);assert.equal(list.json().items[0].hasImage,false);assert.equal(list.json().items[0].ocr.status,'not_applicable');
 assert.equal((await app.inject({url:`/api/capture-browser/${record.id}/image`,headers})).statusCode,404);
 assert.deepEqual((await store.search({query:'Generated'})).map(r=>r.id),[record.id]);
 assert.deepEqual(await store.search({query:'absentxyzqqtoken'}),[]);
 const archive=await store.exportArchive(10_000_000);assert.equal(archive.captures.find(r=>r.id===record.id)?.metadata?.uiPage?.adapterId,page.adapterId);
 assert.equal((await store.db.get("SELECT count(*) AS n FROM pipeline_work_queue WHERE kind='perception_job' AND item_id=$1", [record.id]))?.n,0);
 const changed=await app.inject({method:'POST',url:'/api/captures',headers,payload:{...record,ocrText:'forged'}});assert.equal(changed.statusCode,400);
 const activity=await app.inject({method:'POST',url:'/api/captures',headers,payload:{...record,id:randomUUID(),privacy:{...record.privacy,collection:'activity'}}});assert.equal(activity.statusCode,400);
 const legacyPage={version:1,scope:'visible_window',adapterId:'generated.legacy',adapterVersion:'1',appVersion:f.snapshot.appVersion,activity:f.snapshot.activity,status:'partial',truncated:false,
   nodes:[{id:'legacy',resourceId:'generated:id/text',role:'android.widget.TextView',text:'Generated legacy selected node',bounds:{x:0,y:0,width:100,height:20}}]};
 const legacy=await app.inject({method:'POST',url:'/api/captures',headers,payload:{...record,id:randomUUID(),ocrText:'Generated legacy selected node',metadata:{...record.metadata,uiPage:legacyPage}}});
 assert.equal(legacy.statusCode,400,'old page versions are rejected instead of converted');
 const invite=await app.inject({method:'POST',url:'/api/connections/invitations',headers,payload:{serverUrl:'https://fixture.invalid',label:'Generated'}});
 const redeem=await app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invite.json().invitation.code,deviceId:'other-page',deviceName:'Other',platform:'android'}});
 const foreign=await app.inject({url:`/api/capture-browser/${record.id}`,headers:{authorization:`Bearer ${redeem.json().token}`}});assert.equal(foreign.statusCode,200);
});
