import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {DeviceRecord} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {privateDirectory,privateFile} from '../src/private-storage.js';
import {resolveDefaultTimeZone} from '../src/timezone-resolution.js';
import {parseCallRecordingFilename} from '../src/call-recording-metadata.js';
import {AUDIO_FAST_LANE_MAX_BYTES,orderFileJobsDualLane,selectDualLaneFileJobs} from '../src/file-processing.js';

const syntheticDevice=(id:string,timeZone:string,lastSeenAt:string):DeviceRecord=>({
  deviceId:id,name:'Synthetic Phone',platform:'android',lastSeenAt,
  metadata:{version:1,device:{timeZone}},
} as unknown as DeviceRecord);

test('resolveDefaultTimeZone prefers actions/device non-UTC timezone over default UTC notifications',()=>{
  const devices=[syntheticDevice('dev-1','Asia/Shanghai','2026-04-01T10:00:00Z')];
  assert.equal(resolveDefaultTimeZone({devices,actionsTimeZone:'UTC',notificationsTimeZone:'UTC'}),'Asia/Shanghai');
  assert.equal(resolveDefaultTimeZone({devices,actionsTimeZone:'America/Los_Angeles',notificationsTimeZone:'UTC'}),'America/Los_Angeles');
  assert.equal(resolveDefaultTimeZone({explicitTimeZone:'Europe/Berlin',devices,actionsTimeZone:'Asia/Shanghai',notificationsTimeZone:'UTC'}),'Europe/Berlin');
  assert.equal(resolveDefaultTimeZone({devices:[],actionsTimeZone:'UTC',notificationsTimeZone:'Asia/Tokyo'}),'Asia/Tokyo');
});

test('parseCallRecordingFilename extracts synthetic contact, phone, timestamp and service numbers',()=>{
  const named=parseCallRecordingFilename('AliceTest(13800138000)_20260405143022.mp3');
  assert.equal(named.isCallRecording,true);
  assert.equal(named.contactName,'AliceTest');
  assert.equal(named.phoneNumber,'13800138000');
  assert.equal(named.localTimestamp,'2026-04-05T14:30:22');
  assert.equal(named.isServiceNumber,false);
  assert.ok(named.filenameTerms.includes('AliceTest'));

  const service=parseCallRecordingFilename('10086_20260405091500.mp3');
  assert.equal(service.isCallRecording,true);
  assert.equal(service.contactName,undefined);
  assert.equal(service.phoneNumber,'10086');
  assert.equal(service.isServiceNumber,true);

  const nonCall=parseCallRecordingFilename('design-notes.pdf');
  assert.equal(nonCall.isCallRecording,false);
  assert.deepEqual(nonCall.filenameTerms,[]);
});

test('orderFileJobsDualLane prioritizes short recordings ahead of >5MB long audio without starving long lane',()=>{
  const jobs=[
    {captureId:'long-1',state:'waiting',mimeType:'audio/mpeg',sizeBytes:AUDIO_FAST_LANE_MAX_BYTES+5_000_000},
    {captureId:'long-2',state:'waiting',mimeType:'audio/mp4',sizeBytes:AUDIO_FAST_LANE_MAX_BYTES+8_000_000},
    {captureId:'short-1',state:'waiting',mimeType:'audio/mpeg',sizeBytes:300_000},
    {captureId:'short-2',state:'waiting',mimeType:'audio/mpeg',sizeBytes:400_000},
    {captureId:'short-3',state:'waiting',mimeType:'audio/mpeg',sizeBytes:500_000},
    {captureId:'short-4',state:'waiting',mimeType:'audio/mpeg',sizeBytes:600_000},
    {captureId:'short-5',state:'waiting',mimeType:'audio/mpeg',sizeBytes:700_000},
    {captureId:'doc-1',state:'waiting',mimeType:'application/pdf',sizeBytes:20_000_000},
  ];
  const ordered=orderFileJobsDualLane(jobs,{longLaneQuota:4}).map(j=>j.captureId);
  // First 4 fast-lane jobs go before long-1, then remaining fast jobs, then long-2
  assert.deepEqual(ordered,['short-1','short-2','short-3','short-4','long-1','short-5','doc-1','long-2']);
});

test('selectDualLaneFileJobs prevents >100 older long audio jobs from starving fresh short calls and handles null mimeType',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mote-dual-lane-'));
  const store=new EvidenceStore(dir);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  store.db.exec('PRAGMA foreign_keys = OFF');

  const insertVersion=store.db.prepare('INSERT INTO file_versions(capture_id,source_id,external_id,revision,manifest,object_hash) VALUES(?,?,?,?,?,NULL)');
  const insertJob=store.db.prepare("INSERT INTO file_jobs(capture_id,state,stage,attempts,available_at,auto_eligible) VALUES(?,'waiting','transcribe',0,0,1)");

  // Insert 105 older long audio jobs (>5 MB) first
  for(let i=0;i<105;i++){
    const id=`long-${i}`;
    insertVersion.run(id,'src-1',`ext-long-${i}`,'r1',JSON.stringify({sizeBytes:AUDIO_FAST_LANE_MAX_BYTES+4_000_000,item:{mimeType:'audio/mpeg'}}));
    insertJob.run(id);
  }
  // Insert a fresh short audio call at row 106 AND a >5 MB file with null mimeType at row 107
  insertVersion.run('short-fresh','src-1','ext-short-fresh','r1',JSON.stringify({sizeBytes:250_000,item:{mimeType:'audio/mpeg'}}));
  insertJob.run('short-fresh');
  insertVersion.run('doc-null-mime','src-1','ext-doc-null','r1',JSON.stringify({sizeBytes:AUDIO_FAST_LANE_MAX_BYTES+1_000_000,item:{}}));
  insertJob.run('doc-null-mime');

  const selected=selectDualLaneFileJobs(store.db,Date.now());
  const ordered=orderFileJobsDualLane(selected).map(j=>j.captureId);
  assert.equal(ordered[0],'short-fresh');
  assert.equal(ordered[1],'doc-null-mime');
  assert.equal(ordered[2],'long-0');
  assert.equal(selected.filter(j=>j.captureId.startsWith('long-')).length,20);
});

test('privateDirectory and privateFile follow owner symlinks (e.g. external SSD mount)',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mote-symlink-storage-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const targetDir=join(dir,'external-target'),linkDir=join(dir,'linked-vault');
  await mkdir(targetDir,{recursive:true});
  await symlink(targetDir,linkDir);
  privateDirectory(linkDir);
  const targetFile=join(targetDir,'sample.bin'),linkFile=join(dir,'linked-file.bin');
  await writeFile(targetFile,'synthetic-bytes');
  await symlink(targetFile,linkFile);
  privateFile(linkFile);
});
