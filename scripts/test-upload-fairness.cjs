// Actual desktop source manager, workers and central HTTP/PostgreSQL; generated files only.
const {mkdtemp,mkdir,writeFile,rm,realpath}=require('node:fs/promises');
const {tmpdir}=require('node:os');const {join}=require('node:path');const {createHash}=require('node:crypto');const assert=require('node:assert/strict');
const {LocalSourceManager}=require('../apps/desktop/dist/source-manager');const {DEFAULT_SOURCE_OPTIONS}=require('../apps/desktop/dist/source-types');
(async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'mote-fair-upload-')));let node,manager;
 try{
  await import('../apps/server/scripts/test-environment.mjs');
  const {buildApp}=await import('../apps/server/dist/app.js');
  node=await buildApp({path:join(root,'mote.yaml'),privateCredential:{token:'generated-fair-upload-token-000000000',tokenPath:join(root,'token')},
    initialDocument:{version:1,revision:0,server:{profile:'test',host:'127.0.0.1',port:0,allowedOrigins:[]},
      storage:{dataDir:join(root,'central'),maxExportBytes:30*1024*1024},execution:{insightIntervalHours:0}}});
  const sequence=[],snapshots=new Set();
  node.app.addHook('onResponse',async(req,reply)=>{
    if(reply.statusCode>=400)throw Error('Fixture request failed '+reply.statusCode);
    if(req.url.includes('/parts/'))sequence.push('part:'+req.url.split('/').at(-1));
    if(req.url==='/api/file-sync/v1/manifests')sequence.push('small-manifest');
    // Current snapshots send the file manifest on the upload-session POST.
    // Verify its identity and bytes. Only a successful response counts.
    if(req.url==='/api/file-sync/v1/uploads'&&req.body?.item.layer==='snapshot'&&reply.statusCode<300){
      const {item,sizeBytes,sha256}=req.body;
      assert.ok(sizeBytes>0&&sizeBytes<1024);
      assert.match(sha256,/^[a-f0-9]{64}$/);
      snapshots.add(item.externalId);
      sequence.push('small-manifest');
    }
    if(req.url.endsWith('/commit'))sequence.push('commit');
  });
  await node.app.listen({host:'127.0.0.1',port:0});
  const large=join(root,'large'),small=join(root,'small');await mkdir(large);await mkdir(small);
  const bytes=Buffer.alloc(20*1024*1024+13,76);await writeFile(join(large,'history.txt'),bytes);
  for(let start=0;start<400;start+=40)await Promise.all(Array.from({length:40},(_,j)=>writeFile(join(small,`note-${String(start+j).padStart(3,'0')}.txt`),`Generated note ${start+j}; recorded ${new Date(Date.UTC(2025,0,1+start+j)).toISOString()}. No personal content.`)));
  manager=new LocalSourceManager(join(root,'device'),{serverUrl:node.app.listeningOrigin,token:'generated-fair-upload-token-000000000',deviceId:'generated-device',syncMode:'manual'},'/never-run-calendar',true);
  await manager.initialize();await manager.addFiles(large,{...DEFAULT_SOURCE_OPTIONS,retention:'archive'});await manager.sync();await manager.addFiles(small,{...DEFAULT_SOURCE_OPTIONS,retention:'snapshot'});await manager.sync();
  assert.equal(manager.pendingStats().pendingRecords,401);let turns=0;
  await manager.flushPending(new AbortController().signal,async()=>{turns++;});
  assert.equal(manager.pendingStats().pendingRecords,0);
  let cursor;const files=new Map();
  do{
    const page=await node.files.list({limit:200,cursor});
    for(const item of page.items){assert.ok(!files.has(item.captureId));files.set(item.captureId,item);}
    cursor=page.nextCursor;
  }while(cursor);
  assert.equal(files.size,401);
  assert.equal(sequence[0],'part:0');assert.ok(sequence.indexOf('small-manifest')>0&&sequence.indexOf('small-manifest')<sequence.indexOf('part:1'));assert.ok(sequence.indexOf('commit')>sequence.indexOf('small-manifest'));assert.ok(turns>=6);
  assert.equal(snapshots.size,400);
  assert.ok(sequence.indexOf('commit')<sequence.indexOf('part:1'),'a complete small file is acknowledged between large parts');
  const archived=[...files.values()].filter(file=>file.hasOriginal);
  assert.equal(archived.length,1);
  const digest=createHash('sha256');for await(const part of node.files.bytes(archived[0].captureId))digest.update(part);assert.equal(digest.digest('hex'),createHash('sha256').update(bytes).digest('hex'));
  console.log(JSON.stringify({ok:true,generatedFiles:401,largeBytes:bytes.length,snapshots:snapshots.size,turns,firstSlice:sequence.slice(0,8),personalDataUsed:false,realModelCalls:0,transport:'actual loopback HTTP with production desktop source manager and central'}));
 }finally{await manager?.close();await node?.app.close();await rm(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
