import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import type {MemoryOwnerQuestion} from './memory-work-contract.js';

type Gate='assess'|'owner_required'|'ineligible';
type Proposal={
  prompt:string;
  purpose?:MemoryOwnerQuestion['purpose']|null;
  reason?:string|null;
  choices:readonly MemoryOwnerQuestion['choices'][number][];
};
type Link={question?:Proposal|null;reason?:string|null};

// Project only the presentation. Full records may contain private evidence,
// provider state and other fields outside this read-only classification.
const text=z.string().refine(value=>Boolean(value.trim()));
const choice=z.union([
  z.object({id:text,label:text,answer:text,declaration:z.never().nullish()}),
  z.object({id:text,declaration:z.enum(['my_words','not_my_words']),label:z.never().nullish(),answer:z.never().nullish()}),
]);
const presentation=z.object({
  prompt:text,reason:z.string().nullish(),
  purpose:z.enum(['attribution','decision','permission','external_action']).nullish(),
  choices:z.array(choice).max(8).refine(rows=>new Set(rows.map(row=>row.id)).size===rows.length),
});
const link=z.object({question:z.unknown(),reason:z.string().nullish()});

function inspect(question:unknown,reason?:string|null):{gate:Gate;fields?:unknown[]}{
  const parsed=presentation.safeParse(question);
  if(!parsed.success||reason!=null&&typeof reason!=='string')return {gate:'ineligible'};
  const q=parsed.data;
  const reserved=q.purpose!=null&&q.purpose!=='attribution'||q.choices.some(c=>c.declaration!=null);
  // Purpose is an independent veto. It need not exist on the public view.
  const choices=q.choices.map(c=>c.declaration?[c.id,c.declaration]:[c.id,c.label,c.answer]);
  return {gate:reserved?'owner_required':'assess',fields:[q.prompt,choices,q.reason??reason??null]};
}

export function proposalGate(question:Proposal,reason?:string){
  return inspect(question,reason).gate;
}

export function matchesPresentation(proposal:Proposal,link:Link){
  const shown=inspect(proposal);
  return Boolean(shown.fields&&isDeepStrictEqual(shown.fields,inspect(link.question,link.reason).fields));
}

/** Structural eligibility for the deciding agent only. The shadow has no
 * evidence, authorization, reply or publication capability. */
export function classifyAttributionAssessment(proposal:unknown,linked:unknown):
  {presented:Gate;members:Gate[];matched:boolean;disposition:Gate}{
  const shown=inspect(proposal),presented=shown.gate;
  const inputs:readonly unknown[]=Array.isArray(linked)?linked:[];
  const rows=Array.from(inputs,value=>{
    const row=link.safeParse(value);
    return inspect(row.data?.question,row.data?.reason);
  });
  const members=rows.map(row=>row.gate);
  const matched=Boolean(shown.fields&&rows.some(row=>isDeepStrictEqual(row.fields,shown.fields)));
  const disposition=!members.length||presented==='ineligible'||members.includes('ineligible')?'ineligible':
    presented==='owner_required'||members.includes('owner_required')?'owner_required':matched?'assess':'ineligible';
  return {presented,members,matched,disposition};
}
