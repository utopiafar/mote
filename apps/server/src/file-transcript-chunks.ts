import {invalidateRetiredFileEvidence} from './evidence-dependencies.js';
import {randomUUID} from 'node:crypto';
import type {Transcript,TranscriptionEvidence} from '@mote/shared';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {allocateSequence} from './pg-database.js';
import {writeChanges} from './pg-evidence.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {visibleCaptureSql} from './file-access.js';

type ChunkRow={id:string;text:string;start_ms:number|null;end_ms:number|null;metadata:string};

// The legacy BIGINT offsets order chunks by whole millisecond, then seq.
// Exact sub-millisecond intervals travel with the immutable chunk metadata,
// which participates in reuse identity and is preserved by text corrections.
export function fileChunkTimes(row:Pick<ChunkRow,'start_ms'|'end_ms'>,metadata:{startMs?:number;endMs?:number}){
  return {startMs:metadata.startMs??row.start_ms,endMs:metadata.endMs??row.end_ms};
}

function noticesBySegment(transcript:Transcript){
  const result=new Map<number,NonNullable<TranscriptionEvidence['notices']>>();
  const segments=transcript.segments;
  for(const notice of transcript.transcription?.notices??[]){
    // Keep the exact original interval even when the detector produced no text.
    // Give the neighbouring passages access to that gap without inserting words.
    let low=0,high=segments.length;
    while(low<high){const middle=(low+high)>>>1;if(segments[middle].startMs<notice.startMs)low=middle+1;else high=middle;}
    for(const index of [low-1,low]){
      if(index<0||index>=segments.length)continue;
      const notices=result.get(index);
      if(notices)notices.push(notice);else result.set(index,[notice]);
    }
  }
  return result;
}

/** Called in the artifact publication transaction. Reusing a chunk moves its
 * current container, not its immutable evidence; historical transcript JSON stays intact. */
export async function writeFileTranscriptChunks(store:Store,captureId:string,artifactId:string,transcript:Transcript,
  reuse:{kind:string}|{artifactId:string}){
  const db=store.db,correction='artifactId' in reuse;
  return db.transaction(async tx=>{
  if(!await tx.get(`SELECT 1 FROM items i JOIN item_outputs a ON a.item_id=i.id WHERE i.id=$1
      AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND a.id=$2 AND a.kind='file_artifact' AND a.current
      AND ${visibleCaptureSql(db)} FOR UPDATE OF i,a`,[captureId,artifactId]))throw new StoreError('File or artifact changed',409);
  const rows=await tx.all<ChunkRow>(`SELECT c.id,c.content_text AS text,c.start_offset AS start_ms,c.end_offset AS end_ms,
      coalesce((c.metadata_json->'metadata')::text,'{}') AS metadata FROM item_chunks c
    JOIN item_outputs a ON a.id=c.artifact_id AND a.item_id=c.item_id AND a.kind='file_artifact'
    WHERE c.item_id=$1 AND ${correction?'a.id':'a.revision'}=$2
    ORDER BY a.created_at DESC,c.start_offset NULLS FIRST,c.seq,c.id`,[captureId,correction?reuse.artifactId:reuse.kind]);
  if(correction&&rows.length!==transcript.segments.length)throw new StoreError('Transcript chunk layout changed',409);
  const identity=(text:string,start:number|null,end:number|null,metadata:string)=>sha256(canonicalRecipeJson([text,start,end,JSON.parse(metadata)]));
  const prior=new Map<string,string[]>();
  for(const row of rows){const key=identity(row.text,row.start_ms,row.end_ms,row.metadata);prior.set(key,[...(prior.get(key)??[]),row.id]);}
  const inserts:object[]=[],moves:object[]=[];
  const notices=noticesBySegment(transcript);
  const addedIds:string[]=[];
  for(const [ordinal,segment] of transcript.segments.entries()){
    const original=correction?rows[ordinal]:undefined;
    const {speaker,uncertain,overlap,documentLocation,imageLocation}=segment;
    const untimed=!correction&&(segment.untimed||reuse.kind==='text'||reuse.kind==='image-text');
    const start=original?original.start_ms:untimed?null:Math.floor(segment.startMs);
    const end=original?original.end_ms:untimed?null:Math.floor(segment.endMs);
    const exact=!untimed&&(start!==segment.startMs||end!==segment.endMs)?{startMs:segment.startMs,endMs:segment.endMs}:undefined;
    // A confirmed text edit cannot change location or speaker metadata.
    const transcription=!untimed&&transcript.transcription?{automatic:transcript.transcription.automatic,notices:notices.get(ordinal)}:undefined;
    const metadataObj=original?JSON.parse(original.metadata):{speaker,uncertain,overlap,documentLocation,imageLocation,transcription,...exact};
    const metadata=JSON.stringify(metadataObj);
    const existing=prior.get(identity(segment.text,start,end,metadata))?.shift();
    if(existing)moves.push({id:existing,seq:ordinal});
    else{
      const id=randomUUID();
      inserts.push({id,seq:ordinal,start_ms:start,end_ms:end,body:segment.text,metadata:metadataObj});
      addedIds.push(id);
    }
  }
  if(moves.length)await tx.run(`UPDATE item_chunks c SET seq=m.seq,
      metadata_json=c.metadata_json||jsonb_build_object('artifact_id',$2::text)
      FROM jsonb_to_recordset($1::jsonb) m(id text,seq int) WHERE c.id=m.id AND c.item_id=$3`,
      [JSON.stringify(moves),artifactId,captureId]);
  if(inserts.length){
    await tx.run(`INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json)
      SELECT id,$1,seq,start_ms,end_ms,body,jsonb_build_object('artifact_id',$2::text,'metadata',metadata)
      FROM jsonb_to_recordset($3::jsonb) r(id text,seq int,start_ms bigint,end_ms bigint,body text,metadata jsonb)`,
      [captureId,artifactId,JSON.stringify(inserts)]);
    const last=await allocateSequence(tx,'action_chunk_changes',addedIds.length);
    await tx.run(`INSERT INTO action_chunk_changes(seq,id) SELECT $1::bigint+n,id
      FROM unnest($2::text[]) WITH ORDINALITY r(id,n)`,[last-addedIds.length,addedIds]);
  }
  if(rows.length)await invalidateRetiredFileEvidence(store,captureId);
  if(moves.length||inserts.length)await writeChanges(tx,[captureId],'upsert');
  });
}
