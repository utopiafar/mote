import type {PgExecutor} from './pg-database.js';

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

export async function insertEvidenceLink(
  db:PgExecutor,
  ownerType:string,
  ownerId:string,
  targetType:string,
  targetId:string,
  role:string=EVIDENCE_LINK_ROLE.evidence,
  metadataJson='{}',
  createdAt=new Date().toISOString(),
  options:{ignore?:boolean;replace?:boolean}={ignore:true},
){
  await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ${options.replace?'ON CONFLICT(owner_type,owner_id,target_type,target_id,role) DO UPDATE SET metadata_json=excluded.metadata_json':options.ignore?'ON CONFLICT DO NOTHING':''}`,
    [ownerType,ownerId,targetType,targetId,role,metadataJson,createdAt]);
}
export async function addEvidenceLinks(db:PgExecutor,ownerType:string,ownerId:string,targetType:string,targetIds:readonly string[],
    role:string='evidence',options:{ignore?:boolean;createdAt?:string}={}){
  if(targetIds.length)await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,created_at)
    SELECT $1,$2,$3,id,$4,$5 FROM unnest($6::text[]) id ${options.ignore===false?'':'ON CONFLICT DO NOTHING'}`,
    [ownerType,ownerId,targetType,role,options.createdAt??new Date(),targetIds]);
}
export async function deleteEvidenceLinksByOwner(db:PgExecutor,type:string,ids:readonly string[],role?:string){
  return (await db.run('DELETE FROM evidence_links WHERE owner_type=$1 AND owner_id=ANY($2) AND ($3::text IS NULL OR role=$3)',[type,ids,role])).changes;
}
export async function deleteEvidenceLinksByTarget(db:PgExecutor,type:string,ids:readonly string[],owner?:string){
  return (await db.run('DELETE FROM evidence_links WHERE target_type=$1 AND target_id=ANY($2) AND ($3::text IS NULL OR owner_type=$3)',[type,ids,owner])).changes;
}
export async function listEvidenceLinkTargets(db:PgExecutor,type:string,id:string,target='item',role='evidence'){
  return (await db.all<{target_id:string}>('SELECT target_id FROM evidence_links WHERE owner_type=$1 AND owner_id=$2 AND target_type=$3 AND role=$4 ORDER BY target_id',[type,id,target,role])).map(r=>r.target_id);
}
export async function syncContextArtifactEdges(db:PgExecutor,id:string,inputs:readonly {id:string}[],parents:readonly {id:string}[],
  deps:readonly {materialId:string;revision?:string}[],createdAt=new Date().toISOString()){
  await deleteEvidenceLinksByOwner(db,'ctx_artifact',[id]);
  await addEvidenceLinks(db,'ctx_artifact',id,'item',inputs.map(i=>i.id),'input',{createdAt});
  await addEvidenceLinks(db,'ctx_artifact',id,'ctx_artifact',parents.map(i=>i.id),'parent',{createdAt});
  for(const dep of deps)await insertEvidenceLink(db,'ctx_artifact',id,'material',dep.materialId,ctxMaterialRole(dep.revision??''),JSON.stringify({revision:dep.revision}),createdAt);
}
export function deleteContextArtifactEdges(db:PgExecutor,ids:readonly string[]){return deleteEvidenceLinksByOwner(db,'ctx_artifact',ids);}

export async function hasEvidenceLinksTable(db:PgExecutor){
  return (await db.get("SELECT to_regclass('evidence_links') IS NOT NULL AS installed"))?.installed===true;
}
