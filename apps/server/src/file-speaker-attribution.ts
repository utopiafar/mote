import {fileSpeakerAttributionSchema} from '@mote/shared';
import type {z} from 'zod';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {VoiceprintService} from './voiceprints.js';

type FileSpeakerAttribution=z.infer<typeof fileSpeakerAttributionSchema>;

type ArtifactRow={id:string;kind:string;input:string|null;inputs:string|null};
/** An owner name belongs to the acoustic separation that produced its label.
 * Derived text containers (cleanup, semantic turns, corrections) may change while
 * the same diarization stays current; a new diarization must not inherit a name
 * that was confirmed against another acoustic result. */
async function acousticDiarization(store:Store,captureId:string,artifactId:string):Promise<string|undefined> {
  let frontier=[artifactId];
  const seen=new Set(frontier);
  for(let depth=0;depth<32&&frontier.length;depth++){
    const rows=await store.db.all<ArtifactRow>(`SELECT id,revision AS kind,metadata_json->>'inputArtifact' AS input,(metadata_json->'inputArtifacts')::text AS inputs
      FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND id=ANY($2)`,[captureId,frontier]);
    for(const row of rows)if(row.kind==='diarization')return row.id;
    const next:string[]=[];
    for(const row of rows){
      if(typeof row.input==='string')next.push(row.input);
      if(typeof row.inputs==='string')for(const value of JSON.parse(row.inputs) as unknown[])if(typeof value==='string')next.push(value);
    }
    frontier=[...new Set(next.filter(id=>!seen.has(id)))];
    for(const id of frontier)seen.add(id);
  }
  return undefined;
}

/** Owner confirmations belong to one acoustic result, never to a global label.
 * A derived view inherits a confirmation only while its lineage still points at
 * the same diarization artifact; editing text or regrouping turns keeps it, and
 * a new diarization drops it. Legacy artifacts without a diarization record keep
 * the original exact-artifact binding. */
export async function readFileSpeakerAttributions(store:Store,captureId:string,artifactId:string){
  const row=await store.db.get<{id:string;created_at:Date;json:string}>("SELECT id,created_at,metadata_json::text AS json FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision='speaker-names' AND current ORDER BY created_at DESC,id LIMIT 1",[captureId]);
  if(!row)return {};
  const data=JSON.parse(String(row.json)) as {confirmed?:unknown;names?:Record<string,string>;attributions?:Record<string,unknown>;inputArtifact?:unknown};
  if(data.confirmed!==true)return {};
  const owner=typeof data.inputArtifact==='string'?data.inputArtifact:undefined;
  if(!owner)return {};
  const targetRoot=await acousticDiarization(store,captureId,artifactId),ownerRoot=await acousticDiarization(store,captureId,owner);
  if(targetRoot&&ownerRoot){if(targetRoot!==ownerRoot)return {};}
  else if(owner!==artifactId)return {};
  return Object.fromEntries(Object.entries(data.names??{}).map(([label,name])=>[label,fileSpeakerAttributionSchema.parse(data.attributions?.[label]??{name,confirmedBy:'owner',confirmationId:String(row.id),confirmedAt:row.created_at.toISOString()})]));
}

/** Merge manual owner speaker confirmations with calibrated Central voiceprint
 * attributions (manual owner confirmations always take precedence). */
export async function readEffectiveSpeakerAttributions(
  store:Store,
  voiceprints:Pick<VoiceprintService,'getCallAttributions'>|undefined,
  captureId:string,
  artifactId:string,
):Promise<Record<string,FileSpeakerAttribution>> {
  const manual=await readFileSpeakerAttributions(store,captureId,artifactId);
  if(!voiceprints)return manual;
  const merged:Record<string,FileSpeakerAttribution>={...manual};
  const diarizationRoot=await acousticDiarization(store,captureId,artifactId);
  const attrs=await voiceprints.getCallAttributions(captureId,diarizationRoot??artifactId);
  const fallbackAttrs=attrs.length?attrs:await voiceprints.getCallAttributions(captureId);
  for(const attr of fallbackAttrs){
    if(merged[attr.speakerLabel])continue;
    merged[attr.speakerLabel]=fileSpeakerAttributionSchema.parse({
      name:attr.name,
      confirmedBy:'owner',
      confirmationId:attr.profileId,
      confirmedAt:new Date().toISOString(),
    });
  }
  return merged;
}
