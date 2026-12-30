import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {calendarFixture,calendarSource,eventKey,eventName,instant,reminderPath,routinePath,scheduledRule} from './fixtures/proactive-calendar.js';

test('an owner can set a local alert on a readable calendar excluded from automatic model work',async t=>{
 const f=await calendarFixture(t),original=await f.sync('1');
 await f.sync('1','11:00:00',{externalId:'second',title:'第二节工坊课'});
 const path='/api/model-authorization';
 const {authorization}=await f.api('GET',path);
 const enabled=await f.api('POST',path+'/commands',{revision:authorization.revision,operationId:randomUUID(),action:'on'});
 const existing=await f.schedule(scheduledRule('second'));
 assert.equal(existing.nextDue,instant('10:45:00'));
 const policy=await f.api('POST',path+'/commands',{
  revision:enabled.revision,operationId:randomUUID(),action:'exclude',excludedSourceIds:[calendarSource],
 });
 assert.equal(policy.state,'on');
 assert.deepEqual(policy.excludedSourceIds,[calendarSource]);

 // Check the live source as well as the archive. Retained history alone is insufficient.
 const source='/api/sources/'+calendarSource;
 const {item}=await f.api('GET',source+'/item?'+new URLSearchParams({externalId:eventKey}));
 assert.equal(item.captureId,original.id);
 const reader=await f.api('GET','/api/capture-browser/'+original.id);
 assert.equal(reader.revisionState,'current');
 assert.equal(reader.canSetEventReminder,true);
 const preparation=await f.request('POST',routinePath,scheduledRule());
 assert.equal(preparation.statusCode,409,'automatic preparation remains excluded');
 const command={...scheduledRule(),delivery:'reminder',expectedCaptureId:original.id};
 const denied=await f.request('POST',reminderPath,{...command,requestId:randomUUID(),scope:{kind:'selection',evidenceIds:[]}});
 assert.equal(denied.statusCode,409,'the owner still needs the selected original in scope');

 const created=await f.request('POST',reminderPath,command);
 assert.deepEqual({creation:created.statusCode,existingDue:(await f.rule(existing.id)).nextDue},
  {creation:200,existingDue:existing.nextDue},'model exclusion must preserve both new and existing local alerts');
 const rule=created.json();
 assert.equal(rule.nextDue,instant('08:45:00'));
 f.at('08:45:00');await f.poll();
 assert.deepEqual((await f.notices()).map(n=>[n.title,n.eligibleAt]),[[eventName,rule.nextDue]]);
 assert.deepEqual(await f.notices({kind:'selection',evidenceIds:[]}),[]);
 await f.noPreparation();
 await f.api('PATCH',source,{enabled:false});
 assert.deepEqual(await f.notices(),[],'source access is rechecked even between scheduler polls');
 assert.equal((await f.rule(rule.id)).eventTitle,undefined);
});
