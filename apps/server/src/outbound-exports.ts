import {StoreError} from './evidence-store.js';
import type {MaterialRecord,MaterialStore} from './materials.js';
import {lockEvidence} from './pg-evidence.js';

type Receipt={relative_path:string;revision:string;content_hash:string|null;state:'exported'|'conflict'|'pending';pending_hash?:string;target_hash?:string;conflict_hash:string|null;conflict_at:string|null};
type Source={kind:string;enabled:boolean;excluded:boolean;access:number;scope:number;created:string};
export type ExportSelection={sourceId:string;kind?:string;access?:number;scope?:number;created?:string};

/** The Material owner serializes publication with retirement and source changes.
 * File writes are irreversible. Never retry a publication callback automatically. */
export class OutboundExports {
  constructor(private readonly materials:MaterialStore){}
  private get db(){return this.materials.store.db;}

  async selection(sourceId:string):Promise<ExportSelection|undefined>{
    const row=await this.db.get<Source>(`SELECT kind,enabled,excluded,
      coalesce((config_json->>'syncAccessVersion')::int,0) AS access,
      coalesce((config_json->>'syncScopeVersion')::int,0) AS scope,
      config_json->>'createdAt' AS created
      FROM sources WHERE id=$1 ${this.db.inTransaction?'FOR SHARE':''}`,[sourceId]);
    // Owner-authored Materials may have a synthetic origin without a source
    // row. Once bound to a registered source they cannot lose that binding.
    if(!row)return {sourceId};
    if(!row.enabled||row.excluded)return;
    return {sourceId,kind:row.kind,access:row.access,scope:row.scope,created:row.created};
  }

  async status(instanceId:string){
    const row=await this.db.get<{lastSyncAt:string|null;lastError:string|null;exported:number}>(`
      SELECT metadata_json->>'last_sync_at' AS "lastSyncAt",metadata_json->>'last_error' AS "lastError",counts.exported
      FROM (SELECT count(*) AS exported FROM outbound_exports
        WHERE kind='outbound_export_item' AND content_text=$1 AND revision='exported') counts
      LEFT JOIN outbound_exports ON id='oeinst:'||$1 AND kind='outbound_export_instance'`,[instanceId]);
    const conflicts=await this.db.all<{materialId:string;relativePath:string;revision:string;expectedHash:string|null;actualHash:string;at:string}>(`
      SELECT item_id AS "materialId",metadata_json->>'relative_path' AS "relativePath",metadata_json->>'revision' AS revision,
        metadata_json->>'content_hash' AS "expectedHash",metadata_json->>'conflict_hash' AS "actualHash",metadata_json->>'conflict_at' AS at
      FROM outbound_exports WHERE kind='outbound_export_item' AND content_text=$1 AND revision='conflict'
      ORDER BY metadata_json->>'conflict_at' DESC,item_id LIMIT 100`,[instanceId]);
    return {lastSyncAt:row?.lastSyncAt??undefined,lastError:row?.lastError??undefined,exported:Number(row?.exported??0),conflicts};
  }

  async finish(instanceId:string,error?:string){
    const now=new Date().toISOString();
    await this.db.run(`INSERT INTO outbound_exports AS prior(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES($1,$2,'outbound_export_instance','1','',$3,true,$4,$4)
      ON CONFLICT(id) DO UPDATE SET metadata_json=CASE WHEN excluded.metadata_json->>'last_error' IS NULL
        THEN excluded.metadata_json ELSE prior.metadata_json||jsonb_build_object('last_error',excluded.metadata_json->>'last_error') END,
        updated_at=excluded.updated_at`,['oeinst:'+instanceId,instanceId,{last_sync_at:now,last_error:error?.slice(0,500)??null},now]);
  }

  async item(instanceId:string,materialId:string){
    const value=(await this.db.get<{metadata_json:Receipt}>(`
      SELECT metadata_json FROM outbound_exports WHERE id=$1 AND kind='outbound_export_item'`,['oei:'+instanceId+':'+materialId]))?.metadata_json;
    return value&&{relativePath:value.relative_path,revision:value.revision,contentHash:value.content_hash,state:value.state,pendingHash:value.pending_hash,targetHash:value.target_hash};
  }

  private async save(instanceId:string,materialId:string,receipt:Receipt){
    await this.db.run(`INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES($1,$2,'outbound_export_item',$3,$4,$5,true,now(),now())
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,
      ['oei:'+instanceId+':'+materialId,materialId,receipt.state,instanceId,{instance_id:instanceId,material_id:materialId,...receipt}]);
  }

  async conflict(instanceId:string,material:MaterialRecord,path:string,actualHash:string){
    const prior=await this.item(instanceId,material.id);
    await this.save(instanceId,material.id,{state:'conflict',relative_path:path,revision:prior?.revision??material.revision,
      content_hash:prior?.contentHash??null,conflict_hash:actualHash,conflict_at:new Date().toISOString()});
  }

  async publish(instanceId:string,selection:ExportSelection,material:MaterialRecord,relativePath:string,
    targetHash:string,existingHash:string|undefined,hash:string,write:(check:()=>Promise<void>)=>Promise<boolean>){
    if(this.db.inTransaction)throw new StoreError('Outbound intent must commit before publication',409);
    const keys=['material:'+material.id,'source:'+selection.sourceId,'outbound:'+instanceId+':'+material.id];
    const check=async()=>{
      const live=await this.selection(selection.sourceId);
      if(!live||material.origin.sourceId!==selection.sourceId||selection.kind!==live.kind||selection.created!==live.created||
        selection.access!==live.access||selection.scope!==live.scope||(await this.materials.get(material.id))?.revision!==material.revision)
        throw new StoreError('Outbound authority changed',409);
      await this.materials.read(material.ref,{offset:0,length:1});
    };
    const receipt={relative_path:relativePath,revision:material.revision,target_hash:targetHash,conflict_hash:null,conflict_at:null};
    // Keep the last verified content as well as the intended bytes. A crash can
    // leave either version on disk, including on the first export.
    const ready=await this.db.transaction(async tx=>{
      await lockEvidence(tx,keys);
      await check();
      const prior=await this.item(instanceId,material.id);
      const intended=prior?.state==='pending'&&prior.targetHash===targetHash&&prior.relativePath===relativePath&&prior.pendingHash===existingHash;
      if(existingHash!==undefined&&existingHash!==prior?.contentHash&&!intended){
        await this.conflict(instanceId,material,relativePath,existingHash);
        return false;
      }
      await this.save(instanceId,material.id,{...receipt,state:'pending',content_hash:existingHash??null,pending_hash:hash});
      return true;
    },{maxRetries:0});
    if(!ready)return;
    await this.db.transaction(async tx=>{
      await lockEvidence(tx,keys);
      const intent=await this.item(instanceId,material.id);
      if(intent?.state!=='pending'||intent.targetHash!==targetHash||intent.pendingHash!==hash||
        intent.relativePath!==relativePath||intent.revision!==material.revision)throw new StoreError('Outbound intent changed',409);
      await check();
      if(await write(check))await this.save(instanceId,material.id,{...receipt,state:'exported',content_hash:hash});
    },{maxRetries:0});
  }
}
