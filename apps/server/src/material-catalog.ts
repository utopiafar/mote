import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import type {LibraryTypeDescriptor,LibrarySourceFacet,LibraryMaterialType} from '@mote/shared';
import type {Context} from '@deepseek-ai/cordis';
import {z} from 'zod';
import type {MaterialStore} from './materials.js';
import {StoreError} from './evidence-store.js';
import type {DatabaseSync} from 'node:sqlite';
import {installSchemaPlan,schemaObjectsExist,type SchemaInstallation,type SchemaObject} from './schema-installation.js';
import {materialHeadsPrerequisite} from './unified-storage.js';

const materialCatalogObjects=[
 {type:'index',name:'material_catalog_order'},
 {type:'index',name:'material_catalog_source_order'},
] as const satisfies readonly SchemaObject[];
export const materialCatalogSchemaInstallation={
 owner:'material-catalog',requires:[],prerequisites:[materialHeadsPrerequisite],install:materialCatalogSchema,
} as const satisfies SchemaInstallation;
function materialCatalogSchema(db:DatabaseSync){
 db.exec(`DROP TRIGGER IF EXISTS material_catalog_insert;
        DROP TRIGGER IF EXISTS material_catalog_update;
        DROP TRIGGER IF EXISTS material_catalog_delete;
        DROP TABLE IF EXISTS material_catalog_generation;
        CREATE INDEX IF NOT EXISTS material_catalog_order ON material_state(current,COALESCE(json_extract(metadata_json,'$.last_at'),json_extract(metadata_json,'$.first_at'),updated_at) DESC,item_id DESC) WHERE kind='material_head';
        CREATE INDEX IF NOT EXISTS material_catalog_source_order ON material_state(current,strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(json_extract(metadata_json,'$.last_at'),json_extract(metadata_json,'$.first_at'),updated_at)) DESC,item_id DESC) WHERE kind='material_head';`);
}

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
  generation(){
    const db=this.materials.store.db;
    if(!schemaObjectsExist(db,materialCatalogObjects))installSchemaPlan(db,[materialCatalogSchemaInstallation]);
    const row=db.prepare("SELECT COUNT(*) n,COALESCE(MAX(updated_at),'') u,COALESCE(SUM(CAST(json_extract(metadata_json,'$.sequence') AS INTEGER)),0) s,COALESCE(SUM(CASE WHEN current=0 THEN 1 ELSE 0 END),0) r,COALESCE(SUM(CAST(COALESCE(json_extract(metadata_json,'$.min_visible_sequence'),1) AS INTEGER)),0) v FROM material_state WHERE kind='material_head'").get() as {n:number;u:string;s:number;r:number;v:number};
    return `${row.n}:${row.u}:${row.s}:${row.r}:${row.v}`;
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
  list(args:CatalogQuery,ownerIdentity:string){
    const {cursor,...filter}=args,generation=this.generation();
    const scope=hash([ownerIdentity,{sourceId:filter.sourceId??null,kind:filter.kind??null,type:filter.type??null,deviceId:filter.deviceId??null,after:filter.after??null,before:filter.before??null,query:filter.query??null,limit:filter.limit??24},this.registry.revision]);
    const position=cursor?this.open(cursor):undefined;
    if(position&&(position.scope!==scope||position.generation!==generation))throw new StoreError('Library cursor changed; restart browsing',409);
    const page=this.materials.list({...filter,limit:filter.limit??24,cursor:position?.inner,order:'source'});
    // Metadata-only facets are bounded. Archived plugin labels fall back to stable source IDs.
    const sources=this.materials.store.db.prepare(`SELECT h.content_text id,COUNT(*) count,json_extract(s.config_json,'$.name') label FROM material_state h LEFT JOIN sources s ON s.id=h.content_text AND json_extract(s.config_json,'$.id') IS NOT NULL WHERE h.kind='material_head' AND h.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) GROUP BY h.content_text ORDER BY h.content_text LIMIT 201`).all();
    const facets:LibrarySourceFacet[]=sources.slice(0,200).map(s=>({id:String(s.id),label:String(s.label??s.id).slice(0,120),count:Number(s.count)}));
    return {...this.registry.describe(),items:page.items,sources:facets,sourcesTruncated:sources.length>200,nextCursor:page.nextCursor?this.seal({scope,generation,inner:page.nextCursor}):null};
  }
}
