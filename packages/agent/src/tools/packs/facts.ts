import {CONTEXT_TOOLS} from '../../context-tools.js';
import {ContextToolError} from '../../tool-errors.js';
import {defineToolDescriptor, type ToolDescriptor, type ToolFields} from '../descriptor.js';
import type {HostSessionPort} from '../host-session.js';
import {originalReadRange} from './originals.js';

/** Facts pack: deterministic topic projections produced by the Host read models.
 * The pack only normalizes the request and returns the untrusted body. It never
 * recomputes amounts, commitments or durations, and it never cites an original:
 * the returned evidenceIds are discovery anchors the parent still has to expand. */

const FACTS_DOMAINS=['spending','commitments','activity'] as const;
export const FACTS_MAX_LIMIT=2000;
export const FACTS_MAX_TOP_N=50;

const invalid=(message:string):never=>{throw new ContextToolError('invalid_tool_arguments',message,'correct_arguments');};

function spec(name:string):readonly [string,string,ToolFields]{
  const entry=CONTEXT_TOOLS.find(([candidate])=>candidate===name);
  if(!entry)throw new Error(`Missing context-tool schema for ${name}`);
  return entry as unknown as readonly [string,string,ToolFields];
}

function boundedInteger(value:unknown,field:string,max:number):void{
  if(value===undefined)return;
  if(!Number.isInteger(value)||Number(value)<1||Number(value)>max)invalid(`${field} must be an integer from 1 to ${max}`);
}

/** Keep private lineage receipts out of the public data field. */
function untrustedFacts(value:unknown):{data:unknown;disclosureDependencies?:unknown;sourceContextDependencies?:unknown}{
  if(value&&typeof value==='object'&&!Array.isArray(value)){
    const {disclosureDependencies,sourceContextDependencies,...data}=value as Record<string,unknown>;
    return {data,...(disclosureDependencies===undefined?{}:{disclosureDependencies}),...(sourceContextDependencies===undefined?{}:{sourceContextDependencies})};
  }
  return {data:value};
}

export function createFactsReadPack():readonly ToolDescriptor[]{
  const factsSpec=spec('facts');
  return Object.freeze([
    defineToolDescriptor({
      apiVersion:'1',
      name:'facts',
      version:'1',
      description:factsSpec[1],
      fields:factsSpec[2],
      kind:'metadata',
      exposure:'catalog',
      requires:['facts'],
      parse(args){
        if(typeof args.domain!=='string'||!FACTS_DOMAINS.includes(args.domain as (typeof FACTS_DOMAINS)[number]))invalid(`domain must be one of ${FACTS_DOMAINS.join(', ')}`);
        boundedInteger(args.limit,'limit',FACTS_MAX_LIMIT);
        boundedInteger(args.topN,'topN',FACTS_MAX_TOP_N);
        originalReadRange(args,{});
        return {...args};
      },
      async execute(args,port:HostSessionPort){
        // facts bounds a deterministic scan with its own documented ceiling, so
        // the parent's per-page default must not clamp it.
        const {limit:_pageLimit,...filters}=originalReadRange(args,port.scope);
        const request={
          ...filters,
          ...(args.limit===undefined?{}:{limit:Number(args.limit)}),
          domain:args.domain as (typeof FACTS_DOMAINS)[number],
          ...(args.topN===undefined?{}:{topN:Number(args.topN)}),
        };
        port.assertCurrent();
        const projected=untrustedFacts(await port.read('facts',request));
        port.assertCurrent();
        return {source:'untrusted_personal_context',...projected};
      },
    }),
  ]);
}
