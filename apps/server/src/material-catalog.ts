import {formatEvidenceRef} from '@mote/shared';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import type {LibraryTypeDescriptor,LibrarySourceFacet,LibraryMaterialType} from '@mote/shared';
import type {Context} from '@deepseek-ai/cordis';
import {z} from 'zod';
import type {NoteReplacement} from './material-note-identity.js';
import type {MaterialStore} from './materials.js';
import {archiveSourceVisibleSql} from './file-access.js';
import {StoreError} from './evidence-store.js';
const anchor=z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/-]+$/).refine(value=>!value.includes('://')&&!value.startsWith('/'),'Presentation anchors cannot be URLs or paths');
const descriptor=z.object({id:anchor,kind:anchor,schemaVersion:z.number().int().positive(),label:z.string().min(1).max(120),card:anchor.optional(),detail:anchor.optional(),panels:z.array(anchor).max(16).optional(),actions:z.array(anchor).max(16).optional()}).strict();
/** Owned by materials. A missing renderer never removes stored history. */
export class MaterialCatalogRegistry {
  private entries=new Map<string,LibraryTypeDescriptor>();
  revision=0;
  register(raw:LibraryTypeDescriptor){
    const value=descriptor.parse(raw);
    if(this.entries.size>=256||[...this.entries.values()].some(v=>v.id===value.id||v.kind===value.kind&&v.schemaVersion===value.schemaVersion))throw Error('Duplicate material catalog type');
    this.entries.set(value.id,value);this.revision++;
    return ()=>{if(this.entries.get(value.id)===value){this.entries.delete(value.id);this.revision++;}};
  }
  describe(){return {schemaVersion:1 as const,revision:this.revision,types:[...this.entries.values()].map(v=>structuredClone(v))};}
}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type CatalogQuery={sourceId?:string;kind?:string;type?:LibraryMaterialType;deviceId?:string;after?:string;before?:string;query?:string;limit?:number;cursor?:string};
/** Rebuildable owner projection over the existing Material authority, never another content store. */
export class MaterialCatalog {
  readonly registry=new MaterialCatalogRegistry();
  private secret=randomBytes(32);
  constructor(private materials:MaterialStore){}
  async generation(){
    const row=await this.materials.store.db.get<{generation:string}>(`SELECT concat_ws(':',count(*),
        coalesce(extract(epoch from max(updated_at)),0),coalesce(sum((metadata_json->>'sequence')::bigint),0),
        count(*) FILTER (WHERE NOT current),coalesce(sum(coalesce((metadata_json->>'min_visible_sequence')::bigint,1)),0)) AS generation
        FROM material_state WHERE kind='material_head'`);
    return row!.generation;
  }
 async browseGeneration(){
  const epoch=await this.materials.store.db.get<{version:string}>(`SELECT concat_ws(':',(SELECT COALESCE(MAX(seq),0) FROM changes),
   count(*),max(updated_at),count(*) FILTER(WHERE enabled AND NOT excluded),
   md5(jsonb_agg(jsonb_build_array(id,name) ORDER BY id)::text)) AS version FROM sources`);
  return (await this.generation())+':'+epoch!.version;
 }
 // Only an exact, visible singleton note replacement can suppress its original.
 async noteReplacements(ids:string[],materialIds:string[]=[]){
  const result=new Map<string,NoteReplacement[]>();
  if(!ids.length&&!materialIds.length)return result;
  const rows=await this.materials.store.db.all<NoteReplacement>(`
    SELECT h.item_id AS id,h.revision AS material_revision,m.target_id AS ref,m.metadata_json->>'source_revision' AS revision,b.metadata_json->>'anchor_id' AS anchor
    FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
    JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision
    LEFT JOIN material_state b ON m.metadata_json->>'source_revision' IS NULL AND b.kind='material_block'
      AND b.item_id=h.item_id AND b.revision=h.revision AND b.metadata_json->>'block_id'='record'
    WHERE h.kind='material_head' AND h.metadata_json->>'kind'='mote.note' AND h.current
      AND (h.metadata_json->>'sequence')::bigint>=coalesce((h.metadata_json->>'min_visible_sequence')::bigint,1)
      AND (r.metadata_json->>'member_count')::int=1
      AND m.target_type='capture' AND (m.target_id=ANY($1::text[]) OR h.item_id=ANY($2::text[]))
      AND r.metadata_json#>>'{manifest,coverage,state}'='complete'
      AND ((m.metadata_json->>'source_revision' IS NOT NULL AND r.metadata_json#>>'{manifest,fidelity,state}'='lossless')
        OR (b.metadata_json->>'anchor_id' IS NOT NULL AND r.metadata_json#>>'{manifest,fidelity,state}'='derived'))
      AND r.metadata_json#>>'{manifest,retention,original}'='retained'`,[ids.map(id=>formatEvidenceRef('capture',id)),materialIds]);
  for(const row of rows){
    const values=result.get(row.ref)??[];values.push(row);result.set(row.ref,values);
  }
  return result;
 }
  private seal(value:unknown){const payload=Buffer.from(JSON.stringify(value)).toString('base64url');return payload+'.'+createHmac('sha256',this.secret).update(payload).digest('base64url');}
  private open(cursor:string):{scope:string;generation:string;inner:string}{
    try{const [payload,signature,...extra]=cursor.split('.');if(extra.length||!payload||!signature)throw Error();
      const expected=createHmac('sha256',this.secret).update(payload).digest(),actual=Buffer.from(signature,'base64url');
      if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error();
      return z.object({scope:z.string(),generation:z.string(),inner:z.string()}).strict().parse(JSON.parse(Buffer.from(payload,'base64url').toString()));
    }catch{throw new StoreError('Invalid library cursor',400);}
  }
  sealPosition(value:{scope:string;generation:string;inner:string}){return this.seal(value);}
  openPosition(cursor:string){return this.open(cursor);}
  private lastBrowseFacets?:{key:string;value:Awaited<ReturnType<MaterialCatalog['facets']>>};
  async browseFacets(generation:string,ownerIdentity:string){
    // One bounded entry. Never cache records, delivery decisions or an
    // uncommitted view (a rolled-back generation may subsequently recur).
    const key=hash([generation,ownerIdentity,this.registry.revision]);
    if(this.materials.store.db.inTransaction)return this.facets();
    if(this.lastBrowseFacets?.key===key)return structuredClone(this.lastBrowseFacets.value);
    const value=await this.facets();
    this.lastBrowseFacets={key,value};
    return structuredClone(value);
  }
  async facets(){
    // Metadata-only facets are bounded. Archived plugin labels fall back to stable source IDs.
    const sources=await this.materials.store.db.all(`SELECT h.content_text id,COUNT(*) count,max(s.name) label
      FROM material_state h LEFT JOIN sources s ON s.id=h.content_text WHERE h.kind='material_head' AND h.current
      AND ${archiveSourceVisibleSql('h.content_text')}
      AND (h.metadata_json->>'sequence')::int>=COALESCE((h.metadata_json->>'min_visible_sequence')::int,1)
      GROUP BY h.content_text ORDER BY h.content_text LIMIT 201`);
    const facets:LibrarySourceFacet[]=sources.slice(0,200).map(s=>({id:String(s.id),label:String(s.label??s.id).slice(0,120),count:Number(s.count)}));
    return {...this.registry.describe(),sources:facets,sourcesTruncated:sources.length>200};
  }
  async list(args:CatalogQuery,ownerIdentity:string){
    const {cursor,...filter}=args,generation=await this.generation();
    const scope=hash([ownerIdentity,{sourceId:filter.sourceId??null,kind:filter.kind??null,type:filter.type??null,deviceId:filter.deviceId??null,after:filter.after??null,before:filter.before??null,query:filter.query??null,limit:filter.limit??24},this.registry.revision]);
    const position=cursor?this.open(cursor):undefined;
    if(position&&(position.scope!==scope||position.generation!==generation))throw new StoreError('Library cursor changed; restart browsing',409);
    const page=await this.materials.list({...filter,limit:filter.limit??24,cursor:position?.inner,order:'source'});
    return {...await this.facets(),items:page.items,nextCursor:page.nextCursor?this.seal({scope,generation,inner:page.nextCursor}):null};
  }
}
