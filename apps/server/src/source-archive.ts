import {installSchemaPlan} from './schema-installation.js';
import {sourceArchiveSchemaInstallation} from './source-state-schema.js';
import {z} from 'zod';
import {existsSync,lstatSync,rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {contentFileExists,privateDirectory,readContentFile,writeContentFile,writeContentFileAsync} from './private-storage.js';
import type {SourceItem} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';

export const archiveHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sourceReceiptId=(sourceId:string,item:Pick<SourceItem,'externalId'|'revision'>)=>{
  const h=archiveHash([sourceId,item.externalId,item.revision]);return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
};
type VersionRow={version_key:string;content_hash:string;batch_hash:string;batch_index:number;observed_at:string;group_hash:string};
export type ArchiveHead={versionKey:string;observedAt:string};
const hashSchema=z.string().regex(/^[a-f0-9]{64}$/);
const LEGACY_SOURCE_ARCHIVE_TABLES=['source_archive_recovery_groups','source_archive_batches'] as const;

/** Idempotently drop retired SourceArchive helper tables on vault upgrade. */
export function retireLegacySourceArchiveTables(store:Store){
  const db=store.db,names=JSON.stringify(LEGACY_SOURCE_ARCHIVE_TABLES);
  const inspect=()=>({
    tables:new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (SELECT value FROM json_each(?))").all(names).map(row=>String(row.name))),
    hasMeters:Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get())
      &&Boolean(db.prepare('SELECT 1 FROM storage_ledger_meters WHERE name IN (SELECT value FROM json_each(?)) LIMIT 1').get(names)),
  });
  const initial=inspect();
  if(!initial.tables.size&&!initial.hasMeters)return;
  const own=!db.isTransaction,needSecureDelete=initial.tables.size>0&&own;
  const previousSecureDelete=needSecureDelete?Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0):1;
  try{
    if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=ON');
    if(own)db.exec('BEGIN IMMEDIATE');
    const live=inspect();
    for(const table of LEGACY_SOURCE_ARCHIVE_TABLES){
      if(!live.tables.has(table))continue;
      db.exec(`DELETE FROM ${table}`);
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    if(live.hasMeters)db.prepare('DELETE FROM storage_ledger_meters WHERE name IN (SELECT value FROM json_each(?))').run(names);
    if(own)db.exec('COMMIT');
  }catch(error){
    if(own&&db.isTransaction)db.exec('ROLLBACK');
    throw error;
  }finally{
    if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
  }
}

/** Immutable raw batches stay in private files. Their lookup index is transactional
 * SQLite metadata: an interrupted receive leaves only an unreferenced batch file.
 * Metadata is indexed only by the current SQLite schema. */
