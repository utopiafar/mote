import {installSchemaPlan} from './schema-installation.js';
import type {DatabaseSync} from 'node:sqlite';
import {delegationJournalSchemaInstallation} from './delegation-schema.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {StoreError} from './evidence-store.js';
import {LEGACY_ENCRYPTION_ERROR} from './private-storage.js';

export type StoredDelegationEvent={id:number;type:string;message?:string;unitId?:string;at:string};

/** Run inside the original's deletion transaction. A prepared query pins
 * Memory cards independently of the originals that supported those cards. */
export function retireDelegatedMemoryInputs(db:DatabaseSync,memoryIds:readonly string[],retainedIds:readonly string[]){
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegation_dependencies'").get())return;
  const works=db.prepare(`
    SELECT DISTINCT d.work_id FROM delegation_dependencies d
    JOIN json_each(?) removed ON removed.value=d.evidence_id
    JOIN delegation_works w ON w.id=d.work_id
    WHERE json_extract(w.json,'$.status') IN ('running','waiting','blocked','failed')
      OR d.evidence_id NOT IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(memoryIds),JSON.stringify(retainedIds));
  if(!works.length)return;
  const ids=JSON.stringify(works.map(row=>String(row.work_id)));
  db.prepare("UPDATE delegation_works SET json=json_set(json_remove(json,'$.private','$.wait'),'$.status','stale','$.goal','','$.error','evidence_deleted'),payload_json=NULL,result_json=NULL,events_json='[]' WHERE id IN (SELECT value FROM json_each(?))").run(ids);
  db.prepare("UPDATE delegation_units SET json=json_set(json_remove(json,'$.private'),'$.status','stale','$.title','','$.goal','','$.input',json('{}'),'$.error','evidence_deleted'),artifact_json=NULL,artifact_metadata=NULL WHERE work_id IN (SELECT value FROM json_each(?))").run(ids);
}

/** Private execution products: never indexed, exported as originals, or accepted
 * as citation authority. Stored inline on delegation_works / delegation_units. */
export class DelegationStore {
  constructor(readonly store:Store){
    installSchemaPlan(store.db,[delegationJournalSchemaInstallation]);
    store.installContextHistoryInvalidation();
  }
  encodePrivate(value:unknown){return JSON.stringify(value);}
  decodePrivate<T>(value:string):T {
    if(value.startsWith('aes:'))throw new Error(LEGACY_ENCRYPTION_ERROR);
    return JSON.parse(value.startsWith('json:')?value.slice(5):value) as T;
  }
  hasPayload(id:string):boolean {
    return Boolean(this.store.db.prepare('SELECT 1 FROM delegation_works WHERE id=? AND payload_json IS NOT NULL').get(id));
  }
  payload<T>(id:string):T {
    const row=this.store.db.prepare('SELECT payload_json FROM delegation_works WHERE id=? AND payload_json IS NOT NULL').get(id);
    if(!row)throw new StoreError('Delegation input is no longer available',409);
    return this.decodePrivate<T>(String(row.payload_json));
  }
  savePayload(id:string,value:unknown){
    const json=this.encodePrivate(value);
    if(Buffer.byteLength(json)>2_000_000)throw new StoreError('Delegation input is too large',413);
    const result=this.store.db.prepare('UPDATE delegation_works SET payload_json=? WHERE id=?').run(json,id);
    if(!result.changes)throw new StoreError('Delegated work not found',404);
  }
  result<T>(id:string):T|undefined {
    const row=this.store.db.prepare('SELECT result_json FROM delegation_works WHERE id=? AND result_json IS NOT NULL').get(id);
    return row?this.decodePrivate<T>(String(row.result_json)):undefined;
  }
  saveResult(id:string,value:unknown){
    const json=this.encodePrivate(value);
    if(Buffer.byteLength(json)>2_000_000)throw new StoreError('Delegation result is too large',413);
    const result=this.store.db.prepare('UPDATE delegation_works SET result_json=? WHERE id=?').run(json,id);
    if(!result.changes)throw new StoreError('Delegated work not found',404);
  }
  artifact<T>(id:string):T {
    const unitId=id.endsWith(':artifact')?id.slice(0,-':artifact'.length):id;
    const row=this.store.db.prepare('SELECT artifact_json,artifact_metadata FROM delegation_units WHERE id=? AND artifact_json IS NOT NULL').get(unitId);
    if(!row)throw new StoreError('Delegation artifact is no longer available',409);
    const metadata=row.artifact_metadata?this.decodePrivate<{id?:string}>(String(row.artifact_metadata)):undefined;
    if(metadata?.id&&metadata.id!==id)throw new StoreError('Delegation artifact is no longer available',409);
    return this.decodePrivate<T>(String(row.artifact_json));
  }
  saveArtifact(_id:string,workId:string,unitId:string,value:unknown,metadata:unknown){
    const json=this.encodePrivate(value),encodedMetadata=this.encodePrivate(metadata);
    if(Buffer.byteLength(json)>2_000_000)throw new StoreError('Delegation artifact is too large',413);
    const result=this.store.db.prepare('UPDATE delegation_units SET artifact_json=?,artifact_metadata=? WHERE id=? AND work_id=?').run(json,encodedMetadata,unitId,workId);
    if(!result.changes)throw new StoreError('Delegated branch not found',404);
  }
  clearArtifact(unitId:string){
    this.store.db.prepare('UPDATE delegation_units SET artifact_json=NULL,artifact_metadata=NULL WHERE id=?').run(unitId);
  }
  artifactMetadata(workId:string){
    return this.store.db.prepare('SELECT artifact_metadata FROM delegation_units WHERE work_id=? AND artifact_metadata IS NOT NULL ORDER BY rowid').all(workId)
      .map(row=>this.decodePrivate(String(row.artifact_metadata)) as {id:string;workId:string;unitId:string;summary?:string;coverage?:unknown});
  }
  events(workId:string):StoredDelegationEvent[]{
    const row=this.store.db.prepare('SELECT events_json FROM delegation_works WHERE id=?').get(workId);
    if(!row?.events_json)return [];
    return this.decodePrivate<StoredDelegationEvent[]>(String(row.events_json));
  }
  appendEvent(workId:string,entry:Omit<StoredDelegationEvent,'id'>){
    const current=this.events(workId);
    const nextId=(current.at(-1)?.id??0)+1;
    const next=[...current,{id:nextId,...entry}].slice(-120);
    this.store.db.prepare('UPDATE delegation_works SET events_json=? WHERE id=?').run(JSON.stringify(next),workId);
  }
}
