import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

/** Unified assets table is installed by unified-storage.ts; legacy shadow tables and triggers are retired. */
export const assetSchemaInstallation={owner:'assets',requires:['unified-storage'],
 install(db:DatabaseSync){
  db.exec(`
   DROP TRIGGER IF EXISTS asset_file_snapshot_inputs_insert;
   DROP TRIGGER IF EXISTS asset_file_snapshot_inputs_delete;
   DROP TRIGGER IF EXISTS asset_file_snapshot_inputs_update;
   DROP TRIGGER IF EXISTS asset_file_snapshot_text_insert;
   DROP TRIGGER IF EXISTS asset_file_snapshot_text_delete;
   DROP TRIGGER IF EXISTS asset_file_snapshot_text_update;
   DROP TRIGGER IF EXISTS asset_file_versions_insert;
   DROP TRIGGER IF EXISTS asset_file_versions_delete;
   DROP TRIGGER IF EXISTS asset_file_versions_update;
   DROP TRIGGER IF EXISTS asset_file_assets_insert;
   DROP TRIGGER IF EXISTS asset_file_assets_delete;
   DROP TRIGGER IF EXISTS asset_file_assets_update;
   DROP TRIGGER IF EXISTS asset_captures_insert;
   DROP TRIGGER IF EXISTS asset_captures_delete;
   DROP TRIGGER IF EXISTS asset_captures_update;
   DROP TRIGGER IF EXISTS asset_archived_files_insert;
   DROP TRIGGER IF EXISTS asset_archived_files_delete;
   DROP TRIGGER IF EXISTS asset_archived_files_update;
   DROP TABLE IF EXISTS asset_parts;
   DROP TABLE IF EXISTS asset_references;
   DROP TABLE IF EXISTS asset_pins;
  `);
 },
} as const satisfies SchemaInstallation;

/** Archived files and capture attachments live in unified items + item_artifacts + assets. */
export const archivedFilesSchemaInstallation={owner:'archived-files',requires:['unified-storage'],
 install(db:DatabaseSync){
  db.exec(`
   DROP TRIGGER IF EXISTS material_attachment_add;
   DROP TRIGGER IF EXISTS material_attachment_remove;
   DROP TRIGGER IF EXISTS image_attachment_intake;
   DROP TRIGGER IF EXISTS image_attachment_revoke;
   DROP TABLE IF EXISTS capture_files;
   DROP TABLE IF EXISTS archived_files;
   DROP TABLE IF EXISTS file_blobs;
  `);
 },
} as const satisfies SchemaInstallation;

export const evidenceMaterialLineageSchemaInstallation={owner:'evidence-material-lineage',requires:[],prerequisites:[{owner:'unified-storage',objects:[{type:'table',name:'item_artifacts'}]},{owner:'material',objects:[{type:'table',name:'material_heads'}]}],
 install:evidenceMaterialLineageSchema,
} as const satisfies SchemaInstallation;
function evidenceMaterialLineageSchema(db:DatabaseSync){db.exec(`
    DROP TRIGGER IF EXISTS artifact_material_revision_change;
    DROP TRIGGER IF EXISTS artifact_material_removed;
    DROP TABLE IF EXISTS artifact_material_inputs;
    CREATE TRIGGER artifact_material_revision_change AFTER UPDATE OF revision,retired ON material_heads
      WHEN new.revision!=old.revision OR new.retired!=old.retired BEGIN
      DELETE FROM item_artifacts WHERE id IN (
        SELECT artifact_id FROM ctx_artifact_edges
        WHERE edge_kind='material' AND target_id=new.id AND (new.retired!=0 OR target_revision!=new.revision)
      ) AND +kind='ctx_artifact';
    END;
    CREATE TRIGGER artifact_material_removed BEFORE DELETE ON material_heads BEGIN
      DELETE FROM item_artifacts WHERE id IN (
        SELECT artifact_id FROM ctx_artifact_edges
        WHERE edge_kind='material' AND target_id=old.id
      ) AND +kind='ctx_artifact';
    END;
  `);}

export const assetReferenceSchemaInstallations=[] as const;

