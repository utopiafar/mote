import type {ContextReader,ContextRecord} from '@mote/agent';
import {
  isNonEmptyAmbientContext,
  parseCallRecordingFilename,
  type AmbientContext,
  type AmbientOwnerIdentity,
  type AmbientVoiceprintSpeaker,
} from '@mote/shared';
import {selectMatchedKnownPeople,type MatchedKnownPerson} from '@mote/shared/fingerprints';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {OwnerIdentityService} from './owner-identity.js';
import type {VoiceprintService} from './voiceprints.js';

export interface AmbientContextResolverOptions {
  readonly store:Pick<Store,'db'>;
  readonly ownerIdentity?:Pick<OwnerIdentityService,'attributionSnapshot'|'resolveCallContext'>&Partial<Pick<OwnerIdentityService,'get'>>;
  readonly voiceprints?:Pick<VoiceprintService,'getCallAttributions'>;
}

const MAX_CAPTURE_IDS=16;
const MAX_VOICEPRINT_SPEAKERS=32;

function splitMaterialRef(value:string):{id:string;revision?:string} {
  const raw=value.startsWith('material:')?value.slice('material:'.length):value;
  const at=raw.indexOf('@');
  if(at<0)return {id:raw};
  return {id:raw.slice(0,at),revision:raw.slice(at+1)};
}

/** Resolves dynamic read-time environment context (`ownerIdentity`,
 * `voiceprintSpeakers`, `callParticipantContext`) outside `MaterialStore`,
 * `EvidenceReader`, persistence, and stable input fingerprints. */
export class AmbientContextResolver {
  constructor(private readonly options:AmbientContextResolverOptions){}

  private async captureIdsForMaterial(materialIdOrRef:string,cache?:Map<string,string[]>):Promise<string[]> {
    if(cache?.has(materialIdOrRef))return cache.get(materialIdOrRef)!;
    const {id,revision}=splitMaterialRef(materialIdOrRef);
    let rows:{ref:string}[];
    if(revision!==undefined){
      rows=await this.options.store.db.all("SELECT target_id AS ref FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture' ORDER BY CAST(metadata_json->>'idx' AS INTEGER) LIMIT $3",[id,revision,MAX_CAPTURE_IDS]) as {ref:string}[];
    }else{
      rows=await this.options.store.db.all("SELECT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id='mh:'||$1 AND h.kind='material_head' AND h.current AND m.target_type='capture' ORDER BY CAST(m.metadata_json->>'idx' AS INTEGER) LIMIT $2",[id,MAX_CAPTURE_IDS]) as {ref:string}[];
    }
    const mapped=rows.map(row=>row.ref.startsWith('capture:')?row.ref.slice('capture:'.length):row.ref);
    cache?.set(materialIdOrRef,mapped);
    return mapped;
  }

  private async normalizeToCaptureId(id:string,cache?:Map<string,string>):Promise<string> {
    if(cache?.has(id))return cache.get(id)!;
    const row=await this.options.store.db.get('SELECT item_id AS capture_id FROM item_chunks WHERE id=$1',[id]) as {capture_id?:string}|undefined;
    const mapped=row?.capture_id??id;
    cache?.set(id,mapped);
    return mapped;
  }

  private async captureIdsForEvidence(evidenceId:string,caches?:{materials:Map<string,string[]>;chunks:Map<string,string>}):Promise<string[]> {
    const db=this.options.store.db;
    const anchor=await db.get<{material_id:string;revision:string}>(
      "SELECT item_id AS material_id,revision FROM material_state WHERE id='me:'||$1 AND kind='material_evidence' AND current",[evidenceId]);
    if(anchor){
      const ids:string[]=[];
      const deps=await db.all<{evidence_id:string}>(`SELECT target_id AS evidence_id FROM evidence_links
        WHERE owner_type='material_anchor' AND owner_id=$1 AND target_type='item' AND role='evidence' ORDER BY target_id`,[evidenceId]);
      for(const dep of deps)ids.push(await this.normalizeToCaptureId(dep.evidence_id,caches?.chunks));
      const ref=`${anchor.material_id}@${anchor.revision}`;
      for(const memberId of await this.captureIdsForMaterial(ref,caches?.materials))ids.push(memberId);
      return ids;
    }
    return [await this.normalizeToCaptureId(evidenceId,caches?.chunks)];
  }

