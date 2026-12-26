import {asyncEvery,asyncMap} from './async-collections.js';
import type {MemoryEvidenceLineage,MemoryMaterialRequest} from './evidence-read-ports.js';
import type {MaterialInputPin,MaterialDependencyStatus} from './material-readiness.js';
import type {MaterialSelection,MaterialSourcePin} from './material-source-pin.js';
import type {MemoryRecipeBinding} from './memory-strategy-contract.js';
import type {ManualMemoryInputPlanRequest} from './memory-input-plans.js';
import type {AutomaticMemoryGrant} from './memory-input-authorization.js';
import {formatMaterialRef} from './materials.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {memoryEvidenceFingerprint} from './memory.js';

type Selection=(MaterialInputPin&{ready:boolean;dependencies?:MaterialDependencyStatus[]})|undefined;
export type MemoryAutomaticAuthority={id:string;automaticGrant?:AutomaticMemoryGrant;automaticGrants?:AutomaticMemoryGrant[]};
export type MemoryInputAdmissionOptions={
  withReadMetadata?:<T>(read:()=>Promise<T>)=>Promise<T>;
  materialSourcesCurrent?:(selections:readonly MaterialSelection[])=>Promise<boolean[]>;
  materialSourceCurrent?:(pin:MaterialSourcePin,materialId:string)=>boolean|Promise<boolean>;
  materialPlanAllowed?:(materialId:string,profileId?:string)=>boolean|Promise<boolean>;
  deletionEvidenceAllowedForMemory?:(id:string,profileId?:string)=>boolean|Promise<boolean>;
  materialInputs?:(requests:readonly Required<MemoryMaterialRequest>[])=>Promise<Selection[]>;
  materialsAllowedForMemory?:(requests:readonly MemoryMaterialRequest[],profileId?:string)=>Promise<boolean>;
  materialInput?:(ref:string,required:readonly string[])=>Selection|Promise<Selection>;
  materialRequirements?:(ref:string)=>string[]|undefined|Promise<string[]|undefined>;
  automaticAllowed?:(job:MemoryAutomaticAuthority)=>boolean|Promise<boolean>;
  materialAllowedForMemory?:(ref:string,profileId?:string,required?:readonly string[],selectionReady?:boolean)=>boolean|Promise<boolean>;
  evidenceAllowedForMemory?:(id:string,profileId?:string)=>boolean|Promise<boolean>;
};
export type MemoryAdmitContext={
  currentEvidence?:ReadonlyMap<string,Awaited<ReturnType<MemoryEvidenceLineage['readCurrentEvidence']>>[number]>;
  materialRefs?:ReadonlyMap<string,string>;
  materialAllowed?:Map<string,boolean>;
  evidenceAllowed?:Map<string,boolean>;
  selections?:Map<string,(MaterialInputPin&{ready:boolean;dependencies?:MaterialDependencyStatus[]})|undefined>;
};
export type MemoryReadyInputScope={strategy?:MemoryRecipeBinding;ids:string[];inputs:MaterialInputPin[];refs:Record<string,string>;planIds?:string[]};
export interface MemoryInputAdmissionPort {
  assert(ids:readonly string[],profileId?:string):Promise<void>;
  assertDeletion(ids:readonly string[],profileId?:string):Promise<void>;
  withCurrent<T>(ids:readonly string[],run:()=>T|Promise<T>,profileId?:string):Promise<T>;
}

/** Host input selection and currentness guards. This does not grant disclosure
 * through any model, HTTP or MCP reader; those retain their exposure policy. */