/** The original view deliberately permits forward references to inactive owners. */
export const evidenceDependenciesWithoutMaterialsInstallation={owner:"evidence-dependencies",requires:[],install:evidenceDependenciesWithoutMaterialsSchema} as const satisfies SchemaInstallation;
function evidenceDependenciesWithoutMaterialsSchema(db:DatabaseSync){db.exec(`
 DROP VIEW IF EXISTS evidence_dependency_edges;
 CREATE VIEW evidence_dependency_edges AS
 SELECT 'capture' parent_kind,target_id parent_id,'context_artifact' child_kind,artifact_id child_id FROM ctx_artifact_edges WHERE edge_kind='input'
 UNION ALL SELECT 'context_artifact',target_id,'context_artifact',artifact_id FROM ctx_artifact_edges WHERE edge_kind='parent'
 UNION ALL SELECT 'capture',capture_id,'file_artifact',id FROM file_artifacts
 UNION ALL SELECT 'file_artifact',p.value,'file_artifact',a.id FROM file_artifacts a,json_each(a.json,'$.inputArtifacts') p
 UNION ALL SELECT 'file_artifact',artifact_id,'file_chunk',id FROM file_chunks
\x20
 UNION ALL SELECT CASE WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory',d.owner_id FROM evidence_links d LEFT JOIN file_chunks c ON c.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence'
 UNION ALL SELECT 'context_artifact',item_id,'memory',revision FROM item_artifacts WHERE kind='mem_artifact_dep'
 UNION ALL SELECT 'memory',p.value,'memory',m.id FROM memories m,json_each(m.json,'$.relatedMemoryIds') p
 UNION ALL SELECT CASE WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory_batch',d.owner_id FROM evidence_links d LEFT JOIN file_chunks c ON c.id=d.target_id WHERE d.owner_type='memory_batch' AND d.target_type IN ('item','capture') AND d.role='evidence';
 `);}

export const evidenceDependenciesWithMaterialsInstallation={owner:"evidence-dependencies",requires:[],install:evidenceDependenciesWithMaterialsSchema} as const satisfies SchemaInstallation;
function evidenceDependenciesWithMaterialsSchema(db:DatabaseSync){db.exec(`
 DROP VIEW IF EXISTS evidence_dependency_edges;
 CREATE VIEW evidence_dependency_edges AS
 SELECT 'capture' parent_kind,target_id parent_id,'context_artifact' child_kind,artifact_id child_id FROM ctx_artifact_edges WHERE edge_kind='input'
 UNION ALL SELECT 'context_artifact',target_id,'context_artifact',artifact_id FROM ctx_artifact_edges WHERE edge_kind='parent'
 UNION ALL SELECT 'capture',capture_id,'file_artifact',id FROM file_artifacts
 UNION ALL SELECT 'file_artifact',p.value,'file_artifact',a.id FROM file_artifacts a,json_each(a.json,'$.inputArtifacts') p
 UNION ALL SELECT 'file_artifact',artifact_id,'file_chunk',id FROM file_chunks
 UNION ALL SELECT CASE WHEN EXISTS(SELECT 1 FROM material_evidence e WHERE e.id=d.evidence_id) THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.evidence_id,'material_evidence',d.anchor_id FROM material_evidence_dependencies d LEFT JOIN file_chunks c ON c.id=d.evidence_id
 UNION ALL SELECT CASE WHEN EXISTS(SELECT 1 FROM material_evidence e WHERE e.id=d.target_id) THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory',d.owner_id FROM evidence_links d LEFT JOIN file_chunks c ON c.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence'
 UNION ALL SELECT 'context_artifact',item_id,'memory',revision FROM item_artifacts WHERE kind='mem_artifact_dep'
 UNION ALL SELECT 'memory',p.value,'memory',m.id FROM memories m,json_each(m.json,'$.relatedMemoryIds') p
 UNION ALL SELECT CASE WHEN EXISTS(SELECT 1 FROM material_evidence e WHERE e.id=d.target_id) THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory_batch',d.owner_id FROM evidence_links d LEFT JOIN file_chunks c ON c.id=d.target_id WHERE d.owner_type='memory_batch' AND d.target_type IN ('item','capture') AND d.role='evidence';
 `);}
