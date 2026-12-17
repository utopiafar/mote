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

/** Archived files and capture attachments live in unified items + file_control_state + assets. */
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

export const evidenceMaterialLineageSchemaInstallation={owner:'evidence-material-lineage',requires:[],prerequisites:[{owner:'unified-storage',objects:[{type:'table',name:'item_outputs'},{type:'table',name:'evidence_links'},{type:'table',name:'material_state'}]}],
 install:evidenceMaterialLineageSchema,
} as const satisfies SchemaInstallation;
function evidenceMaterialLineageSchema(db:DatabaseSync){db.exec(`
    DROP TRIGGER IF EXISTS artifact_material_revision_change;
    DROP TRIGGER IF EXISTS artifact_material_removed;
    DROP TABLE IF EXISTS artifact_material_inputs;
  `);}

export const assetReferenceSchemaInstallations=[] as const;

/** The original view deliberately permits forward references to inactive owners. */
export const evidenceDependenciesWithoutMaterialsInstallation={owner:"evidence-dependencies",requires:[],install:evidenceDependenciesWithoutMaterialsSchema} as const satisfies SchemaInstallation;
function evidenceDependenciesWithoutMaterialsSchema(db:DatabaseSync){db.exec(`
 DROP VIEW IF EXISTS evidence_dependency_edges;
 CREATE VIEW evidence_dependency_edges AS
 SELECT 'capture' parent_kind,target_id parent_id,'context_artifact' child_kind,owner_id child_id FROM evidence_links WHERE owner_type='ctx_artifact' AND target_type IN ('item','capture') AND role='input'
 UNION ALL SELECT 'context_artifact',target_id,'context_artifact',owner_id FROM evidence_links WHERE owner_type='ctx_artifact' AND target_type='ctx_artifact' AND role='parent'
 UNION ALL SELECT 'capture',item_id,'file_artifact',id FROM item_outputs WHERE kind='file_artifact'
 UNION ALL SELECT 'file_artifact',p.value,'file_artifact',a.id FROM item_outputs a,json_each(a.metadata_json,'$.inputArtifacts') p WHERE a.kind='file_artifact'
 UNION ALL SELECT 'file_artifact',json_extract(metadata_json,'$.artifact_id'),'file_chunk',id FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL
\x20
 UNION ALL SELECT CASE WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory',d.owner_id FROM evidence_links d LEFT JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence'
 UNION ALL SELECT 'context_artifact',target_id,'memory',owner_id FROM evidence_links WHERE owner_type='memory' AND target_type='ctx_artifact' AND role='artifact_dep'
 UNION ALL SELECT 'memory',p.value,'memory',m.id FROM memories m,json_each(m.json,'$.relatedMemoryIds') p
 UNION ALL SELECT CASE WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory_batch',d.owner_id FROM evidence_links d LEFT JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='memory_batch' AND d.target_type IN ('item','capture') AND d.role='evidence';
 `);}

export const evidenceDependenciesWithMaterialsInstallation={owner:"evidence-dependencies",requires:[],install:evidenceDependenciesWithMaterialsSchema} as const satisfies SchemaInstallation;
function evidenceDependenciesWithMaterialsSchema(db:DatabaseSync){db.exec(`
 DROP VIEW IF EXISTS evidence_dependency_edges;
 CREATE VIEW evidence_dependency_edges AS
 SELECT 'capture' parent_kind,target_id parent_id,'context_artifact' child_kind,owner_id child_id FROM evidence_links WHERE owner_type='ctx_artifact' AND target_type IN ('item','capture') AND role='input'
 UNION ALL SELECT 'context_artifact',target_id,'context_artifact',owner_id FROM evidence_links WHERE owner_type='ctx_artifact' AND target_type='ctx_artifact' AND role='parent'
 UNION ALL SELECT 'capture',item_id,'file_artifact',id FROM item_outputs WHERE kind='file_artifact'
 UNION ALL SELECT 'file_artifact',p.value,'file_artifact',a.id FROM item_outputs a,json_each(a.metadata_json,'$.inputArtifacts') p WHERE a.kind='file_artifact'
 UNION ALL SELECT 'file_artifact',json_extract(metadata_json,'$.artifact_id'),'file_chunk',id FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL
 UNION ALL SELECT CASE WHEN EXISTS(SELECT 1 FROM material_state e WHERE e.id='me:'||d.target_id AND e.kind='material_evidence') THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'material_evidence',d.owner_id FROM evidence_links d LEFT JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='material_anchor' AND d.target_type='item' AND d.role='evidence'
 UNION ALL SELECT CASE WHEN EXISTS(SELECT 1 FROM material_state e WHERE e.id='me:'||d.target_id AND e.kind='material_evidence') THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory',d.owner_id FROM evidence_links d LEFT JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence'
 UNION ALL SELECT 'context_artifact',target_id,'memory',owner_id FROM evidence_links WHERE owner_type='memory' AND target_type='ctx_artifact' AND role='artifact_dep'
 UNION ALL SELECT 'memory',p.value,'memory',m.id FROM memories m,json_each(m.json,'$.relatedMemoryIds') p
 UNION ALL SELECT CASE WHEN EXISTS(SELECT 1 FROM material_state e WHERE e.id='me:'||d.target_id AND e.kind='material_evidence') THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,d.target_id,'memory_batch',d.owner_id FROM evidence_links d LEFT JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='memory_batch' AND d.target_type IN ('item','capture') AND d.role='evidence';
 `);}