  private resolveCallContextForTitle(title:string):AmbientContext['callParticipantContext'] {
    if(!title)return undefined;
    if(this.options.ownerIdentity)return this.options.ownerIdentity.resolveCallContext(title);
    const meta=parseCallRecordingFilename(title);
    if(!meta.isCallRecording)return undefined;
    return {
      isCallRecording:true,
      ...(meta.contactName?{contactName:meta.contactName}:{}),
      ...(meta.phoneNumber?{phoneNumber:meta.phoneNumber}:{}),
      isServiceNumber:meta.isServiceNumber,
      ownerAlwaysPresent:false,
    };
  }

  private async build(
    ownerIdentity:AmbientOwnerIdentity|undefined,
    captureIds:readonly string[],
    fallbackTitles?:readonly string[],
  ):Promise<AmbientContext|undefined> {
    let voiceprintSpeakers:AmbientContext['voiceprintSpeakers'];
    let callParticipantContext:AmbientContext['callParticipantContext'];
    const uniqueIds=[...new Set(captureIds)].slice(0,MAX_CAPTURE_IDS);

    if(uniqueIds.length&&this.options.voiceprints){
      const byLabel=new Map<string,AmbientVoiceprintSpeaker>();
      for(const captureId of uniqueIds){
        for(const attr of await this.options.voiceprints.getCallAttributions(captureId)){
          const existing=byLabel.get(attr.speakerLabel);
          if(!existing||attr.confidence>existing.confidence){
            byLabel.set(attr.speakerLabel,{
              speakerLabel:attr.speakerLabel,
              name:attr.name,
              role:attr.role,
              confidence:attr.confidence,
              matchBasis:attr.matchBasis,
            });
          }
        }
      }
      if(byLabel.size){
        voiceprintSpeakers=[...byLabel.values()]
          .sort((a,b)=>a.speakerLabel.localeCompare(b.speakerLabel))
          .slice(0,MAX_VOICEPRINT_SPEAKERS);
      }
    }

    if(uniqueIds.length){
      for(const captureId of uniqueIds){
        const row=await this.options.store.db.get("SELECT payload_json->>'windowTitle' AS title FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded",[captureId]) as {title?:string|null}|undefined;
        const title=typeof row?.title==='string'?row.title:'';
        const resolved=this.resolveCallContextForTitle(title);
        if(resolved){callParticipantContext=resolved;break;}
      }
    }

    if(!callParticipantContext&&fallbackTitles?.length){
      for(const title of fallbackTitles){
        const resolved=this.resolveCallContextForTitle(title);
        if(resolved){callParticipantContext=resolved;break;}
      }
    }

    const context:AmbientContext={
      ...(ownerIdentity?{ownerIdentity}:{}),
      ...(voiceprintSpeakers?.length?{voiceprintSpeakers}:{}),
      ...(callParticipantContext?{callParticipantContext}:{}),
    };
    return isNonEmptyAmbientContext(context)?context:undefined;
  }

  /** Resolve owner-level ambient context without capture-specific enrichments. */
  async resolveGlobal():Promise<AmbientContext|undefined> {
    return await this.build(this.options.ownerIdentity?.attributionSnapshot(),[]);
  }

  /** Resolve ambient context for explicit capture IDs (plus optional fallback titles). */
  async resolveForCaptures(captureIds:readonly string[],fallbackTitles?:readonly string[]):Promise<AmbientContext|undefined> {
    return await this.build(this.options.ownerIdentity?.attributionSnapshot(),captureIds,fallbackTitles);
  }