export class SourceArchive {
  constructor(private store:Store) {
    installSchemaPlan(store.db,[sourceArchiveSchemaInstallation]);
    retireLegacySourceArchiveTables(store);
    privateDirectory(join(store.directory,'source-archive'));
  }
  private directory(sourceId:string){const path=join(this.store.directory,'source-archive',archiveHash(sourceId));privateDirectory(path);return path;}
  private key(item:Pick<SourceItem,'externalId'|'revision'>){return archiveHash([item.externalId,item.revision]);}
  private emptyCheckpoint(sourceId:string,group:string){return archiveHash([sourceId,group,[]]);}
  private groupHash(group:string){return archiveHash(group);}
  private batchBytes(directory:string,batch:string){
    const path=join(directory,batch+'.plain');
    if(existsSync(path)){const info=lstatSync(path);if(info.isFile())return info.size;}
    return 0;
  }
  private ensureIndexed(sourceId:string,create=false){
    if(!create||this.store.db.prepare("SELECT 1 FROM items WHERE id=? AND kind='source_archive_source'").get(`sa_src:${sourceId}`))return;
    const db=this.store.db,own=!db.isTransaction,now=new Date().toISOString();if(own)db.exec('BEGIN IMMEDIATE');
    try{db.prepare("INSERT OR IGNORE INTO items(id,kind,source_id,occurred_at,metadata_json,created_at,updated_at) VALUES(?,'source_archive_source',?,?,'{\"bytes\":0}',?,?)").run(`sa_src:${sourceId}`,sourceId,now,now,now);
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private ensureGroup(sourceId:string,group:string){
    if(!group||group.length>4096)throw new StoreError('Invalid archive group',400);
    const hash=this.groupHash(group),db=this.store.db,id=`sa_grp:${sourceId}:${hash}`,now=new Date().toISOString();
    db.prepare(`INSERT OR IGNORE INTO items(id,kind,source_id,external_id,revision,title,occurred_at,metadata_json,created_at,updated_at)
      VALUES(?,'source_archive_group',?,?,?,?,?,'{"appendEpoch":0,"headCount":0}',?,?)`).run(id,sourceId,hash,this.emptyCheckpoint(sourceId,group),group,now,now,now);
    const saved=db.prepare('SELECT title AS group_key FROM items WHERE id=?').get(id) as {group_key:string};
    if(saved.group_key!==group)throw new StoreError('Archive group identity collision',409);
    return hash;
  }
  private indexedCheckpoint(sourceId:string,group:string){
    const row=this.store.db.prepare("SELECT revision AS checkpoint FROM items WHERE id=? AND kind='source_archive_group'").get(`sa_grp:${sourceId}:${this.groupHash(group)}`) as {checkpoint:string}|undefined;
    return row?.checkpoint??this.emptyCheckpoint(sourceId,group);
  }
  private item(sourceId:string,row:VersionRow,cache?:Map<string,SourceItem[]>):SourceItem {
    let items=cache?.get(row.batch_hash);
    if(!items)items=JSON.parse(readContentFile(join(this.directory(sourceId),row.batch_hash)).toString()) as SourceItem[];
    if(cache){cache.delete(row.batch_hash);cache.set(row.batch_hash,items);
      if(cache.size>8)cache.delete(cache.keys().next().value!);}
    const item=items[row.batch_index];
    if(!item||this.key(item)!==row.version_key)throw new StoreError('Archive version payload does not match index',500);
    const {observedAt:_,...body}=item;
    if(archiveHash(body)!==row.content_hash)throw new StoreError('Archive version checksum mismatch',500);
    return item;
  }
  hasSource(sourceId:string):boolean {return Boolean(this.store.db.prepare("SELECT 1 FROM items WHERE id=? AND kind='source_archive_source'").get(`sa_src:${sourceId}`));}
  /** A version key addresses the first accepted immutable revision, not a moving head. */
  versionInfo(sourceId:string,versionKey:string):{group:string;observedAt:string}|undefined {
    if(!hashSchema.safeParse(versionKey).success)return;
    this.ensureIndexed(sourceId);
    const row=this.store.db.prepare(`SELECT g.title AS group_key,v.created_at AS observed_at FROM item_artifacts v
      JOIN items g ON g.id='sa_grp:'||v.item_id||':'||v.content_text AND g.kind='source_archive_group'
      WHERE v.id=? AND v.kind='source_archive_version'`).get(`sa_ver:${sourceId}:${versionKey}`) as {group_key:string;observed_at:string}|undefined;
    return row?{group:row.group_key,observedAt:row.observed_at}:undefined;
  }
  private parseVersionRow(row:{revision:string;metadata_json:string}|undefined):VersionRow|undefined {
    if(!row)return undefined;
    const meta=JSON.parse(row.metadata_json) as {contentHash:string;batchHash:string;batchIndex:number;observedAt:string;groupHash:string};
    return {version_key:row.revision,content_hash:meta.contentHash,batch_hash:meta.batchHash,batch_index:meta.batchIndex,observed_at:meta.observedAt,group_hash:meta.groupHash};
  }
  readVersion(sourceId:string,versionKey:string,cache?:Map<string,SourceItem[]>):SourceItem|undefined {
    if(!hashSchema.safeParse(versionKey).success)return;
    this.ensureIndexed(sourceId);
    const raw=this.store.db.prepare("SELECT revision,metadata_json FROM item_artifacts WHERE id=? AND kind='source_archive_version'").get(`sa_ver:${sourceId}:${versionKey}`) as {revision:string;metadata_json:string}|undefined;
    const row=this.parseVersionRow(raw);
    return row?this.item(sourceId,row,cache):undefined;
  }
  /** Ordered current references are metadata only; this API returns one bounded page. */
  currentHeadsPage(sourceId:string,group:string,offset:number,limit:number,afterId?:number):{heads:ArchiveHead[];total:number;checkpoint:string;appendEpoch:number;lastId:number|null} {
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100||
      afterId!==undefined&&(!Number.isSafeInteger(afterId)||afterId<0))throw new StoreError('Invalid archive head page');
    this.ensureIndexed(sourceId);const db=this.store.db,groupHash=this.groupHash(group),own=!db.isTransaction;
    if(own)db.exec('BEGIN');
    try{
      const state=db.prepare("SELECT revision AS checkpoint,CAST(json_extract(metadata_json,'$.appendEpoch') AS INTEGER) AS append_epoch,CAST(json_extract(metadata_json,'$.headCount') AS INTEGER) AS head_count FROM items WHERE id=? AND kind='source_archive_group'").get(`sa_grp:${sourceId}:${groupHash}`) as
        {checkpoint:string;append_epoch:number;head_count:number}|undefined;
      const rows=afterId!==undefined||offset===0?
        db.prepare("SELECT rowid AS id,revision AS version_key,occurred_at AS observed_at FROM items WHERE kind='source_archive_head' AND source_id=? AND body_text=? AND rowid>? ORDER BY rowid LIMIT ?")
          .all(sourceId,groupHash,afterId??0,limit) as {id:number;version_key:string;observed_at:string}[]:
        db.prepare("SELECT rowid AS id,revision AS version_key,occurred_at AS observed_at FROM items WHERE kind='source_archive_head' AND source_id=? AND body_text=? ORDER BY rowid LIMIT ? OFFSET ?")
          .all(sourceId,groupHash,limit,offset) as {id:number;version_key:string;observed_at:string}[];
      if(own)db.exec('COMMIT');return {heads:rows.map(row=>({versionKey:row.version_key,observedAt:row.observed_at})),
        total:state?.head_count??0,checkpoint:state?.checkpoint??this.emptyCheckpoint(sourceId,group),appendEpoch:state?.append_epoch??0,
        lastId:rows.at(-1)?.id??null};
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  groupCheckpoint(sourceId:string,group:string):string {this.ensureIndexed(sourceId);return this.indexedCheckpoint(sourceId,group);}
  currentSnapshot(sourceId:string,group:string):{items:SourceItem[];checkpoint:string} {
    this.ensureIndexed(sourceId);const db=this.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN');
    let rows:VersionRow[],checkpoint:string;
    try{
      const raw=db.prepare(`SELECT v.revision,v.metadata_json FROM items h
        JOIN item_artifacts v ON v.id='sa_ver:'||h.source_id||':'||h.revision AND v.kind='source_archive_version'
        WHERE h.kind='source_archive_head' AND h.source_id=? AND h.body_text=? ORDER BY h.rowid`).all(sourceId,this.groupHash(group)) as {revision:string;metadata_json:string}[];
      rows=raw.map(r=>this.parseVersionRow(r)!);
      checkpoint=this.indexedCheckpoint(sourceId,group);if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    const cache=new Map<string,SourceItem[]>();
    return {items:rows.map(row=>this.item(sourceId,row,cache)),checkpoint};
  }
  /** Asynchronously write and fsync an immutable content-addressed batch file
   * outside SQLite's write transaction so disk fsync never holds BEGIN IMMEDIATE
   * or blocks the main event loop. Safe on crash/rollback because unreferenced
   * batch files have no index rows. */
  async stageBatch(sourceId:string,items:SourceItem[]):Promise<void> {
    if(!items.length)return;
    const db=this.store.db;
    const versionLookup=db.prepare("SELECT json_extract(metadata_json,'$.contentHash') AS content_hash FROM item_artifacts WHERE id=? AND kind='source_archive_version'");
    let hasNew=false;
    for(const item of items){
      const versionKey=this.key(item),{observedAt:_,...body}=item,contentHash=archiveHash(body);
      const existing=versionLookup.get(`sa_ver:${sourceId}:${versionKey}`) as {content_hash:string}|undefined;
      if(existing&&existing.content_hash!==contentHash)throw new StoreError('Revision already has different content',409);
      if(!existing)hasNew=true;
    }
    if(!hasNew)return;
    const directory=this.directory(sourceId),batch=archiveHash(items),batchPath=join(directory,batch);
    if(contentFileExists(batchPath))return;
    await writeContentFileAsync(batchPath,Buffer.from(JSON.stringify(items)));
  }
  receive(sourceId:string,items:SourceItem[],groups:string[]){
    const db=this.store.db;if(!db.isTransaction)throw Error('Archive receive requires host transaction');
    if(items.length!==groups.length)throw new StoreError('Archive groups do not match items',400);
    this.ensureIndexed(sourceId,true);
    const touched=new Set<string>();
    const knownGroups=new Map<string,string>(),groupNames=new Map<string,string>();
    const versionLookup=db.prepare("SELECT json_extract(metadata_json,'$.contentHash') AS content_hash FROM item_artifacts WHERE id=? AND kind='source_archive_version'");
    const versions=items.map((item,index)=>{
      const group=groups[index],groupHash=knownGroups.get(group)??this.ensureGroup(sourceId,group),versionKey=this.key(item),{observedAt:_,...body}=item,contentHash=archiveHash(body);
      knownGroups.set(group,groupHash);groupNames.set(groupHash,group);
      const existing=versionLookup.get(`sa_ver:${sourceId}:${versionKey}`) as {content_hash:string}|undefined;
      if(existing&&existing.content_hash!==contentHash)throw new StoreError('Revision already has different content',409);
      touched.add(group);
      return {item,index,group,groupHash,versionKey,contentHash,duplicate:Boolean(existing)};
    });
    const bytes=Buffer.from(JSON.stringify(items)),hasNew=versions.some(version=>!version.duplicate);
    const directory=this.directory(sourceId),batch=archiveHash(items);
    if(hasNew){
      const batchPath=join(directory,batch);
      if(!contentFileExists(batchPath))writeContentFile(batchPath,bytes);
      const size=this.batchBytes(directory,batch);
      db.prepare("UPDATE items SET metadata_json=json_set(metadata_json,'$.bytes',coalesce(CAST(json_extract(metadata_json,'$.bytes') AS INTEGER),0)+?) WHERE id=?").run(size,`sa_src:${sourceId}`);
    }
    const changes=new Map<string,string[][]>(),rewritten=new Set<string>(),deletedGroups=new Set<string>(),countDeltas=new Map<string,number>();
    const changed=(group:string,event:string[])=>{const list=changes.get(group)??[];list.push(event);changes.set(group,list);};
    const changeCount=(group:string,delta:number)=>countDeltas.set(group,(countDeltas.get(group)??0)+delta);
    const insertVersion=db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_archive_version',?,?,?,1,?,?)");
    const head=db.prepare("SELECT revision AS version_key,body_text AS group_hash,occurred_at AS observed_at FROM items WHERE id=? AND kind='source_archive_head'");
    const groupName=db.prepare("SELECT title AS group_key FROM items WHERE id=? AND kind='source_archive_group'");
    const nameOf=(hash:string)=>{let name=groupNames.get(hash);if(!name){name=(groupName.get(`sa_grp:${sourceId}:${hash}`) as {group_key:string}|undefined)?.group_key;if(!name)throw new StoreError('Archive head has no group',500);groupNames.set(hash,name);}return name;};
    const now=new Date().toISOString();
    const writeHead=db.prepare(`INSERT INTO items(id,kind,source_id,external_id,revision,body_text,asset_hash,occurred_at,created_at,updated_at) VALUES(?,'source_archive_head',?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,body_text=excluded.body_text,
        occurred_at=excluded.occurred_at,asset_hash=excluded.asset_hash,updated_at=excluded.updated_at`);
    for(const version of versions){
      const {item,index,group,groupHash,versionKey,contentHash,duplicate}=version;
      const externalKey=archiveHash(item.externalId);
      const prior=head.get(`sa_hd:${sourceId}:${externalKey}`) as {version_key:string;group_hash:string;observed_at:string}|undefined;
      if(prior)touched.add(nameOf(prior.group_hash));
      if(duplicate)continue;
      insertVersion.run(`sa_ver:${sourceId}:${versionKey}`,sourceId,versionKey,groupHash,JSON.stringify({contentHash,batchHash:batch,batchIndex:index,observedAt:item.observedAt,groupHash}),item.observedAt,item.observedAt);
      if(prior&&Date.parse(item.observedAt)<Date.parse(prior.observed_at))continue;
      if(item.deleted){deletedGroups.add(group);if(prior)deletedGroups.add(nameOf(prior.group_hash));}
      if(prior){rewritten.add(nameOf(prior.group_hash));if(prior.group_hash!==groupHash){
        rewritten.add(group);changed(nameOf(prior.group_hash),['remove',externalKey,prior.version_key]);
        changeCount(nameOf(prior.group_hash),-1);changeCount(group,1);
      }}else{changeCount(group,1);if(item.deleted)rewritten.add(group);}
      changed(group,['upsert',externalKey,versionKey,contentHash]);
      writeHead.run(`sa_hd:${sourceId}:${externalKey}`,sourceId,externalKey,versionKey,groupHash,contentHash,item.observedAt,now,now);
    }
    const updateGroup=db.prepare(`UPDATE items SET revision=?,
      metadata_json=json_set(metadata_json,'$.appendEpoch',coalesce(CAST(json_extract(metadata_json,'$.appendEpoch') AS INTEGER),0)+?,'$.headCount',coalesce(CAST(json_extract(metadata_json,'$.headCount') AS INTEGER),0)+?),
      updated_at=? WHERE id=? AND kind='source_archive_group'`);
    for(const [group,events] of changes){
      const prior=this.indexedCheckpoint(sourceId,group);
      updateGroup.run(archiveHash([prior,events]),Number(rewritten.has(group)),countDeltas.get(group)??0,now,`sa_grp:${sourceId}:${this.groupHash(group)}`);
    }
    const groupCheckpoints=Object.fromEntries([...touched].map(group=>[group,this.indexedCheckpoint(sourceId,group)]));
    return {checkpoint:archiveHash([sourceId,batch,groupCheckpoints]),groups:[...touched],changedGroups:[...changes.keys()],deletedGroups:[...deletedGroups],groupCheckpoints,
      receipts:versions.map(({item,duplicate})=>({id:sourceReceiptId(sourceId,item),sourceId,externalId:item.externalId,revision:item.revision,duplicate}))};
  }
  /** The index and receipt are committed together. No file journal ACK is needed. */
  forget(sourceId:string){
    rmSync(this.directory(sourceId),{recursive:true});
    this.store.db.prepare("DELETE FROM items WHERE source_id=? AND kind IN ('source_archive_group','source_archive_head','source_archive_source')").run(sourceId);
    this.store.db.prepare("DELETE FROM item_artifacts WHERE item_id=? AND kind='source_archive_version'").run(sourceId);
  }
  current(sourceId:string,group:string):SourceItem[]{return this.currentSnapshot(sourceId,group).items;}
}