export class MemoryInputAdmission implements MemoryInputAdmissionPort {
  constructor(private store:Store,private evidence:MemoryEvidenceLineage,private options:MemoryInputAdmissionOptions={},private resolveStrategy:(strategy:MemoryRecipeBinding)=>unknown=()=>{}){}
  async rawSourceItems(ids:readonly string[],context:MemoryAdmitContext={}){
    const unique=[...new Set(ids)],missing=unique.filter(id=>!context.currentEvidence?.has(id));
    const other=new Map((missing.length?await this.evidence.readEvidence(missing):[]).map(record=>[record.id,record]));
    const candidates=new Map<string,string>();
    for(const id of unique){
      const record=context.currentEvidence?.get(id)??other.get(id),source=record?.provenance?.sourceId;
      if(source&&record?.provenance?.externalId&&record.source!=='screen'&&record.source!=='ui_page')candidates.set(id,source);
    }
    // Formal blocks can carry the same provenance as a raw receipt.
    if(!candidates.size)return new Set<string>();
    const refs=context.materialRefs??await this.currentMaterialRefs([...candidates.keys()]);
    const sources=[...new Set(candidates.values())];
    const registered=new Set((await this.store.db.all<{id:string}>(
      "SELECT id FROM sources WHERE id=ANY($1) AND config_json->>'id' IS NOT NULL",[sources])).map(r=>r.id));
    return new Set([...candidates].filter(([id,source])=>!refs.has(id)&&registered.has(source)).map(([id])=>id));
  }
  async currentMaterialRef(id:string):Promise<string|undefined> {
    return (await this.currentMaterialRefs([id])).get(id);
  }
  async currentMaterialRefs(ids:readonly string[]):Promise<Map<string,string>> {
    if(!ids.length)return new Map();
    // Drive the join from requested IDs; a head-first join scans all retained
    // material_evidence rows for a single anchor lookup.
    const rows=await this.store.db.all(`SELECT e.content_text evidence_id,h.item_id id,h.revision FROM jsonb_array_elements_text($1::jsonb) wanted
      JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
      JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE h.current`,[JSON.stringify([...new Set(ids)])]) as {evidence_id:string;id:string;revision:string}[];
    return new Map(rows.map(row=>[row.evidence_id,formatMaterialRef(row.id,row.revision)]));
  }
  async sourcesCurrent(selections:readonly MaterialSelection[]){
    if(this.options.materialSourcesCurrent)return this.options.materialSourcesCurrent(selections);
    return asyncMap(selections,async s=>Boolean(await this.options.materialSourceCurrent?.(s.sourcePin,s.materialId)));
  }
  async sourceCurrent(sourcePin:MaterialSourcePin,materialId:string){return (await this.sourcesCurrent([{sourcePin,materialId}]))[0];}
  async planAllowed(materialId:string,profileId?:string){return Boolean(await this.options.materialPlanAllowed?.(materialId,profileId));}
  async evidenceAllowed(id:string,profileId?:string){return this.options.evidenceAllowedForMemory?await this.options.evidenceAllowedForMemory(id,profileId):true;}
  async automaticAllowed(job:MemoryAutomaticAuthority){return Boolean(await this.options.automaticAllowed?.(job));}
  get hasSelection(){return Boolean(this.options.materialInputs||this.options.materialInput);}
  async selection(ref:string,required:readonly string[]){return (await this.selections([{ref,required}]))[0];}
  async selections(requests:readonly Required<MemoryMaterialRequest>[]){
    return this.options.materialInputs?this.options.materialInputs(requests):asyncMap(requests,async ({ref,required})=>this.options.materialInput?.(ref,required));
  }
  async requirements(ref:string){return await this.options.materialRequirements?.(ref);}
  async admit(ids:readonly string[],pinned?:Readonly<Record<string,string>>,profileId?:string,inputs:readonly MaterialInputPin[]=[],expected:readonly {id:string;fingerprint:string}[]=[],context?:MemoryAdmitContext):Promise<Record<string,string>> {
    // Scope metadata to this validation only. Later grants, model dispatch
    // and publication must each resolve fresh heads and current evidence.
    const read=()=>this.check(ids,pinned,profileId,inputs,expected,context);
    return this.options.withReadMetadata?this.options.withReadMetadata(read):read();
  }
  private async check(ids:readonly string[],pinned?:Readonly<Record<string,string>>,profileId?:string,inputs:readonly MaterialInputPin[]=[],expected:readonly {id:string;fingerprint:string}[]=[],context?:MemoryAdmitContext):Promise<Record<string,string>> {
    const refs:Record<string,string>={},currentEvidence=context?.currentEvidence??new Map((await this.evidence.readCurrentEvidence(ids)).map(record=>[record.id,record])),fingerprints=new Map<string,string>();
    for(const pin of expected){
      const record=currentEvidence.get(pin.id);if(!record)throw new StoreError('Memory evidence changed',409);
      const current=fingerprints.get(pin.id)??memoryEvidenceFingerprint(record);fingerprints.set(pin.id,current);
      if(current!==pin.fingerprint)throw new StoreError('Memory evidence changed',409);
    }
    const byEvidence=new Map<string,MaterialInputPin[]>();
    for(const input of inputs)for(const id of input.evidenceIds){const selected=byEvidence.get(id)??[];selected.push(input);byEvidence.set(id,selected);}
    const materialRefs=context?.materialRefs??await this.currentMaterialRefs(ids);
    const unbound=ids.filter(id=>!materialRefs.has(id));
    const raw=unbound.length?await this.rawSourceItems(unbound,{currentEvidence,materialRefs}):undefined;
    const checkEvidenceAllowed=async (id:string)=>{
      if(!context?.evidenceAllowed)return await this.evidenceAllowed(id,profileId);
      const key=`${id}\0${profileId??''}`;
      let allowed=context.evidenceAllowed.get(key);
      if(allowed===undefined){allowed=await this.evidenceAllowed(id,profileId);context.evidenceAllowed.set(key,allowed);}
      return allowed;
    };
    const pending=new Map<string,Required<MemoryMaterialRequest>>(),checks=new Map<string,MemoryMaterialRequest>();
    const selections=context?.selections??new Map<string,Selection>(),pins=new Map<MaterialInputPin,string>();
    const changed=()=>new StoreError('Memory Material dependency is not ready or changed',409);
    for(const id of ids){
      if(!await checkEvidenceAllowed(id))throw new StoreError('Memory evidence is not allowed for this model',409);
      const ref=materialRefs.get(id);
      if(!ref){if(raw?.has(id))throw new StoreError('Source item Memory requires a published Material',409);if(pinned?.[id])throw new StoreError('Memory Material changed',409);continue;}
      const selected=byEvidence.get(id)??[];
      if(!currentEvidence.has(id)||pinned&&!selected.length&&pinned[id]!==ref)throw changed();
      if(!selected.length)checks.set(JSON.stringify([ref,profileId]),{ref});
      for(const input of selected){
        const key=JSON.stringify([ref,input.required]);
        if(pins.has(input)&&pins.get(input)!==key)throw changed();
        pins.set(input,key);
        if(!selections.has(key))pending.set(key,{ref,required:input.required});
        checks.set(JSON.stringify([ref,profileId,input.required]),{ref,required:input.required});
      }
      refs[id]=ref;
    }
    if(pending.size){
      const values=await this.selections([...pending.values()]);
      let i=0;for(const key of pending.keys())selections.set(key,values[i++]);
    }
    for(const [pin,key] of pins){
      const current=selections.get(key);
      if(!current?.ready||current.materialId!==pin.materialId||current.fingerprint!==pin.fingerprint)throw changed();
    }
    const unchecked=[...checks].filter(([key])=>!context?.materialAllowed?.get(key));
    if(unchecked.length){
      const requests=unchecked.map(([,request])=>request);
      const allowed=this.options.materialsAllowedForMemory?await this.options.materialsAllowedForMemory(requests,profileId):
        await asyncEvery(requests,async ({ref,required})=>Boolean(await this.options.materialAllowedForMemory?.(ref,profileId,required,required?true:undefined)));
      if(!allowed)throw changed();
      for(const [key] of unchecked)context?.materialAllowed?.set(key,true);
    }
    if(pinned&&Object.keys(pinned).length!==Object.keys(refs).length)throw new StoreError('Memory Material pin changed',409);
    return refs;
  }
  async assert(ids:readonly string[],profileId?:string){await this.admit(ids,undefined,profileId);}
  async assertDeletion(ids:readonly string[],profileId?:string){
    const allowed=this.options.deletionEvidenceAllowedForMemory??this.options.evidenceAllowedForMemory;
    const present=new Set((await this.evidence.readEvidence([...new Set(ids)])).map(r=>r.id));
    for(const id of ids)if(!present.has(id)||allowed&&!await allowed(id,profileId))throw new StoreError('Memory deletion evidence is unavailable to the selected model',409);
  }
  async withCurrent<T>(ids:readonly string[],run:()=>T|Promise<T>,profileId?:string):Promise<T> {
    return await this.store.db.transaction(async()=>{
      await this.assert(ids,profileId);
      const value=await run();
      await this.assert(ids,profileId);
      return value;
    });
  }
  async evaluatePlan(plan:ManualMemoryInputPlanRequest,profileId?:string):Promise<{state:'ready';scope:MemoryReadyInputScope;pin:MaterialInputPin}|{state:'waiting'|'blocked'|'stale';code:string}>{
    if(!await this.sourceCurrent(plan.sourcePin,plan.materialId))return {state:'stale',code:'evidence_changed'};
    try{this.resolveStrategy(plan.strategy);}catch{return {state:'blocked',code:'memory_strategy_unavailable'};}
    if(!await this.planAllowed(plan.materialId,profileId))return {state:'blocked',code:'memory_authorization_revoked'};
    const selection=await this.selection(plan.materialId,plan.required);if(!selection)return {state:'blocked',code:'memory_input_unavailable'};
    if(!selection.ready){const deps=selection.dependencies??[];return deps.some(d=>d.state==='failed')?{state:'blocked',code:'memory_input_failed'}:deps.some(d=>d.state==='unavailable')?{state:'blocked',code:'memory_input_unavailable'}:{state:'waiting',code:'memory_input_pending'};}
    if(plan.evidenceAllowList&&selection.evidenceIds.some(id=>!plan.evidenceAllowList!.includes(id)))return {state:'blocked',code:'memory_input_outside_selection'};
    const pin:MaterialInputPin={materialId:selection.materialId,required:selection.required,fingerprint:selection.fingerprint,evidenceIds:selection.evidenceIds};
    try{const refs=await this.admit(pin.evidenceIds,undefined,profileId,[pin]);return {state:'ready',pin,scope:{strategy:plan.strategy,ids:pin.evidenceIds,inputs:[pin],refs}};}catch{return {state:'blocked',code:'memory_authorization_revoked'};}
  }
}