  /** Resolve ambient context for a Material ID or pinned `material:<id>@<rev>` ref. */
  async resolveForMaterial(materialIdOrRef:string,fallbackTitle?:string):Promise<AmbientContext|undefined> {
    return await this.build(
      this.options.ownerIdentity?.attributionSnapshot(),
      await this.captureIdsForMaterial(materialIdOrRef),
      fallbackTitle?[fallbackTitle]:undefined,
    );
  }

  /** Resolve ambient context for a single evidence ID (capture, chunk, or material anchor). */
  async resolveForEvidence(evidenceId:string,fallbackTitle?:string):Promise<AmbientContext|undefined> {
    return await this.build(
      this.options.ownerIdentity?.attributionSnapshot(),
      await this.captureIdsForEvidence(evidenceId),
      fallbackTitle?[fallbackTitle]:undefined,
    );
  }

  /** Return only `knownPeople` referenced by this evidence's call context,
   * voiceprint labels, title, or text so unrelated contact edits do not churn
   * unrelated extract -> review draft cache keys. */
  async resolveMatchedKnownPeople(
    evidenceId:string,
    ambient?:AmbientContext,
    text?:string,
    fallbackTitle?:string,
  ):Promise<MatchedKnownPerson[]> {
    const knownPeople=this.options.ownerIdentity?.get?.().knownPeople;
    if(!knownPeople?.length)return [];
    const titles:string[]=[];
    if(fallbackTitle)titles.push(fallbackTitle);
    const captureIds=[...new Set(await this.captureIdsForEvidence(evidenceId))].slice(0,MAX_CAPTURE_IDS);
    if(captureIds.length){
      for(const captureId of captureIds){
        const row=await this.options.store.db.get("SELECT payload_json->>'windowTitle' AS title FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded",[captureId]) as {title?:string|null}|undefined;
        if(typeof row?.title==='string'&&row.title)titles.push(row.title);
      }
    }
    const call=ambient?.callParticipantContext;
    const contactNames=[
      call?.contactName,
      call?.knownPersonName,
      ...(ambient?.voiceprintSpeakers??[]).filter(speaker=>speaker.role==='contact').map(speaker=>speaker.name),
    ];
    return selectMatchedKnownPeople(knownPeople,{
      contactNames,
      phoneNumbers:call?.phoneNumber?[call.phoneNumber]:[],
      titles,
      text,
    });
  }

  /** Resolve a per-ID map of ambient contexts sharing one `ownerIdentity` snapshot. */
  async resolveMapForEvidenceIds(evidenceIds:readonly string[]):Promise<Map<string,AmbientContext>> {
    const result=new Map<string,AmbientContext>();
    if(!evidenceIds.length)return result;
    const ownerIdentity=this.options.ownerIdentity?.attributionSnapshot();
    const byCaptureSet=new Map<string,AmbientContext|undefined>();
    const seen=new Set<string>();
    const caches={materials:new Map<string,string[]>(),chunks:new Map<string,string>()};
    for(const evidenceId of evidenceIds){
      if(seen.has(evidenceId))continue;
      seen.add(evidenceId);
      const captureIds=await this.captureIdsForEvidence(evidenceId,caches);
      const cacheKey=JSON.stringify(captureIds);
      let resolved:AmbientContext|undefined;
      if(byCaptureSet.has(cacheKey)){
        resolved=byCaptureSet.get(cacheKey);
      }else{
        resolved=await this.build(ownerIdentity,captureIds);
        byCaptureSet.set(cacheKey,resolved);
      }
      if(resolved)result.set(evidenceId,resolved);
    }
    return result;
  }
}

async function attachToRecords(records:ContextRecord[],resolver:AmbientContextResolver):Promise<ContextRecord[]> {
  if(!records.length)return records;
  const ambientById=await resolver.resolveMapForEvidenceIds(records.map(record=>record.id));
  if(!ambientById.size)return records;
  return records.map(record=>{
    const ambientContext=ambientById.get(record.id);
    return ambientContext?{...record,ambientContext}:record;
  });
}

