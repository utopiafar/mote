import type {PgDatabase} from '../pg-database.js';
import type {AppLayoutParseInput,AppLayoutParseResult} from '@mote/shared';
import {writeChanges} from '../pg-evidence.js';
import {structuredMobileFactFields,structuredMobileFactText} from './registry.js';

export const MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD=0.8;

async function writeOutput(tx:import("../pg-database.js").PgTransaction,input:{itemId:string;kind:'ocr_layout'|'structured_fact';revision:string;text:string;metadata:Record<string,unknown>;now:string}){
  const id=`mobile:${input.kind}:${input.itemId}`;
  if((await tx.run('UPDATE item_outputs SET current=false,updated_at=$1 WHERE item_id=$2 AND kind=$3 AND current',[input.now,input.itemId,input.kind])).changes)
    await writeChanges(tx,[input.itemId],'supersede');
  await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,true,$7,$7) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=true,updated_at=excluded.updated_at`,
    [id,input.itemId,input.kind,input.revision,input.text,input.metadata,input.now]);
  await writeChanges(tx,[input.itemId],'upsert');
}

export async function publishMobileLayoutOutputs(
  db:PgDatabase,
  itemId:string,
  input:AppLayoutParseInput,
  result:AppLayoutParseResult,
  now=new Date().toISOString(),
  promote=true,
){
  return db.transaction(async tx=>{
    if(!await tx.get('SELECT id FROM items WHERE id=$1 AND deleted_at IS NULL AND NOT privacy_excluded FOR UPDATE',[itemId]))throw Error('evidence_changed');
    if(input.ocrBoxes?.length){
      const text=input.ocrBoxes.slice().sort((a,b)=>a.bbox.y-b.bbox.y||a.bbox.x-b.bbox.x).map(box=>box.text).join('\n');
      await writeOutput(tx,{itemId,kind:'ocr_layout',revision:'1',text,now,metadata:{
        version:1,screenWidth:input.screenWidth,screenHeight:input.screenHeight,boxes:input.ocrBoxes,
        parserId:result.parserId,parserVersion:result.parserVersion,matched:result.matched,confidence:result.confidence,diagnostics:result.diagnostics??[],
      }});
    }
    let structuredText='',promoted=false;
    if(result.matched&&result.fact){
      const fact=result.fact;
      structuredText=structuredMobileFactText(fact);
      const fields=structuredMobileFactFields(fact);
      await writeOutput(tx,{itemId,kind:'structured_fact',revision:`${result.parserId}@${result.parserVersion}`,text:structuredText,now,metadata:{
        version:1,fact,fields,structuredKind:fact.kind,appId:input.packageName,
        ...(input.appVersionName?{appVersion:input.appVersionName}:{}),
        ...(['content_view','content_feed','media_view'].includes(fact.kind)&&'pageKind' in fact&&fact.pageKind?{pageKind:fact.pageKind}:{}),
        ...(fact.kind==='content_view'&&fact.url?{url:fact.url}:{}),
        ...('occurredAt' in fact&&fact.occurredAt?{occurredAt:fact.occurredAt}:{}),
        parserId:result.parserId,parserVersion:result.parserVersion,confidence:result.confidence,
      }});
      if(promote&&result.confidence>=MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD&&structuredText){
        const updated=await tx.run(`UPDATE items SET content_text=concat_ws(chr(10),content_text,$2::text),
          search_text=concat_ws(chr(10),search_text,$2::text),updated_at=$3 WHERE id=$1 AND strpos(content_text,$2)=0`,[itemId,structuredText,now]);
        promoted=updated.changes>0;
      }
    }else if((await tx.run("UPDATE item_outputs SET current=false,updated_at=$1 WHERE item_id=$2 AND kind='structured_fact' AND current",[now,itemId])).changes){
      await writeChanges(tx,[itemId],'supersede');
    }
    return {structuredText,promoted};
  });
}
