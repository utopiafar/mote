import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

/** Search projections of canonical Memory records. Original evidence, Memory
 * records/dependencies and provider revocations keep their existing owners. */
export const memorySearchSchemaInstallation={
 owner:'memory-search',requires:[],
 prerequisites:[
  {owner:'capture',objects:[{type:'table',name:'captures'}]},
  {owner:'memory',objects:[{type:'table',name:'memories'},{type:'table',name:'memory_dependencies'},{type:'table',name:'memory_provider_evidence_revocations'}]},
 ],
 install(db:DatabaseSync){memoryIndex(db);memoryCatalog(db);},
} as const satisfies SchemaInstallation;

function memoryIndex(db:DatabaseSync){
    const existingUpdate=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='memories_fts_unified_update'").get() as {sql?:string}|undefined;
    if(existingUpdate?.sql&&(!existingUpdate.sql.includes('OF json')||!existingUpdate.sql.includes('items_fts_keys'))){
      db.exec('DROP TRIGGER IF EXISTS memories_fts_unified_insert; DROP TRIGGER IF EXISTS memories_fts_unified_delete; DROP TRIGGER IF EXISTS memories_fts_unified_update;');
    }
    db.exec(`CREATE INDEX IF NOT EXISTS memories_context_priority ON memories(json_extract(json,'$.contextPriority')) WHERE json_extract(json,'$.contextPriority') IS NOT NULL;
      DROP TRIGGER IF EXISTS memories_fts_insert;
      DROP TRIGGER IF EXISTS memories_fts_delete;
      DROP TRIGGER IF EXISTS memories_fts_update;
      DROP TABLE IF EXISTS memories_fts;
      CREATE TRIGGER IF NOT EXISTS memories_fts_unified_insert AFTER INSERT ON memories BEGIN
        INSERT INTO items_fts(item_id,kind,title,body) VALUES(new.id,'memory',COALESCE(json_extract(new.json,'$.title'),''),COALESCE(json_extract(new.json,'$.statement'),'')||' '||COALESCE(json_extract(new.json,'$.uncertainty'),''));
        INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('memory',new.id,last_insert_rowid());
      END;
      CREATE TRIGGER IF NOT EXISTS memories_fts_unified_delete AFTER DELETE ON memories BEGIN
        DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='memory' AND item_id=old.id);
        DELETE FROM items_fts_keys WHERE kind='memory' AND item_id=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS memory_original_release_card_removed AFTER DELETE ON memories BEGIN
        UPDATE memory_provider_evidence_revocations SET json=json_remove(json,'$.releasedOriginal.memoryFingerprints.'||old.id)
        WHERE json_extract(json,'$.releasedOriginal.memoryFingerprints.'||old.id) IS NOT NULL;
      END;
      CREATE TRIGGER IF NOT EXISTS memories_fts_unified_update AFTER UPDATE OF json ON memories WHEN new.json!=old.json BEGIN
        DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='memory' AND item_id=old.id);
        DELETE FROM items_fts_keys WHERE kind='memory' AND item_id=old.id;
        INSERT INTO items_fts(item_id,kind,title,body) VALUES(new.id,'memory',COALESCE(json_extract(new.json,'$.title'),''),COALESCE(json_extract(new.json,'$.statement'),'')||' '||COALESCE(json_extract(new.json,'$.uncertainty'),''));
        INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('memory',new.id,last_insert_rowid());
      END;
`);
}

function memoryCatalog(db:DatabaseSync){
    db.exec(`DROP TRIGGER IF EXISTS memory_catalog_insert;
      DROP TRIGGER IF EXISTS memory_catalog_update;
      DROP TABLE IF EXISTS memory_catalog;
      DROP TABLE IF EXISTS memory_scopes;
      CREATE INDEX IF NOT EXISTS memories_status_page ON memories(json_extract(json,'$.status'),created_at DESC,id DESC);
      CREATE TRIGGER IF NOT EXISTS memory_evidence_edited AFTER UPDATE OF json ON captures WHEN new.json!=old.json BEGIN
        UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed') WHERE id IN (SELECT memory_id FROM memory_dependencies WHERE evidence_id=new.id);
      END;
      DROP TRIGGER IF EXISTS memory_evidence_removed;
      CREATE TRIGGER memory_evidence_removed BEFORE DELETE ON captures BEGIN DELETE FROM memories WHERE id IN (SELECT memory_id FROM memory_dependencies WHERE evidence_id=old.id)
        AND NOT EXISTS(SELECT 1 FROM memory_provider_evidence_revocations r,json_each(r.json,'$.releasedOriginal.memoryFingerprints') kept WHERE r.id=old.id AND kept.key=memories.id AND kept.value=json_extract(memories.json,'$.fingerprint')); END;`);
}
