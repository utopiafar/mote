import {evidenceRefId,type CaptureRecord} from '@mote/shared';
import {StoreError,type Range} from './evidence-store.js';
import {defaultEvidenceExposurePolicy,type EvidenceExposurePolicy} from './evidence-exposure.js';
import type {MaterialRead,MemoryEvidenceLineage,MemoryInputAccess} from './evidence-read-ports.js';
import {withinEvidenceScope} from './evidence-scope-record.js';
import type {MaterialRecord,MaterialMember,MaterialStore} from './materials.js';
import type {MaterialSourcePin} from './material-source-pin.js';
import type {MemoryRecipeBinding} from './memory-strategy-contract.js';
import type {ManualMemoryInputPlanRequest} from './memory-input-plans.js';

interface MemoryInputOriginals extends Pick<MaterialRead,'materialCatalog'> {
  captures(scope:Range):{items:CaptureRecord[];nextCursor?:string|null};
  scopedMaterial(ref:string,scope:Range):{members:MaterialMember[]}|undefined;
  materialForAnchor(id:string):MaterialRecord|undefined;
  sourceItemMaterial(record:CaptureRecord,scope:Range):MaterialRecord|undefined;
  authoredMaterialOriginal(material:MaterialRecord):CaptureRecord|undefined;
  registeredSource(id:string):boolean;
  captureAllowed(record:CaptureRecord,policy:EvidenceExposurePolicy):boolean;
  materialAllowed(material:MaterialRecord,policy:EvidenceExposurePolicy,required?:readonly string[],planning?:boolean,selectionReady?:boolean):boolean;
  materialSourcePin(material:MaterialRecord):MaterialSourcePin;
  materialSourceCurrent(pin:MaterialSourcePin,id:string):boolean;
  sourceRequirements(ref:string):readonly string[]|undefined;
  deletionContextAllowed(id:string,policy?:EvidenceExposurePolicy):boolean;
}

/** Selects and rechecks originals for Memory planning and extraction using
 * the existing evidence rules. It has no published Memory or provider access. */
export class MemoryInputReader implements MemoryInputAccess {
  constructor(private readonly materials:Pick<MaterialStore,'get'|'input'|'requirementsForEvidence'|'evidenceIds'|'withReadMetadata'>|undefined,
    private readonly lineage:Pick<MemoryEvidenceLineage,'readEvidence'|'isCurrentEvidence'>,private readonly originals:MemoryInputOriginals){}

  private hasMaterialSource(record:CaptureRecord,scope:Range,authored:ReadonlySet<string>){
    if(authored.has(record.id)||this.originals.sourceItemMaterial(record,scope)||record.provenance?.document?.coding)return true;
    const sourceId=record.provenance?.sourceId;
    return Boolean(sourceId&&record.source!=='screen'&&record.source!=='ui_page'&&this.originals.registeredSource(sourceId));
  }

  materialAllowedForMemory(ref:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,required?:readonly string[],selectionReady?:boolean){
    const materials=this.materials;
    return materials?.withReadMetadata(()=>{
      const material=materials.get(ref);
      return Boolean(material&&materials.get(material.id)?.ref===material.ref&&this.originals.materialAllowed(material,policy,required,false,selectionReady));
    })??false;
  }

  /** Planning can admit a waiting material. Each actual read rechecks readiness. */
  materialPlanAllowed(id:string,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy){
    const material=this.materials?.get(id);
    return Boolean(material&&this.originals.materialAllowed(material,policy,undefined,true));
  }

  materialSourceCurrent(pin:MaterialSourcePin,id:string){return this.originals.materialSourceCurrent(pin,id);}
  deletionContextAllowed(id:string,policy?:EvidenceExposurePolicy){return this.originals.deletionContextAllowed(id,policy);}

