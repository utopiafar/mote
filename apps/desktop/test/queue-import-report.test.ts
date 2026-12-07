import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DurableQueue,QueueImportFailure} from '../src/queue';
import {QUEUE_DB_FILENAME} from '../src/queue-db';
import {queueImportPresentation} from '../src/queue-import-presentation';
import {event} from './fixtures';
let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'mote-import-report-'));});
afterEach(async()=>{vi.restoreAllMocks();await rm(root,{recursive:true,force:true});});
const limits={maxQueueBytes:1024*1024,maxQueueEvents:10};
async function setup(){
 const source=new DurableQueue(join(root,'source'),limits);await source.initialize();await source.enqueue({...event(),source:'note',durationMs:0,ocrText:'Generated exact original',imageMime:undefined,privacy:{excluded:false,redacted:false,mode:'none'}},undefined);
 const path=join(root,'backup.json');await source.exportArchiveFile(path);const target=new DurableQueue(join(root,'target'),limits);await target.initialize();return {path,target};
}
it('reports validation failure without claiming a successful restore or modifying existing records',async()=>{
 const {target}=await setup(),path=join(root,'invalid.json');await writeFile(path,'{}');const error=await target.importArchiveFile(path).catch(error=>error);expect(error).toBeInstanceOf(QueueImportFailure);expect(error.report).toEqual({phase:'validation',imported:0,currentRecordUnconfirmed:false});expect(target.stats().depth).toBe(0);expect(queueImportPresentation({canceled:false,state:'incomplete',file:{name:'backup.json',path},...error.report,error:error.message})).toEqual({phase:'error',message:'备份未导入'});
});
it('ignores retired count settings and restores both originals durably without duplicating a retry',async()=>{
 const {path}=await setup(),directory=join(root,'quota-target'),target=new DurableQueue(directory,{...limits,maxQueueEvents:1});await target.initialize();const existing={...event(),id:'f50650f0-fb31-4215-90cd-c96dc62d5e93',source:'note' as const,imageMime:undefined,ocrText:'Existing original',durationMs:0,privacy:{excluded:false as const,redacted:false,mode:'none' as const}};await target.enqueue(existing,undefined);
 expect(await target.importArchiveFile(path)).toBe(1);expect(target.stats().depth).toBe(2);expect(target.recordForHistory(existing.id)?.event.ocrText).toBe('Existing original');expect(target.recordForHistory(event().id)?.event.ocrText).toBe('Generated exact original');
 const reopened=new DurableQueue(directory,{...limits,maxQueueEvents:1});await reopened.initialize();expect(reopened.stats().depth).toBe(2);expect(reopened.recordForHistory(existing.id)?.event.ocrText).toBe('Existing original');expect(reopened.recordForHistory(event().id)?.event.ocrText).toBe('Generated exact original');expect(await reopened.importArchiveFile(path)).toBe(0);expect(reopened.stats().records).toBe(2);
});
it('marks a post-commit storage error uncertain, then reopens and deduplicates the same backup',async()=>{
 const {target,path}=await setup();
 const dbHandle=(target as unknown as {db:{upsertRecord:(record:unknown)=>void}}).db;
 const realUpsert=dbHandle.upsertRecord.bind(dbHandle);
 vi.spyOn(dbHandle,'upsertRecord').mockImplementationOnce(record=>{realUpsert(record);throw Error('Generated storage sync failure after SQLite commit');});
 const error=await target.importArchiveFile(path).catch(error=>error);expect(error).toBeInstanceOf(QueueImportFailure);expect(error.report).toEqual({phase:'saving',imported:0,total:1,currentRecordUnconfirmed:true});
 const check=new DatabaseSync(join(root,'target',QUEUE_DB_FILENAME),{readOnly:true});try{expect((check.prepare('SELECT record_json FROM records WHERE id=?').get(event().id) as {record_json:string}).record_json).toContain('Generated exact original');}finally{check.close();}
 const reopened=new DurableQueue(join(root,'target'),limits);await reopened.initialize();expect(reopened.stats().depth).toBe(1);expect(await reopened.importArchiveFile(path)).toBe(0);expect(reopened.stats().depth).toBe(1);const presentation=queueImportPresentation({canceled:false,state:'incomplete',file:{name:'backup.json',path},...error.report,error:error.message});expect(presentation.phase).toBe('error');expect(presentation.message).toContain('待核实');
});
it('reports the confirmed lower bound when a later record write fails and preserves explicit retry',async()=>{
 const {target,path}=await setup();const archive=JSON.parse(await readFile(path,'utf8')),second={...archive.records[0],event:{...archive.records[0].event,id:'f50650f0-fb31-4215-90cd-c96dc62d5e93',ocrText:'Generated second original'}};archive.records.push(second);await writeFile(path,JSON.stringify(archive));
 const dbHandle=(target as unknown as {db:{upsertRecord:(record:unknown)=>void}}).db;
 const realUpsert=dbHandle.upsertRecord.bind(dbHandle);
 let writes=0;
 vi.spyOn(dbHandle,'upsertRecord').mockImplementation(record=>{realUpsert(record);if(++writes===2)throw Error('Generated storage sync failure on second SQLite commit');});
 const error=await target.importArchiveFile(path).catch(error=>error);expect(error.report).toEqual({phase:'saving',imported:1,total:2,currentRecordUnconfirmed:true});expect(target.stats().depth).toBe(1);const reopened=new DurableQueue(join(root,'target'),limits);await reopened.initialize();expect(reopened.stats().depth).toBe(2);expect(await reopened.importArchiveFile(path)).toBe(0);expect(queueImportPresentation({canceled:false,state:'incomplete',file:{name:'backup.json',path},...error.report,error:error.message}).message).toContain('已确认保存 1 条');
});
