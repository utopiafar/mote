import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {get as httpGet} from 'node:http';
import {Readable} from 'node:stream';
import sharp from 'sharp';
import {FILE_PART_BYTES,type FileRevision} from '@mote/shared';
import {serializeConfigDocument} from '@mote/shared/config-file';
import {buildApp} from '../src/app.js';
import {configurationFromFile} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';
import {readEvidenceImage} from '../src/evidence-image.js';
import {larkDocumentState} from '../src/connectors/lark-state.js';
import {FILE_THUMBNAIL_MAX_CONCURRENT} from '../src/file-thumbnails.js';

function fileManifest(bytes:Buffer,mimeType:string,title:string,externalId:string):FileRevision{
  return {
    sourceId:'perf-files',
    previousRevision:null,
    item:{externalId,revision:'v1',observedAt:new Date().toISOString(),title,kind:'file',layer:'original',text:'',mimeType,deleted:false},
    relativePath:'generated/'+title,
    sizeBytes:bytes.length,
    sha256:sha256(bytes),
  };
}

async function uploadFile(app:any,headers:Record<string,string>,manifest:FileRevision,bytes:Buffer){
  const started=await app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:manifest});
  assert.equal(started.statusCode,200,started.body);
  const session=started.json();
  if(session.ack)return session.ack as {id:string;sha256:string;sizeBytes:number};
  for(let part=0;part<Math.ceil(bytes.length/FILE_PART_BYTES);part++){
    const put=await app.inject({
      method:'PUT',
      url:`/api/file-sync/v1/uploads/${session.uploadId}/parts/${part}`,
      headers:{...headers,'content-type':'application/octet-stream'},
      payload:bytes.subarray(part*FILE_PART_BYTES,(part+1)*FILE_PART_BYTES),
    });
    assert.equal(put.statusCode,200,put.body);
  }
  const committed=await app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${session.uploadId}/commit`,headers,payload:{}});
  assert.equal(committed.statusCode,200,committed.body);
  return committed.json() as {id:string;sha256:string;sizeBytes:number};
}

async function setupServer(t:test.TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-read-hygiene-'));
  const configFile=join(dir,'mote.yaml');
  const token='generated-read-hygiene-owner-token-12345';
  writeFileSync(configFile,serializeConfigDocument({
    version:1,
    revision:0,
    server:{profile:'test',host:'127.0.0.1',port:0,token},
    storage:{dataDir:dir},
    models:{deployment:{model:''}},
    diagnostics:{level:'silent'},
  }),{mode:0o600});
  const config=configurationFromFile(configFile);
  const node=await buildApp(config,{
    backgroundWorker:false,
    agent:{configured:false,query:async()=>{throw Error('No model in fixtures');},close:async()=>{}},
  });
  const base=await node.app.listen({host:'127.0.0.1',port:0});
  t.after(async()=>{
    await node.app.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const headers={authorization:`Bearer ${token}`};
  const src=await node.app.inject({
    method:'POST',
    url:'/api/sources',
    headers,
    payload:{id:'perf-files',name:'Generated Perf Files',kind:'local-files',deviceId:'perf-mac',platform:'macos',retention:'archive'},
  });
  assert.equal(src.statusCode,200,src.body);
  return {...node,base,headers,token};
}

const defer=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};};
async function until(condition:()=>boolean|Promise<boolean>,what:string){
  const deadline=Date.now()+10000;
  while(!await condition()){assert.ok(Date.now()<deadline,'timed out waiting for '+what);await new Promise(r=>setTimeout(r,10));}
}

test('E2E: image, thumbnail, and multi-part file reads perform zero PostgreSQL writes and keep StorageLedger cache warm',async t=>{
  const {app,store,base,headers}=await setupServer(t);

  // Ingest a synthetic screenshot capture and upload both an image file and a multi-part (>4 MiB) binary file.
  const screenshot=await sharp({create:{width:640,height:400,channels:3,background:{r:30,g:90,b:150}}}).png().toBuffer();
  const captureId=randomUUID();
  await store.ingest({
    id:captureId,
    deviceId:'perf-mac',
    deviceName:'Generated Mac',
    platform:'macos',
    source:'screen',
    capturedAt:new Date().toISOString(),
    durationMs:5000,
    appId:'com.synthetic.viewer',
    appName:'Synthetic Viewer',
    windowTitle:'Generated Frame',
    ocrText:'Generated OCR evidence for read hygiene test',
    privacy:{excluded:false,redacted:false,mode:'local'},
    imageBase64:screenshot.toString('base64'),
    imageMime:'image/png',
  });

  const photo=await sharp({create:{width:800,height:600,channels:3,background:{r:120,g:40,b:90}}}).png().toBuffer();
  const photoAck=await uploadFile(app,headers,fileManifest(photo,'image/png','photo.png','generated://photo'),photo);
  const multiPartBytes=randomBytes(FILE_PART_BYTES+128*1024);
  const binAck=await uploadFile(app,headers,fileManifest(multiPartBytes,'application/octet-stream','archive.bin','generated://bin'),multiPartBytes);

  // Prime /api/status so StorageLedger cache is warm.
  const statusWarm=await fetch(`${base}/api/status`,{headers});
  assert.equal(statusWarm.status,200);
  // Loopback HTTP uses multiple backends. A sequence records even rolled-back
  // row writes in the isolated database, unlike per-connection DML counters.
  await store.db.exec(`CREATE SEQUENCE generated_reads;
    CREATE FUNCTION count_writes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM nextval('generated_reads'); RETURN NULL; END $$;
    DO $$ DECLARE tab regclass;
    BEGIN FOR tab IN SELECT oid FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace LOOP
      EXECUTE format('CREATE TRIGGER counted_write AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION count_writes()',tab);
    END LOOP; END $$`);
  const queries=t.mock.method(store.db,'all');
  try{
    const captureImg=await fetch(`${base}/api/captures/${captureId}/image`,{headers});
    assert.equal(captureImg.status,200);
    assert.deepEqual(Buffer.from(await captureImg.arrayBuffer()),screenshot);

    const browserThumb=await fetch(`${base}/api/capture-browser/${captureId}/image?thumbnail=1`,{headers:{...headers,accept:'image/webp'}});
    assert.equal(browserThumb.status,200);
    assert.ok((await browserThumb.arrayBuffer()).byteLength>0);

    const fileThumb=await fetch(`${base}/api/files/${photoAck.id}/thumbnail`,{headers:{...headers,accept:'image/webp'}});
    assert.equal(fileThumb.status,200);
    assert.ok((await fileThumb.arrayBuffer()).byteLength>0);

    const fileRange=await fetch(`${base}/api/files/${binAck.id}/content`,{headers:{...headers,range:'bytes=0-4095'}});
    assert.equal(fileRange.status,206);
    assert.deepEqual(Buffer.from(await fileRange.arrayBuffer()),multiPartBytes.subarray(0,4096));

    const fileFull=await fetch(`${base}/api/files/${binAck.id}/content`,{headers});
    assert.equal(fileFull.status,200);
    assert.deepEqual(Buffer.from(await fileFull.arrayBuffer()),multiPartBytes);

    assert.equal((await store.db.get('SELECT is_called FROM generated_reads'))!.is_called,false,'asset reads perform no row writes');


    // Subsequent /api/status must hit the warm StorageLedger cache with zero table SUM scans.
    const statusAfter=await fetch(`${base}/api/status`,{headers});
    assert.equal(statusAfter.status,200);
    const meterScans=queries.mock.calls.filter(call=>/sum\(pg_column_size\(t\)\)/i.test(String(call.arguments[0])));
    assert.equal(meterScans.length,0,'reading assets must not invalidate StorageLedger cache');
  }finally{
    queries.mock.restore();
  }
});

test('E2E: GET commitments/goals and Lark state status perform zero DDL and never wipe prepared statement cache',async t=>{
  const node=await setupServer(t);
  const {app,store,base,headers}=node;

  // Create a synthetic note, todo, matter, and prime lark state once.
  const noteId=randomUUID();
  const noteRes=await app.inject({
    method:'POST',
    url:'/api/notes',
    headers,
    payload:{id:noteId,deviceId:'perf-mac',deviceName:'Generated Mac',platform:'macos',capturedAt:new Date().toISOString(),text:'Generated commitment note for read hygiene.'},
  });
  assert.equal(noteRes.statusCode,201,noteRes.body);
  const todoRes=await app.inject({method:'POST',url:'/api/todos',headers,payload:{title:'Generated Todo',description:'',evidenceIds:[noteId]}});
  assert.equal(todoRes.statusCode,201,todoRes.body);
  const todo=todoRes.json() as {id:string};
  const matterRes=await app.inject({
    method:'POST',
    url:'/api/assistant/matter-commands',
    headers,
    payload:{type:'create',requestId:randomUUID(),goal:'Generated Matter Goal',scope:{kind:'all'},evidenceIds:[noteId]},
  });
  assert.equal(matterRes.statusCode,200,matterRes.body);
  const matter=matterRes.json() as {id:string};
  const matterId=matter.id;
  assert.ok(matterId,'expected created matter to return id');

  // Seed a commitment linking both todoId and matterId so reading commitments exercises both reference paths.
  const commitmentId=randomUUID();
  const quote='Generated commitment note';
  const proposed=await node.featureServices.assistantCommitments.publish({
    kind:'commitment',
    commitmentId,
    eventId:randomUUID(),
    occurredAt:new Date().toISOString(),
    summary:'Generated linked commitment',
    evidence:[{id:noteId,offset:0,quote}],
    evidenceDependencies:{version:1,complete:true,ids:[noteId]},
    changes:{title:'Generated linked commitment',status:'confirmed',todoId:todo.id,matterId},
  },undefined,{kind:'all'},()=>{});
  assert.equal(proposed.id,commitmentId);

  // Prime lark state once so schema is installed.
  larkDocumentState(store,'acct-1','src-1','scope-1');

  // Spy on db.exec for DDL statements.
  const ddlCalls:string[]=[];
  const origExec=store.db.exec.bind(store.db);
  store.db.exec=(async (sql:string)=>{
    if(/\b(?:CREATE|DROP|ALTER)\b/i.test(sql))ddlCalls.push(sql);
    return await origExec(sql);
  }) as typeof store.db.exec;

  try{
    const scope=encodeURIComponent(JSON.stringify({kind:'all'}));
    const goals=await fetch(`${base}/api/assistant/goals?scope=${scope}&group=matter`,{headers});
    assert.equal(goals.status,200);
    const commitments=await fetch(`${base}/api/assistant/commitments?scope=${scope}`,{headers});
    assert.equal(commitments.status,200);
    const commitmentsBody=await commitments.json() as {items:{id:string}[]};
    assert.ok(commitmentsBody.items.some(item=>item.id===commitmentId),'expected linked commitment to be returned via HTTP');

    // Repeated Lark document state instantiation + sweepForgotten on clean state must execute zero DDL and zero writes.
    await store.db.transaction(async tx=>{
      await tx.run('SET TRANSACTION READ ONLY');
      const changes=async()=>(await tx.get('SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::bigint n FROM pg_stat_xact_user_tables'))!.n;
      const before=await changes();
      const larkState=larkDocumentState(store,'acct-1','src-1','scope-1');
      await larkState.sweepForgotten();
      assert.equal(await changes(),before,'a clean Lark sweep must leave rows unchanged');
    });
    assert.deepEqual(ddlCalls,[],'read paths must not execute DDL that wipes the prepared-statement cache');
  }finally{
    store.db.exec=origExec;
  }
});

test('E2E: file streaming, detail, and aborted queued thumbnails avoid files.detail() amplification and cancel stampedes',async t=>{
  const {app,files,base,headers}=await setupServer(t);

  // Upload a 9 MiB (3-part) file plus 8 thumbnail images.
  const multiPart=randomBytes(2*FILE_PART_BYTES+1024*1024);
  const bigAck=await uploadFile(app,headers,fileManifest(multiPart,'application/octet-stream','stream.bin','generated://stream'),multiPart);
  const imgIds:string[]=[];
  for(let i=0;i<8;i++){
    const png=await sharp({create:{width:64+i,height:48,channels:3,background:{r:20+i*20,g:50,b:100}}}).png().toBuffer();
    imgIds.push((await uploadFile(app,headers,fileManifest(png,'image/png',`thumb-${i}.png`,`generated://thumb-${i}`),png)).id);
  }

  let detailCalls=0;
  const origDetail=files.detail.bind(files);
  files.detail=(async (id:string,includeArtifacts?:boolean)=>{
    detailCalls++;
    return await origDetail(id,includeArtifacts);
  }) as typeof files.detail;

  try{
    // 1. Streaming a 3-part file over live HTTP must never invoke files.detail().
    const streamed=await fetch(`${base}/api/files/${bigAck.id}/content`,{headers});
    assert.equal(streamed.status,200);
    assert.deepEqual(Buffer.from(await streamed.arrayBuffer()),multiPart);
    assert.equal(detailCalls,0,'GET /api/files/:id/content must use lightweight access checks, not files.detail()');

    // 2. GET /api/files/:id must call files.detail() once (not twice via processing.explain()).
    detailCalls=0;
    const detailRes=await fetch(`${base}/api/files/${bigAck.id}`,{headers});
    assert.equal(detailRes.status,200);
    assert.equal(detailCalls,1,'GET /api/files/:id must invoke files.detail() only once');

    // 3. Aborting queued thumbnail requests must not run post-abort files.detail() stampede.
    detailCalls=0;
    const gate=defer();
    let held=0;
    const origStream=files.stream.bind(files);
    files.stream=((id:string,start?:number,end?:number)=>{
      const inner=origStream(id,start,end);
      return Readable.from((async function*(){
        held++;
        await gate.promise;
        for await(const chunk of inner)yield chunk;
      })());
    }) as typeof files.stream;

    const reqs:ReturnType<typeof httpGet>[]=[];
    try{
      const open=(id:string)=>new Promise<number|null>(resolve=>{
        const r=httpGet(`${base}/api/files/${id}/thumbnail`,{headers,agent:false},res=>{
          res.resume();
          res.on('end',()=>resolve(res.statusCode??null));
        });
        r.on('error',()=>resolve(null));
        reqs.push(r);
      });
      const active=imgIds.slice(0,FILE_THUMBNAIL_MAX_CONCURRENT).map(open);
      await until(()=>held===FILE_THUMBNAIL_MAX_CONCURRENT,'thumbnail slots to fill');
      const queuedIndices:number[]=[];
      const queued=imgIds.slice(FILE_THUMBNAIL_MAX_CONCURRENT).map(id=>{
        const idx=reqs.length;
        queuedIndices.push(idx);
        return open(id);
      });
      await new Promise(r=>setTimeout(r,80));
      for(const idx of queuedIndices)reqs[idx].destroy();
      await Promise.all(queued);
      gate.resolve();
      const activeStatuses=await Promise.all(active);
      assert.deepEqual(activeStatuses,Array(FILE_THUMBNAIL_MAX_CONCURRENT).fill(200));
      assert.equal(detailCalls,0,'thumbnail route and aborted queued thumbnails must never call files.detail()');
    }finally{
      gate.resolve();
      files.stream=origStream;
      for(const r of reqs)r.destroy();
    }
  }finally{
    files.detail=origDetail;
  }
});

