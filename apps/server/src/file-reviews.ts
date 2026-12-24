import {asyncFilter} from './async-collections.js';
import {modelPrompt} from './model-prompt.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {transcriptSchema,type SourceItemRecord,type Transcript} from '@mote/shared';
import type {ContextRecord,QueryInput} from '@mote/agent';
import {FileStore} from './files.js';
import type {FileProcessing} from './file-processing.js';
import {StoreError} from './evidence-store.js';
import {writeFileTranscriptChunks} from './file-transcript-chunks.js';
import {invalidateRetiredFileEvidence} from './evidence-dependencies.js';
import {invalidateFileSummary} from './file-summary-lineage.js';
import {readDialogueCleanup} from './file-dialogue.js';
import {lockEvidence,writeChanges,recordActionChunkChangesForArtifacts} from './pg-evidence.js';

export async function latestFileTranscript(files:FileStore,id:string){
  await files.version(id);
  const row=await files.store.db.get("SELECT id,revision AS kind,metadata_json::text AS json FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND current=true AND revision IN ('corrected-dialogue','refined-dialogue','dialogue','transcript','text','image-text') ORDER BY CASE revision WHEN 'corrected-dialogue' THEN 0 WHEN 'refined-dialogue' THEN 1 WHEN 'dialogue' THEN 2 ELSE 3 END,created_at DESC,id DESC LIMIT 1",[id]) as {id:string;kind:string;json:string}|undefined;
  if(!row)throw new StoreError('File transcript is not ready',409);
  const data=JSON.parse(row.json);
  if(!data.transcript)throw new StoreError('File artifact requires a structured transcript before review',409);
  const cleanup=readDialogueCleanup(data);
  return {artifactId:row.id,kind:row.kind,transcript:transcriptSchema.parse(data.transcript),
    processingVersion:cleanup?.cleanup.processingVersion??(typeof data.inputProcessingVersion==='string'?data.inputProcessingVersion:undefined)};
}
const optionalNullish=<T extends z.ZodTypeAny>(schema:T)=>z.preprocess(value=>value===null?undefined:value,schema.optional());
const proposalInput=z.object({kind:z.enum(['calendar','terms']),after:z.string().datetime({offset:true}).optional(),before:z.string().datetime({offset:true}).optional(),offset:z.number().int().min(0).max(50000).default(0)}).strict();
const correction=z.object({chunkId:z.string().uuid(),start:optionalNullish(z.number().int().nonnegative()),end:optionalNullish(z.number().int().positive()),original:z.string().min(1).max(2000),replacement:z.string().min(1).max(2000),reason:z.string().max(2000)}).strict();
const matchSchema=z.object({calendarId:z.string().uuid().nullable(),confidence:z.enum(['low','medium','high']),reason:z.string().max(4000),alternatives:z.array(z.string().uuid()).max(10).default([])}).strict();
function structured(answer:string,citations:{id:string}[]){
  const value=JSON.parse(answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,''));
  if(value&&typeof value==='object'&&'citationIds' in value){const ids=new Set(citations.map(c=>c.id));if(!Array.isArray(value.citationIds)||new Set(value.citationIds).size!==ids.size||value.citationIds.some((id:unknown)=>!ids.has(String(id))))throw new StoreError('Model citation envelope does not match',502);delete value.citationIds;}
  return value;
}
export class FileReviews {
  constructor(readonly files:FileStore,private processing:Pick<FileProcessing,'analyze'>&{refreshSummaryReceipt(id:string):void|Promise<void>}){}
  async list(id:string){
    await this.files.version(id);
    const rows=await this.files.store.db.all<{id:string;capture_id:string;artifact_id:string;status:string;created_at:Date;metadata_json:{kind:string;json:string}}>(
      `SELECT id,item_id AS capture_id,revision AS artifact_id,content_text AS status,metadata_json,created_at
       FROM item_outputs WHERE kind='file_review' AND item_id=$1 ORDER BY created_at DESC,id DESC`,[id]);
    return {items:rows.map(({metadata_json,created_at,...row})=>({...row,created_at:created_at.toISOString(),kind:metadata_json.kind,...JSON.parse(metadata_json.json)}))};
  }
  private async locked<T>(id:string,write:()=>Promise<T>){
    const store=this.files.store;
    return await store.db.transaction(async tx=>{
      await lockEvidence(tx,['file:'+id]);
      const item=await tx.get('SELECT id FROM items WHERE id=$1 AND deleted_at IS NULL AND NOT privacy_excluded FOR UPDATE',[id]);
      if(!item||await this.files.readableFile(id)!==id)throw new StoreError('Review evidence changed',409);
      return await write();
    });
  }
  async propose(id:string,raw:unknown,assertAccess?:(ids:string[])=>void|Promise<void>){
    const input=proposalInput.parse(raw),snapshot=await latestFileTranscript(this.files,id),file=await this.files.detail(id),all=await this.files.chunks(id,input.offset,200);
    if(!all.length)throw new StoreError('No transcript chunks in this range',409);
    const texts=new Map<string,string>();
    for(const row of all)texts.set(row.id,await this.chunkText(row.id));
    const chunkInput=(r:typeof all[number])=>JSON.stringify({chunkId:r.id,text:texts.get(r.id),fileEvidence:r.fileEvidence});
    const records:ContextRecord[]=all.map(r=>({...r,ocrText:chunkInput(r)}));
    let calendar:SourceItemRecord[]=[];let prompt:string;
    if(input.kind==='calendar'){
      const observed=file.item.metadata?.file?.createdAt??file.item.modifiedAt??file.item.observedAt;
      const after=input.after??new Date(Date.parse(observed)-7*86400000).toISOString(),before=input.before??new Date(Date.parse(observed)+7*86400000).toISOString();
      if(Date.parse(before)<=Date.parse(after)||Date.parse(before)-Date.parse(after)>31*86400000)throw new StoreError('Calendar candidate range must be at most 31 days');
      const candidates=await this.files.sources.listItems({kind:'calendar',after,before,limit:200});calendar=candidates.items;
      records.push(...await this.files.store.evidence(calendar.map(e=>e.captureId)));
      records.push({...(await this.files.store.evidence([id]))[0],ocrText:JSON.stringify({title:file.item.title,sourceId:file.sourceId,metadata:file.item.metadata,modifiedAt:file.item.modifiedAt,observedAt:file.item.observedAt,calendarRange:{after,before,truncated:!!candidates.nextCursor}})});
      prompt=modelPrompt('fileCalendarReview');
    }else prompt=modelPrompt('fileTermReview');
    const allowed=new Set(records.map(r=>r.id));
    const parseReviewPayload=(result:{answer:string;citations:{id:string}[]})=>{
      const cited=new Set(result.citations.map(c=>c.id));
      if([...cited].some(x=>!allowed.has(x)))throw new StoreError('Review cites unavailable evidence',502);
      if(input.kind==='calendar'){
        const payload:any=matchSchema.parse(structured(result.answer,result.citations));
        const known=new Set(calendar.map(e=>e.captureId));
        if((payload.calendarId&&!known.has(payload.calendarId))||payload.alternatives.some((x:string)=>!known.has(x)))throw new StoreError('Unknown calendar candidate',502);
        if(payload.calendarId&&(!cited.has(payload.calendarId)||!all.some(r=>cited.has(r.id))))throw new StoreError('Calendar match requires both recording and calendar evidence',502);
        payload.calendar=calendar.filter(e=>e.captureId===payload.calendarId||payload.alternatives.includes(e.captureId));
        return payload;
      }
      const parsed=z.object({suggestions:z.array(correction).max(50)}).strict().parse(structured(result.answer,result.citations));
      return {suggestions:parsed.suggestions.map(s=>{
        const text=texts.get(s.chunkId)??'',first=text.indexOf(s.original),unique=first>=0&&text.indexOf(s.original,first+1)<0;
        let start:number,end:number;
        if(s.start===undefined&&s.end===undefined){
          start=unique?first:-1;end=start>=0?start+s.original.length:-1;
        }else if(s.start!==undefined){
          const candidateEnd=s.end??s.start+s.original.length;
          if(candidateEnd-s.start!==s.original.length)throw new StoreError('Correction does not match its exact cited text',502);
          if(text.slice(s.start,candidateEnd)===s.original){start=s.start;end=candidateEnd;}
          else if(unique){start=first;end=first+s.original.length;}
          else{start=-1;end=-1;}
        }else{
          throw new StoreError('Correction does not match its exact cited text',502);
        }
        if(start<0||end<=start||!all.some(r=>r.id===s.chunkId)||!cited.has(s.chunkId)||text.slice(start,end)!==s.original)throw new StoreError('Correction does not match its exact cited text',502);
        return {...s,start,end,id:randomUUID()};
      })};
    };
    const validateOutput:NonNullable<QueryInput['validateOutput']>=candidate=>{
      try{parseReviewPayload(candidate);return undefined;}
      catch(error){
        const detail=error instanceof StoreError?error.message:error instanceof z.ZodError?error.issues.slice(0,3).map(issue=>`${issue.path.join('.')||'root'}: ${issue.code}`).join('; '):'Invalid JSON object';
        return {code:`file_${input.kind}_review_invalid`,feedback:input.kind==='calendar'
          ?`${detail}. Return answer as JSON {"calendarId":"UUID or null","confidence":"low|medium|high","reason":"...","alternatives":[]} using only listed calendar IDs, and include both recording and calendar IDs in outer citationIds when calendarId is non-null.`
          :`${detail}. Return answer as JSON {"suggestions":[{"chunkId":"UUID","original":"exact substring","replacement":"...","reason":"..."}]}. Omit start/end unless original repeats in that chunk, and cite every referenced chunkId in outer citationIds.`};
      }
    };
    const evidenceIds=[id,...calendar.map(e=>e.captureId)];
    const assertInputs=async ()=>{
      await assertAccess?.(evidenceIds);
      const current=await this.files.store.currentEvidenceIds(evidenceIds);
      if(await this.files.readableFile(id)!==id||evidenceIds.some(key=>!current.has(key)))throw new StoreError('Review evidence changed',409);
      for(const sourceId of new Set([file.sourceId,...calendar.map(e=>e.sourceId)])){
        const source=await this.files.sources.getSource(sourceId);
        if(!source.enabled||source.retention==='reference')throw new StoreError('Review source is unavailable',403);
      }
      const chunks=await this.files.chunks(id,input.offset,200);
      if((await latestFileTranscript(this.files,id)).artifactId!==snapshot.artifactId||chunks.length!==all.length||
        chunks.some((chunk,i)=>chunkInput(chunk)!==records[i].ocrText||chunk.ocrText!==all[i].ocrText))throw new StoreError('Transcript changed during review',409);
    };
    await assertInputs();
    const result=await this.processing.analyze(id,records,prompt,{validateOutput,responseMode:'other',evidenceIds});
    return await this.locked(id,async()=>{
    await assertInputs();
    const payload=parseReviewPayload(result);
    const value={...payload,citations:result.citations.map(c=>c.id),scope:{offset:input.offset,count:all.length,nextOffset:all.length===200?input.offset+200:null}},reviewId=randomUUID(),json=JSON.stringify(value);
    const nowIso=new Date().toISOString();
    await this.files.store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_review',$3,'proposed',$4,true,$5,$6)",[reviewId,id,snapshot.artifactId,JSON.stringify({kind:input.kind,json}),nowIso,nowIso]);
    return {id:reviewId,status:'proposed',...value};
    });
  }
  private async chunkText(id:string){return String((await this.files.store.db.get("SELECT content_text AS text FROM item_chunks WHERE id=$1 AND artifact_id IS NOT NULL",[id]))?.text??'');}
  async confirm(id:string,reviewId:string,raw:unknown){
    return await this.locked(id,async()=>{
    const input=z.object({action:z.enum(['accept','reject']),selected:z.array(z.string().uuid()).max(50).default([]),replacements:z.record(z.string().uuid(),z.string().min(1).max(2000)).default({})}).strict().parse(raw);
    const db=this.files.store.db,rawRow=await db.get("SELECT id,item_id AS capture_id,revision AS artifact_id,content_text AS status,metadata_json::text FROM item_outputs WHERE id=$1 AND item_id=$2 AND kind='file_review' FOR UPDATE",[reviewId,id]) as {status:string;artifact_id:string;metadata_json:string}|undefined;
    const meta=rawRow?JSON.parse(rawRow.metadata_json):undefined;
    const row=rawRow?{...rawRow,kind:meta.kind,json:meta.json}:undefined;
    if(!row||row.status!=='proposed')throw new StoreError('Review is no longer pending',409);
    if(input.action==='reject'){await db.run("UPDATE item_outputs SET content_text='rejected' WHERE id=$1 AND kind='file_review'",[reviewId]);return {status:'rejected'};}
    const current=await latestFileTranscript(this.files,id);if(current.artifactId!==row.artifact_id)throw new StoreError('Transcript changed; generate a new review',409);
    const proposal=JSON.parse(row.json);let kind:string,payload:any,transcript:Transcript|undefined;
    if(row.kind==='calendar'){
      if(!proposal.calendarId)throw new StoreError('No calendar match was proposed',409);
      const event=(await this.files.store.evidence([proposal.calendarId]))[0],p=event?.provenance;
      if(!p||p.deleted||(await this.files.sources.getItem(p.sourceId,p.externalId))?.captureId!==event.id)throw new StoreError('Calendar evidence changed',409);
      kind='calendar-link';payload={calendarId:event.id,title:event.windowTitle,calendar:p.calendar,confirmed:true,reviewId};
    }else{
      const known=new Set(proposal.suggestions.map((s:any)=>s.id));if(!input.selected.length||input.selected.some(x=>!known.has(x))||Object.keys(input.replacements).some(x=>!input.selected.includes(x)))throw new StoreError('Select known corrections to confirm');
      const chunks=await db.all("SELECT id,content_text AS text FROM item_chunks WHERE artifact_id=$1 ORDER BY start_offset,seq,id",[current.artifactId]) as {id:string;text:string}[];
      if(chunks.length!==current.transcript.segments.length)throw new StoreError('Transcript chunk layout changed',409);
      transcript=structuredClone(current.transcript);
      for(const [index,chunk] of chunks.entries()){
        const changes=proposal.suggestions.filter((s:any)=>input.selected.includes(s.id)&&s.chunkId===chunk.id).sort((a:any,b:any)=>b.start-a.start);let right=chunk.text.length,text=chunk.text;
        for(const change of changes){if(change.end>right||chunk.text.slice(change.start,change.end)!==change.original)throw new StoreError('Overlapping or stale corrections',409);text=text.slice(0,change.start)+(input.replacements[change.id]??change.replacement)+text.slice(change.end);right=change.start;}
        transcript.segments[index].text=text;
        if(text!==chunk.text)delete transcript.segments[index].words;
      }
      delete transcript.uncorrected;transcript=transcriptSchema.parse(transcript);kind='corrected-dialogue';payload={transcript,confirmed:true,inputArtifact:current.artifactId,inputProcessingVersion:current.processingVersion,reviewId,accepted:input.selected,replacements:input.replacements};
    }
    return await this.publish(id,current,kind,payload,transcript,reviewId);
    });
  }
  async correct(id:string,raw:unknown,onCaptureHotword?:(entry:{term:string;alias?:string})=>void|Promise<void>){
    return await this.locked(id,async()=>{
    const input=z.object({artifactId:z.string().uuid(),chunkId:z.string().uuid(),originalText:z.string().min(1).max(8000),correctedText:z.string().min(1).max(8000),captureHotword:z.object({term:z.string().trim().min(2).max(48),alias:z.string().trim().min(2).max(48).optional()}).strict().optional()}).strict().parse(raw);
    const current=await latestFileTranscript(this.files,id);
    if(current.artifactId!==input.artifactId)throw new StoreError('Transcript changed; reload before correcting',409);
    const chunks=await this.files.store.db.all("SELECT id,content_text AS text FROM item_chunks WHERE item_id=$1 AND artifact_id=$2 ORDER BY start_offset,seq,id",[id,input.artifactId]) as {id:string;text:string}[];
    const index=chunks.findIndex(chunk=>chunk.id===input.chunkId);
    if(index<0||chunks.length!==current.transcript.segments.length||chunks[index].text!==input.originalText)throw new StoreError('Transcript segment changed or does not belong to this file',409);
    if(input.originalText===input.correctedText)return {status:'unchanged',artifactId:current.artifactId};
    const transcript=structuredClone(current.transcript);
    transcript.segments[index].text=input.correctedText;delete transcript.segments[index].words;delete transcript.uncorrected;
    const published=await this.publish(id,current,'corrected-dialogue',{transcript:transcriptSchema.parse(transcript),confirmed:true,inputArtifact:current.artifactId,inputProcessingVersion:current.processingVersion,correction:{kind:'manual',chunkId:input.chunkId,originalText:input.originalText,correctedText:input.correctedText}},transcript);
    if(input.captureHotword&&onCaptureHotword){
      const entry=input.captureHotword;
      await this.files.store.db.transaction(async tx=>{tx.afterCommit(async()=>{try{await onCaptureHotword(entry);}catch{/* A committed correction remains valid. */}});});
    }
    return published;
    });
  }
  private async publish(id:string,current:Awaited<ReturnType<typeof latestFileTranscript>>,kind:string,payload:unknown,transcript?:Transcript,reviewId?:string){
    const db=this.files.store.db;
    const json=JSON.stringify(payload);const artifactId=randomUUID();
    const priorChunks=transcript?(await db.all("SELECT id FROM item_chunks WHERE artifact_id=$1",[current.artifactId])).map(row=>String(row.id)):[];
    await db.transaction(async tx=>{
      const nowIso=new Date().toISOString();
      const retired=(await db.all("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision=$2 AND current=true",[id,kind]) as {id:string}[]).map(r=>r.id);
      await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision=$2",[id,kind]);
      if(retired.length)await recordActionChunkChangesForArtifacts(tx,retired);
      await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact',$3,'user-confirmed',$4,true,$5,$6)",[artifactId,id,kind,json,nowIso,nowIso]);
      await writeChanges(tx,[id],'upsert');
      if(transcript)await writeFileTranscriptChunks(this.files.store,id,artifactId,transcript,{artifactId:current.artifactId});
      if(reviewId)await db.run("UPDATE item_outputs SET content_text='accepted' WHERE id=$1 AND kind='file_review'",[reviewId]);
      if(transcript){
        await invalidateFileSummary(this.files.store,id);
        // A text correction retains the same speaker intervals and confirmed identities.
        const attributions=await this.files.speakerAttributions(id,current.artifactId);
        if(Object.keys(attributions).length){
          await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision='speaker-names'",[id]);
          const names=Object.fromEntries(Object.entries(attributions).map(([label,attribution])=>[label,attribution.name]));
          const speakerJson=JSON.stringify({names,attributions,confirmed:true,inputArtifact:artifactId});
          await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact','speaker-names','user-confirmed',$3,true,$4,$5)",[randomUUID(),id,speakerJson,nowIso,nowIso]);
        }
        await db.run("UPDATE item_outputs SET content_text='stale' WHERE item_id=$1 AND kind='file_review' AND content_text='proposed'",[id]);
        await invalidateRetiredFileEvidence(this.files.store,id);
        await this.files.store.invalidateConversationAnswers(await asyncFilter(priorChunks,async chunkId=>(await db.get("SELECT artifact_id AS artifact_id FROM item_chunks WHERE id=$1",[chunkId]))?.artifact_id!==artifactId));
      }
      await writeChanges(tx,[id],'supersede');
      if(transcript)tx.afterCommit(async()=>{await this.processing.refreshSummaryReceipt(id);});
    });
    return {status:'accepted',artifactId};
  }
  async nameSpeakers(id:string,raw:unknown){
    return await this.locked(id,async()=>{
    const input=z.object({artifactId:z.string().uuid(),names:z.record(z.string().regex(/^SPEAKER_[0-9]{1,5}$/),z.string().trim().min(1).max(100))}).strict().parse(raw);
    const current=await latestFileTranscript(this.files,id);if(current.artifactId!==input.artifactId)throw new StoreError('Transcript changed',409);
    const known=new Set(current.transcript.segments.map(s=>s.speaker));if(Object.keys(input.names).length>16||Object.keys(input.names).some(s=>!known.has(s)))throw new StoreError('Unknown speaker label');
    const db=this.files.store.db,previous=await this.files.speakerAttributions(id,current.artifactId),confirmationId=randomUUID(),confirmedAt=new Date().toISOString();
    const changed=[...new Set([...Object.keys(previous),...Object.keys(input.names)])].filter(label=>previous[label]?.name!==input.names[label]);
    if(!changed.length)return {saved:true};
    const attributions=Object.fromEntries(Object.entries(input.names).map(([label,name])=>[label,previous[label]?.name===name?previous[label]:{name,confirmedBy:'owner',confirmationId,confirmedAt}]));
    const json=JSON.stringify({names:input.names,attributions,confirmed:true,inputArtifact:current.artifactId});
    await db.transaction(async tx=>{
      await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision='speaker-names'",[id]);
      await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact','speaker-names','user-confirmed',$3,true,$4,$5)",[confirmationId,id,json,confirmedAt,confirmedAt]);
      await writeChanges(tx,[id],'upsert');
      await invalidateFileSummary(this.files.store,id);
      const affected=await db.all("SELECT id FROM item_chunks WHERE artifact_id=$1 AND metadata_json#>>'{metadata,speaker}'=ANY($2::text[])",[current.artifactId,changed]);
      const chunkIds=affected.map(chunk=>String(chunk.id));
      for(const chunkId of chunkIds)await this.files.store.invalidateMemoryEvidence(chunkId);
      await writeChanges(tx,chunkIds,'supersede');
      tx.afterCommit(async()=>{await this.processing.refreshSummaryReceipt(id);});
    });
    return {saved:true};
    });
  }
}
