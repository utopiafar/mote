import {z} from 'zod';
import {navigationScopeSchema} from './context-navigation.js';
import {captureRangeSql} from './file-access.js';
import type {Range} from './evidence-store.js';
import type {PgDatabase} from './pg-database.js';
import {PgParams} from './pg-evidence.js';
import {readProjectionRevision} from './projection-revisions.js';
import {StoreError} from './store-error.js';
import {sourceRegisteredSql} from './unified-storage.js';

type Directory={parent:string;files:number;indexed:number};
type Item={id:string;evidenceId:string;title:string;coverage:string};
type Location={parent:string;title:string;id:string};
const encode=(v:Location|{parent:string},source:string)=>Buffer.from(JSON.stringify({source,...v})).toString('base64url');

/** Use the indexed URI parent stored at ingest. No URI is opened during browsing.
 * The file head can remain readable after the originating device reports a missing file. */
export async function browseSourceCatalog(db:PgDatabase,sourceId:string,input:Range&{parent?:string}={},
    visible:(captureId:string)=>boolean|Promise<boolean>=()=>true){
  const args=z.object({...navigationScopeSchema.shape,parent:z.string().max(2048).optional(),cursor:z.string().max(8192).optional(),
    limit:z.number().int().min(1).max(100).default(30)}).strict().parse(input);
  let start='',position:Location|undefined;
  if(args.cursor){
    try{
      const decoded=JSON.parse(Buffer.from(args.cursor,'base64url').toString());
      if(args.parent===undefined)start=z.object({source:z.literal(sourceId),parent:z.string()}).strict().parse(decoded).parent;
      else position=z.object({source:z.literal(sourceId),parent:z.literal(args.parent),title:z.string(),id:z.string()}).strict().parse(decoded);
    }catch{throw new StoreError('Invalid catalog cursor');}
  }
  for(let attempt=0;attempt<3;attempt++){
    const revision=await readProjectionRevision(db,'library');
    const directories:Directory[]=[],items:Item[]=[];
    let last=position;
    // Walk a bounded window when the exposure policy excludes arbitrary members.
    // Apply that policy before counting or selecting the next page.
    while(directories.length<=args.limit&&items.length<=args.limit){
      const p=new PgParams(),{where}=captureRangeSql(db,args,p);
      const parent=args.parent===undefined?'i.catalog_parent>='+p.bind(start):'i.catalog_parent='+p.bind(args.parent);
      const seek=last?`AND (i.catalog_parent,i.title,i.external_id)>(${p.bind(last.parent)},${p.bind(last.title)},${p.bind(last.id)})`:'';
      const rows=await db.all<Item&Location>(`SELECT i.catalog_parent AS parent,i.external_id AS id,i.id AS "evidenceId",i.title,
        coalesce(coverage.content_text,snapshot.metadata_json->>'coverage',CASE WHEN i.payload_json->>'ocrText'='' THEN 'catalog'
          ELSE coalesce(i.payload_json#>>'{provenance,document,fileIndex,coverage}','full') END) AS coverage
        FROM items i JOIN sources s ON s.id=i.source_id AND ${sourceRegisteredSql('s')}
        LEFT JOIN item_outputs coverage ON coverage.id='file_coverage:'||i.id
        LEFT JOIN item_outputs snapshot ON snapshot.id='fsx:'||i.id AND snapshot.kind='file_snapshot_index'
        WHERE ${where} AND i.source_id=${p.bind(sourceId)} AND i.capture_source='file' AND ${parent} ${seek}
          AND (EXISTS(SELECT FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=i.id AND h.current)
            OR EXISTS(SELECT FROM file_control_state f WHERE f.kind='file_head' AND f.item_id=i.id AND NOT f.current))
        ORDER BY i.catalog_parent,i.title,i.external_id LIMIT 128`,p.values);
      for(const {parent,...item} of rows){
        if(!await visible(item.evidenceId))continue;
        if(args.parent!==undefined)items.push(item);
        else{
          let directory=directories.at(-1);
          if(directory?.parent!==parent){
            directory={parent,files:0,indexed:0};
            directories.push(directory);
          }
          directory.files++;
          if(item.coverage!=='catalog')directory.indexed++;
        }
        if(items.length>args.limit||directories.length>args.limit)break;
      }
      if(rows.length<128)break;
      last=rows.at(-1);
    }
    if(await readProjectionRevision(db,'library')!==revision)continue;
    const next=directories[args.limit],tail=items[args.limit-1];
    const nextCursor=next?encode({parent:next.parent},sourceId):items.length>args.limit?
      encode({parent:args.parent!,id:tail.id,title:tail.title},sourceId):null;
    return {directories:directories.slice(0,args.limit),items:items.slice(0,args.limit),nextCursor,
      coverage:args.parent===undefined?'Known directory catalog. Indexed files may have incomplete semantic coverage.':
        'Catalog with full or partial text indexes. Originals may be offline.',modelCalls:0};
  }
  throw new StoreError('Catalog changed during retrieval',409);
}