test('E2E: readEvidenceImage reads a multi-hundred-KiB image in a single asset pass instead of 64 KiB slices',async t=>{
  const {app,store,files,archivedFiles,headers}=await setupServer(t);

  // Build an uncompressed-noise PNG > 512 KiB (well above MAX_RAW_READ_BYTES = 64 KiB).
  const width=512,height=512,noise=randomBytes(width*height*3);
  const largePng=await sharp(noise,{raw:{width,height,channels:3}}).png({compressionLevel:0}).toBuffer();
  assert.ok(largePng.byteLength>512*1024,`expected PNG > 512 KiB, got ${largePng.byteLength}`);
  const ack=await uploadFile(app,headers,fileManifest(largePng,'image/png','large-noise.png','generated://large-noise'),largePng);

  let assetBytesCalls=0;
  const origBytes=store.assets.bytesAsync.bind(store.assets);
  store.assets.bytesAsync=((...args:Parameters<typeof origBytes>)=>{
    assetBytesCalls++;
    return origBytes(...args);
  }) as typeof store.assets.bytesAsync;

  try{
    const result=await readEvidenceImage(store,files,archivedFiles,{id:ack.id,view:'image'},()=>true);
    assert.equal(result.mimeType,'image/png');
    assert.equal(result.imageView.original.width,width);
    assert.equal(result.imageView.original.height,height);
    assert.equal(assetBytesCalls,1,'readEvidenceImage must read the file asset in one pass instead of 64 KiB slices');
  }finally{
    store.assets.bytesAsync=origBytes;
  }
});