  /** A manual selection names fixed originals and recipes, including inputs
   * still being processed. It never authorizes a later range rescan. */
  memoryPlanSelection(scope:Range,bindings:readonly MemoryRecipeBinding[],policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,evidenceIds?:readonly string[],maximum=20000){
    const manualPlans:ManualMemoryInputPlanRequest[]=[],raw=new Set<string>(),unavailable:string[]=[],materialOriginals=new Set<string>();
    const addMaterial=(material:MaterialRecord,allowList?:string[])=>{
      const scoped=this.originals.scopedMaterial(material.ref,scope);
      if(!scoped||!this.materialPlanAllowed(material.id,policy)){unavailable.push(material.ref);return;}
      const sourcePin=this.originals.materialSourcePin(material);
      for(const strategy of bindings){
        const required=[...(strategy.requires??(allowList?this.materials!.requirementsForEvidence(material.ref,allowList):this.originals.sourceRequirements(material.ref))??['material'])];
        manualPlans.push({materialId:material.id,selectedRef:material.ref,sourcePin,strategy,required,...(allowList?{evidenceAllowList:allowList}:{})});
      }
      // Only the built-in authored projection is known to represent this one
      // entire original. Other Materials may cover only part of a member.
      const original=this.originals.authoredMaterialOriginal(material);
      if(original)materialOriginals.add(original.id);
      if(manualPlans.length>2000||manualPlans.length+raw.size>maximum)throw new StoreError('Choose a smaller range or fewer recipes for memory extraction',413);
    };
    if(evidenceIds){
      const selected=new Map<string,{material:MaterialRecord;ids:string[]}>();
      for(const id of new Set(evidenceIds)){
        const record=this.lineage.readEvidence([id])[0];
        if(!record||!withinEvidenceScope(record,scope)||!this.lineage.isCurrentEvidence(id))throw new StoreError('Selected evidence is missing or outside the selected range',409);
        const material=this.originals.materialForAnchor(id);
        if(material){const entry=selected.get(material.id)??{material,ids:[]};entry.ids.push(id);selected.set(material.id,entry);}
        else raw.add(id);
      }
      for(const {material,ids} of selected.values())addMaterial(material,ids);
      for(const id of materialOriginals)raw.delete(id);
    }else{
      let cursor:string|undefined;
      do{const page=this.originals.materialCatalog({...scope,cursor,limit:100});for(const material of page.items)addMaterial(material);cursor=page.nextCursor??undefined;}while(cursor);
      // Capture-only records keep their existing admission boundary: ingestion
      // and Material publication are separate, so catalog entries may not have
      // a Material yet. Formal materials above must not also be sent as raw items.
      do{const page=this.originals.captures({...scope,cursor,limit:200});
        for(const record of page.items){
          if(this.hasMaterialSource(record,scope,materialOriginals))continue;
          if(bindings.every(binding=>binding.requires!==undefined)||record.ocr?.status==='pending'||record.ocr?.status==='failed')continue;
          if(record.ocrText.length&&this.lineage.isCurrentEvidence(record.id)&&record.provenance?.layer!=='reference'&&record.provenance?.document?.fileIndex?.coverage!=='lightweight'&&this.originals.captureAllowed(record,policy))raw.add(record.id);
          if(manualPlans.length+raw.size>maximum)throw new StoreError('Choose a smaller range for memory extraction',413);
        }
        cursor=page.nextCursor??undefined;
      }while(cursor);
    }
    return {manualPlans,evidenceIds:[...raw],unavailable};
  }
  /** Legacy selection admits ready inputs. Explicit manual recipes use the
   * independent, durable plans above; automatic jobs have their own queue. */
  memorySelection(scope:Range={}, maximum=20000,policy:EvidenceExposurePolicy=defaultEvidenceExposurePolicy,requirements:readonly (readonly string[]|undefined)[]=[undefined]){
    const ids=new Set<string>(),waiting:string[]=[],unavailable:string[]=[],materialOriginals=new Set<string>();
    const add=(id:string)=>{const record=this.lineage.readEvidence([id])[0];
      if(record&&withinEvidenceScope(record,scope)&&this.lineage.isCurrentEvidence(id)&&record.ocrText.length&&record.provenance?.layer!=='reference'&&record.provenance?.document?.fileIndex?.coverage!=='lightweight')ids.add(id);
      if(ids.size>maximum)throw new StoreError('Choose a smaller range for memory extraction',413);
    };
    let cursor:string|undefined;
    do{const page=this.originals.materialCatalog({...scope,cursor,limit:100});
      for(const material of page.items){
        const selections=requirements.map(required=>({required,input:required?this.materials!.input(material.ref,required):undefined}));
        if(selections.some(({required})=>!this.materialAllowedForMemory(material.ref,policy,required))){
          const pending=selections.some(({required,input})=>required?input?.dependencies.some(d=>d.state==='pending'):material.coverage.state!=='complete');
          (pending?waiting:unavailable).push(material.ref);continue;
        }
        const scoped=this.originals.scopedMaterial(material.ref,scope),original=this.originals.authoredMaterialOriginal(material);
        if(original)materialOriginals.add(original.id);
        const anchors=[...new Set(selections.flatMap(({input})=>input?.evidenceIds??this.materials!.evidenceIds(material.ref)))];
        if(anchors.length){anchors.forEach(add);continue;}
        for(const member of scoped?.members??[]){const id=evidenceRefId(member.ref,'capture');if(id)add(id);}
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    cursor=undefined;
    do{const page=this.originals.captures({...scope,cursor,limit:200});
      for(const record of page.items){
        if(this.hasMaterialSource(record,scope,materialOriginals))continue;
        if(requirements.some(required=>required!==undefined)){unavailable.push(record.id);continue;}
        if(record.ocr?.status==='pending'){waiting.push(record.id);continue;}
        if(record.ocr?.status==='failed'){unavailable.push(record.id);continue;}
        if(this.originals.captureAllowed(record,policy))add(record.id);
      }
      cursor=page.nextCursor??undefined;
    }while(cursor);
    return {evidenceIds:[...ids],waiting,unavailable};
  }
}
