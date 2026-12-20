import type {DatabaseSync} from 'node:sqlite';
import type {AppLayoutParseInput,AppLayoutParseResult} from '@mote/shared';
import {recordSupersedeChange,recordUpsertChange} from '../retirement-hooks.js';
import {upsertItemFts} from '../unified-storage.js';
import {structuredMobileFactFields,structuredMobileFactText} from './registry.js';

export const MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD=0.8;

function writeOutput(db:DatabaseSync,input:{itemId:string;kind:'ocr_layout'|'structured_fact';revision:string;text:string;metadata:Record<string,unknown>;now:string}){
  const id=`mobile:${input.kind}:${input.itemId}`;
  if(db.prepare('UPDATE item_outputs SET current=0,updated_at=? WHERE item_id=? AND kind=? AND current=1').run(input.now,input.itemId,input.kind).changes)
    recordSupersedeChange(db,input.itemId,input.now);
  db.prepare(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=1,updated_at=excluded.updated_at`)
    .run(id,input.itemId,input.kind,input.revision,input.text,JSON.stringify(input.metadata),input.now,input.now);
  recordUpsertChange(db,input.itemId,input.now);
}

export function publishMobileLayoutOutputs(
  db:DatabaseSync,
  itemId:string,
  input:AppLayoutParseInput,
  result:AppLayoutParseResult,
  now=new Date().toISOString(),
  promote=true,
):{structuredText:string;promoted:boolean}{
  const own=!db.isTransaction;
  if(own)db.exec('BEGIN IMMEDIATE');
  try{
    if(input.ocrBoxes?.length){
      const text=input.ocrBoxes.slice().sort((a,b)=>a.bbox.y-b.bbox.y||a.bbox.x-b.bbox.x).map(box=>box.text).join('\n');
      writeOutput(db,{itemId,kind:'ocr_layout',revision:'1',text,now,metadata:{
        version:1,screenWidth:input.screenWidth,screenHeight:input.screenHeight,boxes:input.ocrBoxes,
        parserId:result.parserId,parserVersion:result.parserVersion,matched:result.matched,confidence:result.confidence,diagnostics:result.diagnostics??[],
      }});
    }
    let structuredText='',promoted=false;
    if(result.matched&&result.fact){
      const fact=result.fact;
      structuredText=structuredMobileFactText(fact);
      const fields=structuredMobileFactFields(fact);
      writeOutput(db,{itemId,kind:'structured_fact',revision:`${result.parserId}@${result.parserVersion}`,text:structuredText,now,metadata:{
        version:1,fact,fields,structuredKind:fact.kind,appId:input.packageName,
        ...(input.appVersionName?{appVersion:input.appVersionName}:{}),
        ...(['content_view','content_feed','media_view'].includes(fact.kind)&&'pageKind' in fact&&fact.pageKind?{pageKind:fact.pageKind}:{}),
        ...(fact.kind==='content_view'&&fact.url?{url:fact.url}:{}),
        ...('occurredAt' in fact&&fact.occurredAt?{occurredAt:fact.occurredAt}:{}),
        parserId:result.parserId,parserVersion:result.parserVersion,confidence:result.confidence,
      }});
      if(promote&&result.confidence>=MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD&&structuredText){
        const row=db.prepare('SELECT title,content_text FROM items WHERE id=?').get(itemId) as {title:string;content_text:string}|undefined;
        if(row&&!row.content_text.includes(structuredText)){
          const content=[row.content_text,structuredText].filter(Boolean).join('\n');
          db.prepare('UPDATE items SET content_text=?,updated_at=? WHERE id=?').run(content,now,itemId);
          upsertItemFts(db,itemId,'capture',row.title,content);
          promoted=true;
        }
      }
    }else if(db.prepare("UPDATE item_outputs SET current=0,updated_at=? WHERE item_id=? AND kind='structured_fact' AND current=1").run(now,itemId).changes){
      recordSupersedeChange(db,itemId,now);
    }
    if(own)db.exec('COMMIT');
    return {structuredText,promoted};
  }catch(error){
    if(own&&db.isTransaction)db.exec('ROLLBACK');
    throw error;
  }
}
