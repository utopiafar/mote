import type {DatabaseSync} from 'node:sqlite';

export const EVIDENCE_LINK_OWNER={
  memory:'memory',
  memoryBatch:'memory_batch',
  memoryJob:'memory_job',
  memoryDeletion:'memory_deletion',
  ownerQuestion:'owner_question',
  assistantCard:'assistant_card',
  assistantCommitmentEvent:'assistant_commitment_event',
  task:'task',
  item:'item',
  ctxArtifact:'ctx_artifact',
} as const;

export const EVIDENCE_LINK_TARGET={
  item:'item',
  source:'source',
  ctxArtifact:'ctx_artifact',
  material:'material',
} as const;

export const EVIDENCE_LINK_ROLE={
  evidence:'evidence',
  context:'context',
  attachment:'attachment',
  input:'input',
  parent:'parent',
  artifactDep:'artifact_dep',
} as const;

export const CARD_EVIDENCE_ROLE_PREFIX='evidence:';
export const CARD_CONTEXT_ROLE_PREFIX='context:';
export const CTX_MATERIAL_ROLE_PREFIX='material:';
export const cardEvidenceRole=(version:string)=>`${CARD_EVIDENCE_ROLE_PREFIX}${version}`;
export const cardContextRole=(version:string)=>`${CARD_CONTEXT_ROLE_PREFIX}${version}`;
export const ctxMaterialRole=(revision:string)=>`${CTX_MATERIAL_ROLE_PREFIX}${revision}`;

const PAGE_SIZE=512;

export function hasEvidenceLinksTable(db:DatabaseSync):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_links'").get());
}

export function insertEvidenceLink(
  db:DatabaseSync,
  ownerType:string,
  ownerId:string,
  targetType:string,
  targetId:string,
  role:string=EVIDENCE_LINK_ROLE.evidence,
  metadataJson='{}',
  createdAt=new Date().toISOString(),
  options:{ignore?:boolean;replace?:boolean}={ignore:true},
):void{
  const verb=options.replace?'INSERT OR REPLACE':options.ignore===false?'INSERT':'INSERT OR IGNORE';
  db.prepare(
    `${verb} INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)`,
  ).run(ownerType,ownerId,targetType,targetId,role,metadataJson,createdAt);
}

export function addEvidenceLinks(
  db:DatabaseSync,
  ownerType:string,
  ownerId:string,
  targetType:string,
  targetIds:readonly string[],
  role:string=EVIDENCE_LINK_ROLE.evidence,
  options:{ignore?:boolean;createdAt?:string}={},
):void{
  if(!targetIds.length)return;
  const verb=options.ignore===false?'INSERT':'INSERT OR IGNORE';
  const createdAt=options.createdAt??new Date().toISOString();
  const stmt=db.prepare(
    `${verb} INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
     SELECT ?,?,?,value,?,'{}',? FROM json_each(?)`,
  );
  for(let offset=0;offset<targetIds.length;offset+=PAGE_SIZE){
    stmt.run(ownerType,ownerId,targetType,role,createdAt,JSON.stringify(targetIds.slice(offset,offset+PAGE_SIZE)));
  }
}

export function deleteEvidenceLinksByOwner(
  db:DatabaseSync,
  ownerType:string,
  ownerIds:readonly string[],
  role?:string,
):number{
  if(!ownerIds.length||!hasEvidenceLinksTable(db))return 0;
  let removed=0;
  const stmt=role===undefined
    ?db.prepare('DELETE FROM evidence_links WHERE owner_type=? AND owner_id IN (SELECT value FROM json_each(?))')
    :db.prepare('DELETE FROM evidence_links WHERE owner_type=? AND owner_id IN (SELECT value FROM json_each(?)) AND role=?');
  for(let offset=0;offset<ownerIds.length;offset+=PAGE_SIZE){
    const page=JSON.stringify(ownerIds.slice(offset,offset+PAGE_SIZE));
    removed+=Number((role===undefined?stmt.run(ownerType,page):stmt.run(ownerType,page,role)).changes??0);
  }
  return removed;
}

export function deleteEvidenceLinksByTarget(
  db:DatabaseSync,
  targetType:string,
  targetIds:readonly string[],
  ownerType?:string,
):number{
  if(!targetIds.length||!hasEvidenceLinksTable(db))return 0;
  let removed=0;
  const stmt=ownerType===undefined
    ?db.prepare('DELETE FROM evidence_links WHERE target_type=? AND target_id IN (SELECT value FROM json_each(?))')
    :db.prepare('DELETE FROM evidence_links WHERE target_type=? AND target_id IN (SELECT value FROM json_each(?)) AND owner_type=?');
  for(let offset=0;offset<targetIds.length;offset+=PAGE_SIZE){
    const page=JSON.stringify(targetIds.slice(offset,offset+PAGE_SIZE));
    removed+=Number((ownerType===undefined?stmt.run(targetType,page):stmt.run(targetType,page,ownerType)).changes??0);
  }
  return removed;
}

export function listEvidenceLinkTargets(
  db:DatabaseSync,
  ownerType:string,
  ownerId:string,
  targetType:string=EVIDENCE_LINK_TARGET.item,
  role:string=EVIDENCE_LINK_ROLE.evidence,
):string[]{
  return db.prepare(
    'SELECT target_id FROM evidence_links WHERE owner_type=? AND owner_id=? AND target_type=? AND role=? ORDER BY target_id',
  ).all(ownerType,ownerId,targetType,role).map(row=>String(row.target_id));
}

/** Explicitly maintain `ctx_artifact` input/parent/material edges in `evidence_links`
 * (replacing the retired `ctx_artifact_edges` table and its 3 triggers). */
export function syncContextArtifactEdges(
  db:DatabaseSync,
  artifactId:string,
  inputs:readonly {id:string}[],
  parents:readonly {id:string}[],
  materialDeps:readonly {materialId:string;revision?:string}[],
  createdAt=new Date().toISOString(),
):void{
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.ctxArtifact,[artifactId]);
  if(inputs.length){
    addEvidenceLinks(db,EVIDENCE_LINK_OWNER.ctxArtifact,artifactId,EVIDENCE_LINK_TARGET.item,inputs.map(i=>i.id),EVIDENCE_LINK_ROLE.input,{createdAt});
  }
  if(parents.length){
    addEvidenceLinks(db,EVIDENCE_LINK_OWNER.ctxArtifact,artifactId,EVIDENCE_LINK_TARGET.ctxArtifact,parents.map(p=>p.id),EVIDENCE_LINK_ROLE.parent,{createdAt});
  }
  if(materialDeps.length){
    const stmt=db.prepare(
      'INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)',
    );
    for(const dep of materialDeps){
      const rev=dep.revision??'';
      stmt.run(EVIDENCE_LINK_OWNER.ctxArtifact,artifactId,EVIDENCE_LINK_TARGET.material,dep.materialId,ctxMaterialRole(rev),JSON.stringify({revision:rev}),createdAt);
    }
  }
}

export function deleteContextArtifactEdges(db:DatabaseSync,artifactIds:readonly string[]):number{
  return deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.ctxArtifact,artifactIds);
}
