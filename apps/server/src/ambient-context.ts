import type {StatementSync} from 'node:sqlite';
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
  private captureTitleStmt?:StatementSync;
  private materialCurrentMembersStmt?:StatementSync;
  private materialRevisionMembersStmt?:StatementSync;
  private anchorMaterialStmt?:StatementSync;
  private anchorDepsStmt?:StatementSync;
  private chunkParentStmt?:StatementSync;
  private readonly tablePresence=new Map<string,boolean>();

  constructor(private readonly options:AmbientContextResolverOptions){}

  private hasTable(name:string):boolean {
    const cached=this.tablePresence.get(name);
    if(cached)return true;
    const present=Boolean(this.options.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if(present)this.tablePresence.set(name,true);
    return present;
  }

  private captureIdsForMaterial(materialIdOrRef:string,cache?:Map<string,string[]>):string[] {
    if(cache?.has(materialIdOrRef))return cache.get(materialIdOrRef)!;
    if(!this.hasTable('evidence_links'))return [];
    const {id,revision}=splitMaterialRef(materialIdOrRef);
    let rows:{ref:string}[];
    if(revision!==undefined){
      rows=(this.materialRevisionMembersStmt??=this.options.store.db.prepare(
        "SELECT target_id AS ref FROM evidence_links WHERE owner_type='material_rev' AND owner_id=?||'@'||? AND target_type='capture' ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER) LIMIT ?",
      )).all(id,revision,MAX_CAPTURE_IDS) as {ref:string}[];
    }else{
      if(!this.hasTable('material_state'))return [];
      rows=(this.materialCurrentMembersStmt??=this.options.store.db.prepare(
        "SELECT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id='mh:'||? AND h.kind='material_head' AND m.target_type='capture' ORDER BY CAST(json_extract(m.metadata_json,'$.idx') AS INTEGER) LIMIT ?",
      )).all(id,MAX_CAPTURE_IDS) as {ref:string}[];
    }
    const mapped=rows.map(row=>row.ref.startsWith('capture:')?row.ref.slice('capture:'.length):row.ref);
    cache?.set(materialIdOrRef,mapped);
    return mapped;
  }

  private normalizeToCaptureId(id:string,cache?:Map<string,string>):string {
    if(cache?.has(id))return cache.get(id)!;
    if(!this.hasTable('item_chunks'))return id;
    const row=(this.chunkParentStmt??=this.options.store.db.prepare(
      'SELECT item_id AS capture_id FROM item_chunks WHERE id=?',
    )).get(id) as {capture_id?:string}|undefined;
    const mapped=row?.capture_id??id;
    cache?.set(id,mapped);
    return mapped;
  }

  private captureIdsForEvidence(evidenceId:string,caches?:{materials:Map<string,string[]>;chunks:Map<string,string>}):string[] {
    if(this.hasTable('material_state')){
      const anchor=(this.anchorMaterialStmt??=this.options.store.db.prepare(
        "SELECT item_id AS material_id,revision FROM material_state WHERE id='me:'||? AND kind='material_evidence'",
      )).get(evidenceId) as {material_id?:string;revision?:string}|undefined;
      if(anchor?.material_id){
        const ids:string[]=[];
        if(this.hasTable('evidence_links')){
          const deps=(this.anchorDepsStmt??=this.options.store.db.prepare(
            "SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND owner_id=? AND target_type='item' AND role='evidence'",
          )).all(evidenceId) as {evidence_id:string}[];
          for(const dep of deps)ids.push(this.normalizeToCaptureId(dep.evidence_id,caches?.chunks));
        }
        const ref=anchor.revision?`${anchor.material_id}@${anchor.revision}`:anchor.material_id;
        for(const memberId of this.captureIdsForMaterial(ref,caches?.materials))ids.push(memberId);
        return ids;
      }
    }
    return [this.normalizeToCaptureId(evidenceId,caches?.chunks)];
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

  private build(
    ownerIdentity:AmbientOwnerIdentity|undefined,
    captureIds:readonly string[],
    fallbackTitles?:readonly string[],
  ):AmbientContext|undefined {
    let voiceprintSpeakers:AmbientContext['voiceprintSpeakers'];
    let callParticipantContext:AmbientContext['callParticipantContext'];
    const uniqueIds=[...new Set(captureIds)].slice(0,MAX_CAPTURE_IDS);

    if(uniqueIds.length&&this.options.voiceprints){
      const byLabel=new Map<string,AmbientVoiceprintSpeaker>();
      for(const captureId of uniqueIds){
        for(const attr of this.options.voiceprints.getCallAttributions(captureId)){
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

    if(uniqueIds.length&&this.hasTable('items')){
      const titleStmt=(this.captureTitleStmt??=this.options.store.db.prepare(
        "SELECT json_extract(payload_json,'$.windowTitle') AS title FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL",
      ));
      for(const captureId of uniqueIds){
        const row=titleStmt.get(captureId) as {title?:string|null}|undefined;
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
  resolveGlobal():AmbientContext|undefined {
    return this.build(this.options.ownerIdentity?.attributionSnapshot(),[]);
  }

  /** Resolve ambient context for explicit capture IDs (plus optional fallback titles). */
  resolveForCaptures(captureIds:readonly string[],fallbackTitles?:readonly string[]):AmbientContext|undefined {
    return this.build(this.options.ownerIdentity?.attributionSnapshot(),captureIds,fallbackTitles);
  }

  /** Resolve ambient context for a Material ID or pinned `material:<id>@<rev>` ref. */
  resolveForMaterial(materialIdOrRef:string,fallbackTitle?:string):AmbientContext|undefined {
    return this.build(
      this.options.ownerIdentity?.attributionSnapshot(),
      this.captureIdsForMaterial(materialIdOrRef),
      fallbackTitle?[fallbackTitle]:undefined,
    );
  }

  /** Resolve ambient context for a single evidence ID (capture, chunk, or material anchor). */
  resolveForEvidence(evidenceId:string,fallbackTitle?:string):AmbientContext|undefined {
    return this.build(
      this.options.ownerIdentity?.attributionSnapshot(),
      this.captureIdsForEvidence(evidenceId),
      fallbackTitle?[fallbackTitle]:undefined,
    );
  }

  /** Return only `knownPeople` referenced by this evidence's call context,
   * voiceprint labels, title, or text so unrelated contact edits do not churn
   * unrelated extract -> review draft cache keys. */
  resolveMatchedKnownPeople(
    evidenceId:string,
    ambient?:AmbientContext,
    text?:string,
    fallbackTitle?:string,
  ):MatchedKnownPerson[] {
    const knownPeople=this.options.ownerIdentity?.get?.().knownPeople;
    if(!knownPeople?.length)return [];
    const titles:string[]=[];
    if(fallbackTitle)titles.push(fallbackTitle);
    const captureIds=[...new Set(this.captureIdsForEvidence(evidenceId))].slice(0,MAX_CAPTURE_IDS);
    if(captureIds.length&&this.hasTable('items')){
      const titleStmt=(this.captureTitleStmt??=this.options.store.db.prepare(
        "SELECT json_extract(payload_json,'$.windowTitle') AS title FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL",
      ));
      for(const captureId of captureIds){
        const row=titleStmt.get(captureId) as {title?:string|null}|undefined;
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
  resolveMapForEvidenceIds(evidenceIds:readonly string[]):Map<string,AmbientContext> {
    const result=new Map<string,AmbientContext>();
    if(!evidenceIds.length)return result;
    const ownerIdentity=this.options.ownerIdentity?.attributionSnapshot();
    const byCaptureSet=new Map<string,AmbientContext|undefined>();
    const seen=new Set<string>();
    const caches={materials:new Map<string,string[]>(),chunks:new Map<string,string>()};
    for(const evidenceId of evidenceIds){
      if(seen.has(evidenceId))continue;
      seen.add(evidenceId);
      const captureIds=this.captureIdsForEvidence(evidenceId,caches);
      const cacheKey=JSON.stringify(captureIds);
      let resolved:AmbientContext|undefined;
      if(byCaptureSet.has(cacheKey)){
        resolved=byCaptureSet.get(cacheKey);
      }else{
        resolved=this.build(ownerIdentity,captureIds);
        byCaptureSet.set(cacheKey,resolved);
      }
      if(resolved)result.set(evidenceId,resolved);
    }
    return result;
  }
}

function attachToRecords(records:ContextRecord[],resolver:AmbientContextResolver):ContextRecord[] {
  if(!records.length)return records;
  const ambientById=resolver.resolveMapForEvidenceIds(records.map(record=>record.id));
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
  const enrichRecords=(records:ContextRecord[])=>{
    const resolver=getResolver();
    return resolver?attachToRecords(records,resolver):records;
  };
  const enrichRecord=(record:ContextRecord|undefined)=>{
    if(!record)return record;
    const resolver=getResolver();
    if(!resolver)return record;
    const ambientContext=resolver.resolveForEvidence(record.id,typeof record.windowTitle==='string'?record.windowTitle:undefined);
    return ambientContext?{...record,ambientContext}:record;
  };
  return {
    ...inner,
    evidence:async args=>enrichRecords(await inner.evidence(args)),
    search:async args=>{
      const raw=await inner.search(args);
      const retrieval=(raw as ContextRecord[]&{retrieval?:unknown}).retrieval;
      const enriched=enrichRecords(raw);
      return retrieval!==undefined?Object.assign(enriched,{retrieval}):enriched;
    },
    timeline:async args=>{
      const page=await inner.timeline(args);
      return {...page,items:enrichRecords(page.items)};
    },
    ...(inner.sourceItems?{sourceItems:async args=>{
      const page=await inner.sourceItems!(args);
      return {...page,items:enrichRecords(page.items)};
    }}:{}),
    ...(inner.fileChunks?{fileChunks:async args=>enrichRecords(await inner.fileChunks!(args))}:{}),
    ...(inner.sourceHistory?{sourceHistory:async args=>enrichRecords(await inner.sourceHistory!(args))}:{}),
    ...(inner.readFileEvidence?{readFileEvidence:async args=>{
      const result=await inner.readFileEvidence!(args);
      return result.record?{...result,record:enrichRecord(result.record)}:result;
    }}:{}),
    ...(inner.materialRead?{materialRead:async args=>{
      const page=await inner.materialRead!(args);
      const resolver=getResolver();
      if(!resolver)return page;
      const title=typeof page.material.title==='string'?page.material.title:undefined;
      const materialAmbient=resolver.resolveForMaterial(page.material.ref,title);
      const material=materialAmbient?{...page.material,ambientContext:materialAmbient}:page.material;
      if(!page.sourceSpans?.length)return materialAmbient?{...page,material}:page;
      const ambientById=resolver.resolveMapForEvidenceIds(page.sourceSpans.map(span=>span.record.id));
      const sourceSpans=page.sourceSpans.map(span=>{
        const ambientContext=ambientById.get(span.record.id);
        return ambientContext?{...span,record:{...span.record,ambientContext}}:span;
      });
      return {...page,material,sourceSpans};
    }}:{}),
    ...(inner.sourceContext?{sourceContext:async args=>{
      const page=await inner.sourceContext!(args);
      const ambientContext=getResolver()?.resolveGlobal();
      return ambientContext?{...page,ambientContext}:page;
    }}:{}),
    ...(inner.memories?{memories:async args=>{
      const page=await inner.memories!(args);
      const resolver=getResolver();
      if(!resolver||(!page.evidence?.length&&!page.sourceSpans?.length))return page;
      const evidence=page.evidence?attachToRecords(page.evidence,resolver):undefined;
      const sourceSpans=page.sourceSpans?.length?(()=>{
        const ambientById=resolver.resolveMapForEvidenceIds(page.sourceSpans!.map(span=>span.record.id));
        return page.sourceSpans!.map(span=>{
          const ambientContext=ambientById.get(span.record.id);
          return ambientContext?{...span,record:{...span.record,ambientContext}}:span;
        });
      })():undefined;
      return {...page,...(evidence?{evidence}:{}),...(sourceSpans?{sourceSpans}:{})};
    }}:{}),
  };
}
