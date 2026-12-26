import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile,writeFile,symlink,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DiagnosticLogStore} from '../src/diagnostic-log-store.mjs';
import {DEFAULT_LOG_RETENTION,type LogRetention} from '../src/log-retention-config.mjs';

async function fixture(t:import('node:test').TestContext,options:Record<string,unknown>={}){
  const directory=await mkdtemp(join(tmpdir(),'mote-level-logs-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  let at=new Date('2026-10-01T12:00:00Z');
  const retention=Object.fromEntries(Object.entries(DEFAULT_LOG_RETENTION).map(([k,v])=>[k,{...v,maxBytes:8192}])) as LogRetention;
  const store=new DiagnosticLogStore(directory,{maxBytes:1024,maxTotalBytes:32768,retention,minFreeBytes:0,now:()=>at,...options});
  await store.init();
  const record=(channel:'error'|'warn'|'info'|'debug'|'trace',body:string)=>({channel,at:at.toISOString(),line:JSON.stringify({at:at.toISOString(),body})+'\n'});
  return {directory,store,record,clock:(date:string)=>{at=new Date(date);},retention};
}

test('trace capacity and a UTC date change cannot delete yesterday\'s failure',async t=>{
  const f=await fixture(t);
  await f.store.append([f.record('error','Generated failure: HTTP 503')]);
  f.clock('2026-10-02T00:00:01Z');
  for(let i=0;i<40;i++)await f.store.append([f.record('trace','Generated context '+i+'x'.repeat(500))]);
  const snapshot=f.store.snapshot();
  assert.ok(snapshot.channels.find(c=>c.channel==='trace')!.bytes<=8192);
  const error=snapshot.files.find(f=>f.channel==='error')!;
  assert.match(error.name,/^central\.error\.2026-10-01\.001\.ndjson$/);
  assert.match(await readFile(join(f.directory,error.name),'utf8'),/HTTP 503/);
  assert.equal(snapshot.lastCleanup?.reason,'channel_capacity');
  const restarted=new DiagnosticLogStore(f.directory,{retention:f.retention,maxBytes:1024,maxTotalBytes:32768,minFreeBytes:0,now:()=>new Date('2026-10-02T00:01:00Z')});
  await restarted.init();
  assert.equal(restarted.snapshot().files.some(f=>f.channel==='error'),true);
});

test('expiry uses the event date and lowering capacity removes whole oldest segments without truncating survivors',async t=>{
  const f=await fixture(t);
  for(let i=0;i<8;i++)await f.store.append([f.record('info','Generated '+i+'x'.repeat(600))]);
  const originals=new Map(await Promise.all(f.store.files.map(async file=>[file.name,await readFile(join(f.directory,file.name),'utf8')])));
  const small=new DiagnosticLogStore(f.directory,{retention:{...f.retention,info:{days:7,maxBytes:2048}},maxTotalBytes:32768,minFreeBytes:0,now:()=>new Date('2026-10-02T00:00:00Z')});
  await small.init();
  assert.ok(small.snapshot().channels.find(c=>c.channel==='info')!.bytes<=2048);
  for(const file of small.files)assert.equal(await readFile(join(f.directory,file.name),'utf8'),originals.get(file.name));
  f.clock('2026-11-03T00:00:00Z');
  await f.store.refresh();
  assert.equal(f.store.files.length,0);
  assert.equal(f.store.snapshot().lastCleanup?.reason,'expired');
});

test('global pressure deletes trace before errors across both Central and supervisor writers',async t=>{
  const f=await fixture(t,{maxTotalBytes:2048});
  const supervisor=new DiagnosticLogStore(f.directory,{family:'supervisor',maxBytes:1024,maxTotalBytes:2048,retention:f.retention,minFreeBytes:0,now:()=>new Date('2026-10-01T12:00:00Z')});
  await supervisor.init();
  await f.store.append([f.record('error','Generated important failure')]);
  await Promise.all([f.store.append(Array.from({length:8},()=>f.record('trace','x'.repeat(500)))),supervisor.append([f.record('info','Generated process start')])]);
  await f.store.refresh();
  assert.ok(f.store.snapshot().totalBytes<=2048);
  assert.ok(f.store.files.some(f=>f.channel==='error'));
  assert.ok(f.store.files.some(f=>f.family==='supervisor'));
});

test('manual cleanup checks the exact preview and never removes new unreviewed writes or non-log files',async t=>{
  const f=await fixture(t);
  await f.store.append([f.record('trace','Generated A')]);
  const preview=await f.store.preview('trace');
  await f.store.append([f.record('trace','Generated B')]);
  await assert.rejects(f.store.clear(preview),{statusCode:409});
  assert.equal(f.store.files.length,1);
  await writeFile(join(f.directory,'private-original'),'Generated original');
  await symlink(join(f.directory,'private-original'),join(f.directory,'central.info.2026-10-01.001.ndjson'));
  await assert.rejects(f.store.refresh());
  await rm(join(f.directory,'central.info.2026-10-01.001.ndjson'));
  const next=await f.store.preview('trace');
  assert.equal((await f.store.clear(next)).deletedFiles,1);
  assert.equal(await readFile(join(f.directory,'private-original'),'utf8'),'Generated original');
  assert.equal(f.store.files.length,0);
});

test('a new trace is dropped instead of evicting an error to make room for it',async t=>{
  const f=await fixture(t,{maxBytes:2048,maxTotalBytes:2048});
  await f.store.append([f.record('error','Generated failure '+'e'.repeat(600))]);
  const failure=f.store.files.find(file=>file.channel==='error')!;
  await f.store.append([f.record('trace','Generated context '+'x'.repeat(1200))]);
  assert.ok(f.store.files.some(file=>file.name===failure.name));
  assert.ok(f.store.snapshot().droppedEvents>0);
  assert.ok(f.store.snapshot().totalBytes<=2048);
});

test('a supervisor write cannot erase the last cleanup reason saved by Central',async t=>{
  const f=await fixture(t);
  const supervisor=new DiagnosticLogStore(f.directory,{family:'supervisor',maxBytes:1024,maxTotalBytes:32768,retention:f.retention,minFreeBytes:0,now:()=>new Date('2026-10-01T12:01:00Z')});
  await supervisor.init();
  await f.store.append([f.record('trace','Generated trace')]);
  await f.store.clear(await f.store.preview('trace'));
  await supervisor.append([{channel:'info',at:'2026-10-01T12:01:00Z',line:'{"event":"generated.supervisor"}\n'}]);
  const restarted=new DiagnosticLogStore(f.directory,{retention:f.retention,minFreeBytes:0,now:()=>new Date('2026-10-01T12:02:00Z')});
  await restarted.init();
  assert.equal(restarted.snapshot().lastCleanup?.reason,'manual');
});

test('a failed append suffix never replays the already persisted diagnostic prefix',async t=>{
  const f=await fixture(t),prefix=f.record('info','Generated persisted prefix');
  await assert.rejects(f.store.append([prefix,{...f.record('info','Generated invalid suffix'),at:'invalid'}]),/Invalid diagnostic record/);
  await f.store.append([f.record('info','Generated recovered suffix')]);
  await f.store.refresh();
  const lines=(await Promise.all(f.store.files.map(file=>readFile(join(f.directory,file.name),'utf8')))).flatMap(text=>text.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as {body:string}));
  assert.deepEqual(lines.map(line=>line.body).sort(),['Generated persisted prefix','Generated recovered suffix']);
});

test('init never creates retention lock files and ignores retired 13-digit segment filenames and UUID selectors',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-clean-logs-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const retiredUuid='11111111-1111-4111-8111-111111111111';
  const retiredFile=`central.info.1700000000000.1700000001000.${retiredUuid}.ndjson`;
  await writeFile(join(directory,retiredFile),'{"event":"retired"}\n');
  const store=new DiagnosticLogStore(directory,{minFreeBytes:0});
  await store.init();
  await store.append([{channel:'info',at:new Date().toISOString(),line:'{"event":"server.started"}\n'}]);
  await assert.rejects(lstat(join(directory,'retention.lock')),{code:'ENOENT'});
  await assert.rejects(lstat(join(directory,'retention-mutex.sqlite')),{code:'ENOENT'});
  await mkdir(join(directory,'sub'));
  assert.equal(store.files.length,1);
  assert.equal(store.files.some(file=>file.name===retiredFile),false);
  await assert.rejects(store.read(retiredFile,async()=>'x',()=>''),{statusCode:400});
  await assert.rejects(store.read(retiredUuid,async()=>'x',()=>''),{statusCode:400});
});

test('a partial write invalidates the cached active segment and rotates instead of corrupting the next NDJSON record',async t=>{
  const f=await fixture(t);
  const [firstFile]=await f.store.append([f.record('info','ok-1')]);
  assert.ok(firstFile);
  const {open}=await import('node:fs/promises');
  const probe=await open(join(f.directory,firstFile),'r');
  const proto=Object.getPrototypeOf(probe) as {writeFile:(data:string)=>Promise<void>};
  await probe.close();
  const realWrite=proto.writeFile;
  let tripped=false;
  t.mock.method(proto,'writeFile',async function(this:unknown,data:string){
    if(!tripped){
      tripped=true;
      await realWrite.call(this,'{"partial":true');
      throw Object.assign(new Error('No space left on device'),{code:'ENOSPC'});
    }
    return realWrite.call(this,data);
  });
  await assert.rejects(f.store.append([f.record('info','interrupted')]),{code:'ENOSPC'});
  const [nextFile]=await f.store.append([f.record('info','ok-2')]);
  assert.ok(nextFile&&nextFile!==firstFile,'must rotate to a new segment when previous segment ended without newline');
  assert.equal((JSON.parse((await readFile(join(f.directory,nextFile),'utf8')).trim()) as {body:string}).body,'ok-2');
});
