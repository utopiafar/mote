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

  private async captureIdsForMaterial(materialIdOrRef:string):Promise<string[]> {
    const {id,revision}=splitMaterialRef(materialIdOrRef);
    let rows:{ref:string}[];
    if(revision!==undefined){
      rows=await this.options.store.db.all("SELECT target_id AS ref FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture' ORDER BY CAST(metadata_json->>'idx' AS INTEGER) LIMIT $3",[id,revision,MAX_CAPTURE_IDS]) as {ref:string}[];
    }else{
      rows=await this.options.store.db.all("SELECT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id='mh:'||$1 AND h.kind='material_head' AND h.current AND m.target_type='capture' ORDER BY CAST(m.metadata_json->>'idx' AS INTEGER) LIMIT $2",[id,MAX_CAPTURE_IDS]) as {ref:string}[];
    }
    return rows.map(row=>row.ref.startsWith('capture:')?row.ref.slice('capture:'.length):row.ref);
  }

  private async captureIdsByEvidence(ids:readonly string[]){
    // Pinned revision members are shared across transcript segments. Resolve
    // their order once per revision, after each anchor's own ordered inputs.
    const rows=await this.options.store.db.all<{id:string;dependencies:string[];members:string[]|null}>(`
      WITH requested AS MATERIALIZED (
        SELECT w.id,m.item_id||'@'||m.revision AS pin FROM unnest($1::text[]) w(id)
        LEFT JOIN material_state m ON m.id='me:'||w.id AND m.kind='material_evidence' AND m.current
      ), membership AS MATERIALIZED (
        SELECT pin,ARRAY(SELECT l.target_id FROM evidence_links l
          WHERE l.owner_type='material_rev' AND l.owner_id=p.pin AND l.target_type='capture'
          ORDER BY (l.metadata_json->>'idx')::int LIMIT $2) AS members
        FROM (SELECT DISTINCT pin FROM requested WHERE pin IS NOT NULL) p
      )
      SELECT r.id,CASE WHEN r.pin IS NULL THEN ARRAY[coalesce(c.item_id,r.id)] ELSE
        ARRAY(SELECT coalesce(k.item_id,d.target_id) FROM evidence_links d
          LEFT JOIN item_chunks k ON k.id=d.target_id
          WHERE d.owner_type='material_anchor' AND d.owner_id=r.id AND d.target_type='item'
            AND d.role='evidence' ORDER BY d.target_id) END AS dependencies,m.members
      FROM requested r LEFT JOIN item_chunks c ON r.pin IS NULL AND c.id=r.id
      LEFT JOIN membership m ON m.pin=r.pin`,[ids,MAX_CAPTURE_IDS]);
    const result=new Map<string,string[]>();
    for(const {id,dependencies,members} of rows){
      for(const ref of members??[])dependencies.push(ref.startsWith('capture:')?ref.slice('capture:'.length):ref);
      result.set(id,dependencies);
    }
    return result;
  }

  private async captureIdsForEvidence(id:string){
    return (await this.captureIdsByEvidence([id])).get(id)!;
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
    const ids=[...new Set(evidenceIds)];
    const byId=await this.captureIdsByEvidence(ids);
    for(const evidenceId of ids){
      const captureIds=byId.get(evidenceId)!;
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