/** Wraps a pure `ContextReader` so Agent tool receipts carry read-time
 * `ambientContext` as a side-channel field without polluting `EvidenceReader`,
 * `MaterialStore`, or persisted/fingerprinted `AttributionContext`. */
export function withAmbientContextReader(
  inner:ContextReader,
  getResolver:()=>AmbientContextResolver|undefined,
):ContextReader {
  const enrichRecords=async (records:ContextRecord[])=>{
    const resolver=getResolver();
    return resolver?await attachToRecords(records,resolver):records;
  };
  const enrichRecord=async (record:ContextRecord|undefined)=>{
    if(!record)return record;
    const resolver=getResolver();
    if(!resolver)return record;
    const ambientContext=await resolver.resolveForEvidence(record.id,typeof record.windowTitle==='string'?record.windowTitle:undefined);
    return ambientContext?{...record,ambientContext}:record;
  };
  return {
    ...inner,
    evidence:async args=>await enrichRecords(await inner.evidence(args)),
    search:async args=>{
      const raw=await inner.search(args);
      const retrieval=(raw as ContextRecord[]&{retrieval?:unknown}).retrieval;
      const enriched=await enrichRecords(raw);
      return retrieval!==undefined?Object.assign(enriched,{retrieval}):enriched;
    },
    timeline:async args=>{
      const page=await inner.timeline(args);
      return {...page,items:await enrichRecords(page.items)};
    },
    ...(inner.sourceItems?{sourceItems:async args=>{
      const page=await inner.sourceItems!(args);
      return {...page,items:await enrichRecords(page.items)};
    }}:{}),
    ...(inner.fileChunks?{fileChunks:async args=>await enrichRecords(await inner.fileChunks!(args))}:{}),
    ...(inner.sourceHistory?{sourceHistory:async args=>await enrichRecords(await inner.sourceHistory!(args))}:{}),
    ...(inner.readFileEvidence?{readFileEvidence:async args=>{
      const result=await inner.readFileEvidence!(args);
      return result.record?{...result,record:await enrichRecord(result.record)}:result;
    }}:{}),
    ...(inner.materialRead?{materialRead:async args=>{
      const page=await inner.materialRead!(args);
      const resolver=getResolver();
      if(!resolver)return page;
      const title=typeof page.material.title==='string'?page.material.title:undefined;
      const materialAmbient=await resolver.resolveForMaterial(page.material.ref,title);
      const material=materialAmbient?{...page.material,ambientContext:materialAmbient}:page.material;
      if(!page.sourceSpans?.length)return materialAmbient?{...page,material}:page;
      const ambientById=await resolver.resolveMapForEvidenceIds(page.sourceSpans.map(span=>span.record.id));
      const sourceSpans=page.sourceSpans.map(span=>{
        const ambientContext=ambientById.get(span.record.id);
        return ambientContext?{...span,record:{...span.record,ambientContext}}:span;
      });
      return {...page,material,sourceSpans};
    }}:{}),
    ...(inner.sourceContext?{sourceContext:async args=>{
      const page=await inner.sourceContext!(args);
      const ambientContext=await getResolver()?.resolveGlobal();
      return ambientContext?{...page,ambientContext}:page;
    }}:{}),
    ...(inner.memories?{memories:async args=>{
      const page=await inner.memories!(args);
      const resolver=getResolver();
      if(!resolver||(!page.evidence?.length&&!page.sourceSpans?.length))return page;
      const evidence=page.evidence?await attachToRecords(page.evidence,resolver):undefined;
      const sourceSpans=page.sourceSpans?.length?await (async ()=>{
        const ambientById=await resolver.resolveMapForEvidenceIds(page.sourceSpans!.map(span=>span.record.id));
        return page.sourceSpans!.map(span=>{
          const ambientContext=ambientById.get(span.record.id);
          return ambientContext?{...span,record:{...span.record,ambientContext}}:span;
        });
      })():undefined;
      return {...page,...(evidence?{evidence}:{}),...(sourceSpans?{sourceSpans}:{})};
    }}:{}),
  };
}
