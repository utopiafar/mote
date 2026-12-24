import {scheduler} from '../scheduler.js';
import {randomUUID} from 'node:crypto';
import {access,lstat,mkdir,readFile,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import {lockEvidence} from '../pg-evidence.js';
import type {PgDatabase} from '../pg-database.js';

import {homedir} from 'node:os';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import type {MaterialRecord,MaterialStore} from '../materials.js';
import {StoreError,sha256} from '../evidence-store.js';
import type {OutboundExportDescriptor} from './service-plugin-loader.js';

async function exists(path:string){
  try{await access(path);return true;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
}

type OutboundStore={readonly db:PgDatabase};

/** Screenshots and Coding Agent transcripts keep their existing Central
 * exposure restriction. An outbound package cannot widen that policy. */
const sensitiveMaterialKinds=new Set(['mote.screen-segment','mote.coding-session','mote.capture-event','mote.activity-window']);
const sensitiveSourceKinds=new Set(['screen','coding-agent']);
const defaultDescriptor:OutboundExportDescriptor=Object.freeze({
  apiVersion:1,id:'mote.host.markdown-export',
  format:Object.freeze({extension:'md',frontmatter:'yaml',folder:'Mote'}),
});
const maxMaterialCharacters=4_000_000;
const maxReadPages=400;

export type OutboundExportConflict={
  materialId:string;relativePath:string;revision:string;
  expectedHash:string|null;actualHash:string;at:string;
};
export type OutboundExportStatus={
  instanceId:string;active:boolean;targetConfigured:boolean;targetFolder?:string;
  scopeSourceIds:string[];lastSyncAt?:string;lastError?:string;
  exported:number;conflicts:OutboundExportConflict[];issues:string[];
};
export type OutboundExportTarget={ok:true;root:string;exists:boolean}|{ok:false;reason:string};
type ExportItemRow={
  instance_id:string;material_id:string;relative_path:string;revision:string|null;content_hash:string|null;
  state:'exported'|'conflict';conflict_hash:string|null;conflict_at:string|null;updated_at:string;
};

export interface OutboundExportHostDependencies {
  readonly store:OutboundStore;
  readonly materials:MaterialStore;
  readonly repoRoot:string;
  readonly dataDir:string;
  readonly home?:string;
  readonly sourceKind?:(sourceId:string)=>string|undefined|Promise<string|undefined>;
  /** Background passes are deliberately slow: every pass re-reads targets to
   * detect edits, but unchanged material is never rewritten. */
  readonly intervalMs?:number;
}

const within=(parent:string,child:string)=>{
  const value=relative(parent,child);
  return value===''||(value!=='..'&&!value.startsWith('..'+sep)&&!isAbsolute(value));
};
const safeSlug=(value:string,limit:number)=>{
  const cleaned=value.normalize('NFC').replace(/[\\/\0-\x1f\x7f]+/g,'-').replace(/^\.+/,'').replace(/[. ]+$/,'').replace(/\s+/g,' ').trim();
  const limited=Array.from(cleaned).slice(0,limit).join('');
  return limited||'material';
};
const pathSegments=(value:string)=>value.split('/');

/** Central-owned continuous Markdown/Obsidian export. The package may name a
 * safe sub-folder, extension and frontmatter choice; this host owns the
 * revision cursor, the target sandbox, sensitive-source filtering and every
 * decision about overwriting a file the owner has edited. */
export class OutboundExportHost {
  private readonly active=new Map<string,{configuration:Record<string,string|number|boolean>;descriptor:OutboundExportDescriptor}>();
  private readonly queues=new Map<string,Promise<OutboundExportStatus>>();
  private timer?:()=>void;
  private closed=false;
  private readonly home:string;

  constructor(private readonly dependencies:OutboundExportHostDependencies){
    this.home=dependencies.home??homedir();
  }

  /** Whether a configured root can ever become a write sandbox. This never
   * creates the directory and never requires it to exist. */
  async inspectTarget(raw:string):Promise<OutboundExportTarget> {
    const input=raw.trim();
    if(!input)return {ok:false,reason:'empty_path'};
    if(input.length>4096||/[\0\r\n]/.test(input)||input.includes('\\')||!isAbsolute(input))return {ok:false,reason:'not_absolute'};
    if(input.split(sep).some(part=>part==='.'||part==='..'))return {ok:false,reason:'parent_segment'};
    const absolute=resolve(input),root=resolve(absolute,sep);
    if(absolute===root)return {ok:false,reason:'filesystem_root'};
    let existing=absolute;
    while(!await exists(existing)){
      const parent=dirname(existing);
      if(parent===existing)return {ok:false,reason:'unavailable'};
      existing=parent;
    }
    let realExisting:string,isDirectory:boolean;
    try{realExisting=await realpath(existing);isDirectory=(await stat(realExisting)).isDirectory();}
    catch{return {ok:false,reason:'unavailable'};}
    if(!isDirectory)return {ok:false,reason:'not_directory'};
    const suffix=relative(existing,absolute),resolved=resolve(realExisting,suffix),present=await exists(resolved);
    if(present&&!(await stat(resolved)).isDirectory())return {ok:false,reason:'not_directory'};
    const repo=await this.realOrResolve(this.dependencies.repoRoot),data=await this.realOrResolve(this.dependencies.dataDir),home=await this.realOrResolve(this.home);
    // The target may be a real Obsidian vault below the home directory, but it
    // may not be the repository, the Central data directory, the home folder
    // itself (or one of its ancestors), or a known credential directory.
    if(within(repo,resolved)||within(resolved,repo))return {ok:false,reason:'repository_overlap'};
    if(within(data,resolved)||within(resolved,data))return {ok:false,reason:'data_directory_overlap'};
    if(within(resolved,home))return {ok:false,reason:'home_or_ancestor'};
    for(const denied of [join(home,'.ssh'),join(home,'.aws'),join(home,'.gnupg'),join(home,'Library','Keychains')])
      if(within(await this.realOrResolve(denied),resolved))return {ok:false,reason:'sensitive_directory'};
    return {ok:true,root:resolved,exists:present};
  }

  async activate(instanceId:string,input:{descriptor:OutboundExportDescriptor;configuration:Record<string,string|number|boolean>}){
    if(this.closed)throw new StoreError('Outbound export host is closed',503);
    this.active.set(instanceId,{descriptor:input.descriptor,configuration:{...input.configuration}});
    this.ensureTimer();
    // Enable opens the gate; it does not promise that this first pass wrote
    // anything. Failures stay visible through status instead of blocking the
    // durable enable command.
    void this.sync(instanceId,input.configuration).catch(()=>{});
  }

  async deactivate(instanceId:string){
    this.active.delete(instanceId);
    if(!this.active.size)this.stopTimer();
  }

  async status(instanceId:string,configuration?:Record<string,string|number|boolean>):Promise<OutboundExportStatus> {
    const values=configuration??this.active.get(instanceId)?.configuration??{};
    const target=typeof values.targetFolder==='string'?values.targetFolder.trim():'';
    const scope=this.scope(values),row=await this.instanceRow(instanceId);
    const issues:[string,string|null][]=[];
    if(!target)issues.push(['outbound_target_not_configured',null]);
    else{
      const inspected=await this.inspectTarget(target);
      if(!inspected.ok)issues.push(['outbound_target_unsafe',inspected.reason]);
    }
    if(scope.issue)issues.push(['outbound_scope_invalid',scope.issue]);
    else if(!scope.ids.length)issues.push(['outbound_scope_empty',null]);
    const conflicts=(await this.dependencies.store.db.all(`SELECT item_id AS material_id,
      (metadata_json->>'relative_path') AS relative_path,
      (metadata_json->>'revision') AS revision,
      (metadata_json->>'content_hash') AS content_hash,
      (metadata_json->>'conflict_hash') AS conflict_hash,
      (metadata_json->>'conflict_at') AS conflict_at
      FROM outbound_exports WHERE kind='outbound_export_item' AND content_text=$1 AND revision='conflict'
      ORDER BY (metadata_json->>'conflict_at') DESC LIMIT 100`,[instanceId]) as Pick<ExportItemRow,'material_id'|'relative_path'|'revision'|'content_hash'|'conflict_hash'|'conflict_at'>[])
      .map(row=>({materialId:row.material_id,relativePath:row.relative_path,revision:row.revision??'',expectedHash:row.content_hash,actualHash:row.conflict_hash??'',at:row.conflict_at??''}));
    const exported=Number((await this.dependencies.store.db.get(`SELECT count(*) AS value FROM outbound_exports WHERE kind='outbound_export_item' AND content_text=$1 AND revision='exported'`,[instanceId]) as {value:number}).value);
    return {instanceId,active:this.active.has(instanceId),targetConfigured:Boolean(target),...(target?{targetFolder:target}:{}),
      scopeSourceIds:scope.ids,lastSyncAt:row?.last_sync_at??undefined,lastError:row?.last_error??undefined,
      exported,conflicts,issues:issues.map(([name,detail])=>detail?`${name}:${detail}`:name)};
  }

  sync(instanceId:string,configuration?:Record<string,string|number|boolean>):Promise<OutboundExportStatus> {
    if(this.closed)return Promise.reject(new StoreError('Outbound export host is closed',503));
    const prior=this.queues.get(instanceId)??Promise.resolve();
    const active=this.active.get(instanceId);
    const current=()=>{if(this.closed||active!==this.active.get(instanceId))throw new StoreError('Outbound authority changed',409);};
    const task=prior.catch(()=>{}).then(async ()=>await this.runSync(instanceId,current,configuration));
    this.queues.set(instanceId,task);
    void task.finally(()=>{if(this.queues.get(instanceId)===task)this.queues.delete(instanceId);}).catch(()=>{});
    return task;
  }

  async close(){
    this.closed=true;
    this.active.clear();
    this.stopTimer();
    await Promise.allSettled([...this.queues.values()]);
  }

  private async runSync(instanceId:string,current:()=>void,configuration?:Record<string,string|number|boolean>):Promise<OutboundExportStatus> {
    const values=configuration??this.active.get(instanceId)?.configuration??{};
    current();
    const descriptor=this.active.get(instanceId)?.descriptor??defaultDescriptor;
    const targetValue=typeof values.targetFolder==='string'?values.targetFolder.trim():'',target=targetValue?await this.inspectTarget(targetValue):undefined;
    const scope=this.scope(values);
    if(!target?.ok||!scope.ids.length){
      await this.saveInstance(instanceId);
      return await this.status(instanceId,values);
    }
    try{
      for(const sourceId of scope.ids){
        current();
        if(!await this.permitted(sourceId))continue;
        let cursor:string|undefined,pages=0;
        do{
          if(++pages>1000)throw new StoreError('Outbound export source exceeds the host page budget',413);
          const page=await this.dependencies.materials.list({sourceId,limit:100,cursor});
          for(const material of page.items)await this.exportMaterial(instanceId,target.root,descriptor,material,current);
          cursor=page.nextCursor??undefined;
        }while(cursor);
      }
      await this.saveInstance(instanceId);
      return await this.status(instanceId,values);
    }catch(error){
      await this.noteError(instanceId,error);
      throw error;
    }
  }

  private async permitted(sourceId:string){
    const kind=await this.dependencies.sourceKind?.(sourceId);
    const source=await this.dependencies.store.db.get<{kind:string;enabled:boolean;excluded:boolean}>(
      'SELECT kind,enabled,excluded FROM sources WHERE id=$1 FOR SHARE',[sourceId]);
    return !(kind&&sensitiveSourceKinds.has(kind))&&(!source||source.enabled&&!source.excluded&&!sensitiveSourceKinds.has(source.kind));
  }

  private async exportMaterial(instanceId:string,root:string,descriptor:OutboundExportDescriptor,material:MaterialRecord,current:()=>void){
    current();
    if(sensitiveMaterialKinds.has(material.kind))return;
    const previous=await this.item(instanceId,material.id),relativePath=previous?.relative_path??this.relativePath(descriptor,material);
    const existing=await this.readTarget(root,relativePath),existingHash=existing===undefined?undefined:sha256(existing);
    if(existingHash!==undefined){
      if(!previous||previous.content_hash===null){
        await this.recordConflict(instanceId,material,relativePath,null,existingHash);
        return;
      }
      if(existingHash!==previous.content_hash){
        await this.recordConflict(instanceId,material,relativePath,previous.content_hash,existingHash);
        return;
      }
    }
    if(previous?.state==='exported'&&previous.revision===material.revision&&existingHash===previous.content_hash)return;
    const text=await this.materialText(material),content=this.render(descriptor,material,text),hash=sha256(content);
    await this.dependencies.store.db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+material.id,'source:'+material.origin.sourceId,'outbound:'+instanceId+':'+material.id]);
      const check=async()=>{
        const latest=await this.dependencies.materials.get(material.id);
        if(latest?.revision!==material.revision||!await this.permitted(material.origin.sourceId))
          throw new StoreError('Outbound authority changed',409);
        await this.dependencies.materials.read(material.ref,{offset:0,length:1});
        current();
      };
      await check();
      const changed=await this.readTarget(root,relativePath);
      if(changed!==undefined&&sha256(changed)!==existingHash){
        await this.recordConflict(instanceId,material,relativePath,previous?.content_hash??null,sha256(changed));
        return;
      }
      await this.writeTarget(root,relativePath,content,check);
      const now=new Date().toISOString();
      await this.dependencies.store.db.run(`INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES($1,$2,'outbound_export_item','exported',$3,$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET
      revision='exported',metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,[`oei:${instanceId}:${material.id}`,material.id,instanceId,JSON.stringify({instance_id:instanceId,material_id:material.id,relative_path:relativePath,revision:material.revision,content_hash:hash,state:'exported',conflict_hash:null,conflict_at:null}),now,now]);
    },{maxRetries:0});
  }

  private async materialText(material:MaterialRecord){
    let offset=0,text='';
    for(let page=0;page<maxReadPages;page++){
      const read=await this.dependencies.materials.read(material.ref,{offset,length:12000});
      text+=read.text;
      if(text.length>maxMaterialCharacters)throw new StoreError('Outbound export material exceeds the host text budget',413);
      const next=read.textRange.nextOffset;
      if(next===null)return text;
      if(next<=offset)throw new StoreError('Outbound export material read made no progress',500);
      offset=next;
    }
    throw new StoreError('Outbound export material exceeds the host read budget',413);
  }

  private render(descriptor:OutboundExportDescriptor,material:MaterialRecord,text:string){
    const title=material.title.replace(/[\r\n]+/g,' ').trim();
    const lines:string[]=[];
    if(descriptor.format.frontmatter==='yaml')lines.push('---',
      `mote_id: ${JSON.stringify(material.id)}`,`mote_revision: ${JSON.stringify(material.revision)}`,
      `title: ${JSON.stringify(title)}`,`source: ${JSON.stringify(material.origin.sourceId)}`,
      `kind: ${JSON.stringify(material.kind)}`,`updated_at: ${JSON.stringify(material.updatedAt)}`,
      `exported_at: ${JSON.stringify(new Date().toISOString())}`,'---','');
    lines.push(`# ${title||'Mote material'}`,'',text);
    return lines.join('\n');
  }

  private relativePath(descriptor:OutboundExportDescriptor,material:MaterialRecord){
    const id=material.id.replace(/^mat_/,'').slice(0,12);
    return [descriptor.format.folder,safeSlug(material.origin.sourceId,48),`${safeSlug(material.title,72)}-${id}.${descriptor.format.extension}`].join('/');
  }

  private async item(instanceId:string,materialId:string){
    const row=await this.dependencies.store.db.get("SELECT metadata_json::text AS metadata_json,updated_at FROM outbound_exports WHERE id=$1 AND kind='outbound_export_item'",[`oei:${instanceId}:${materialId}`]) as {metadata_json:string;updated_at:Date}|undefined;
    if(!row)return undefined;
    return {...JSON.parse(row.metadata_json),updated_at:row.updated_at.toISOString()} as ExportItemRow;
  }

  private async recordConflict(instanceId:string,material:MaterialRecord,relativePath:string,expectedHash:string|null,actualHash:string){
    const now=new Date().toISOString(),prior=await this.item(instanceId,material.id);
    const meta={instance_id:instanceId,material_id:material.id,relative_path:relativePath,revision:prior?.revision??material.revision,content_hash:prior?prior.content_hash:expectedHash,state:'conflict',conflict_hash:actualHash,conflict_at:now};
    await this.dependencies.store.db.run(`INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES($1,$2,'outbound_export_item','conflict',$3,$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET
      revision='conflict',metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,[`oei:${instanceId}:${material.id}`,material.id,instanceId,JSON.stringify(meta),now,now]);
  }

  private async readTarget(root:string,relativePath:string){
    const target=await this.targetPath(root,relativePath);
    if(!await exists(target))return undefined;
    return await readFile(target);
  }

  private async writeTarget(root:string,relativePath:string,content:string,check:()=>Promise<void>){
    const target=await this.targetPath(root,relativePath),parent=dirname(target);
    await mkdir(parent,{recursive:true,mode:0o700});
    let parentReal:string;
    try{parentReal=await realpath(parent);}catch{throw new StoreError('Outbound export target folder is unavailable',422);}
    if(!within(root,parentReal))throw new StoreError('Outbound export path escapes the configured target folder',422);
    const temporary=join(parent,`.mote-export-${randomUUID()}.tmp`);
    try{
      await writeFile(temporary,content,{mode:0o600,flag:'wx'});
      await check();
      await rename(temporary,target);
    }finally{await rm(temporary,{force:true});}
  }

  /** Every segment is checked before use. A symlink below the configured root
   * is rejected rather than followed; the root itself is already realpath'ed. */
  private async targetPath(root:string,relativePath:string){
    const segments=pathSegments(relativePath);
    if(!segments.length||segments.some(part=>!part||part==='.'||part==='..'||part.includes('\\')||part.includes('\0')))throw new StoreError('Outbound export path is invalid',422);
    let target=root;
    for(const [index,part] of segments.entries()){
      target=join(target,part);
      if(!within(root,target))throw new StoreError('Outbound export path escapes the configured target folder',422);
      try{
        const stat=await lstat(target);
        if(stat.isSymbolicLink())throw new StoreError('Outbound export path crosses a symbolic link',422);
        if(index<segments.length-1){if(!stat.isDirectory())throw new StoreError('Outbound export path has an invalid file type',422);}
        else if(!stat.isFile())throw new StoreError('Outbound export path has an invalid file type',422);
      }catch(error){if(error instanceof StoreError)throw error;if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    }
    const value=relative(root,target);
    if(!value||value.startsWith('..'+sep)||value==='..'||isAbsolute(value))throw new StoreError('Outbound export path escapes the configured target folder',422);
    return target;
  }

  private scope(configuration:Record<string,string|number|boolean>){
    const raw=typeof configuration.sourceIds==='string'?configuration.sourceIds:'';
    const values=[...new Set(raw.split(/[,;\n]/).map(value=>value.trim()).filter(Boolean))];
    if(values.some(value=>value==='*'))return {ids:[] as string[],issue:'wildcard' as const};
    if(values.some(value=>value.length>128||/[\0\r\n]/.test(value)))return {ids:[] as string[],issue:'invalid_source_id' as const};
    return {ids:values,issue:undefined};
  }

  private async instanceRow(instanceId:string){
    const row=await this.dependencies.store.db.get("SELECT (metadata_json->>'last_sync_at') AS last_sync_at,(metadata_json->>'last_error') AS last_error FROM outbound_exports WHERE id=$1 AND kind='outbound_export_instance'",['oeinst:'+instanceId]) as {last_sync_at:string|null;last_error:string|null}|undefined;
    return row;
  }

  private async saveInstance(instanceId:string){
    const now=new Date().toISOString();
    await this.dependencies.store.db.run(`INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES($1,$2,'outbound_export_instance','1','',$3,true,$4,$5) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,['oeinst:'+instanceId,instanceId,JSON.stringify({last_sync_at:now,last_error:null}),now,now]);
  }

  private async noteError(instanceId:string,error:unknown){
    const message=error instanceof StoreError?error.message:error instanceof Error?error.message:'outbound_export_failed';
    const now=new Date().toISOString(),prior=await this.instanceRow(instanceId);
    await this.dependencies.store.db.run(`INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES($1,$2,'outbound_export_instance','1','',$3,true,$4,$5) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,['oeinst:'+instanceId,instanceId,JSON.stringify({last_sync_at:prior?.last_sync_at??now,last_error:message.slice(0,500)}),now,now]);
  }

  private ensureTimer(){
    if(this.timer||this.closed)return;
    this.timer=scheduler.register('plugin.outbound-export.sync',this.dependencies.intervalMs??60000,()=>{
      for(const instanceId of this.active.keys())void this.sync(instanceId).catch(()=>{});
    });
  }

  private stopTimer(){if(this.timer){this.timer();this.timer=undefined;}}

  private async realOrResolve(value:string){
    const absolute=resolve(value);
    let ancestor=absolute;
    while(!await exists(ancestor)){
      const parent=dirname(ancestor);
      if(parent===ancestor)throw new StoreError('Outbound sandbox root unavailable',422);
      ancestor=parent;
    }
    return resolve(await realpath(ancestor),relative(ancestor,absolute));
  }
}
