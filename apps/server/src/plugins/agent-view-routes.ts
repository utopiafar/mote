import {responseReadFences} from '../response-read-fences.js';
import {asyncFlatMap} from '../async-collections.js';
import {StoreError} from '../evidence-store.js';
import {readUtf16Range} from '../unicode-slice.js';
import type {FastifyRequest} from 'fastify';
import {
  AGENT_VIEW_BUILD_ID, AGENT_VIEW_NAVIGATION, AGENT_VIEW_PAGE_ID, AGENT_VIEW_PLUGIN_ID, AGENT_VIEW_ROUTE,
} from '@mote/shared/agent-view';
import type {MotePluginRegistration} from '../plugin-center.js';
import type {CordisPluginRouteRegistration, MotePluginRoutesService} from './cordis-services.js';
import {z} from 'zod';
import type {ContextReader} from '@mote/agent';
import {navigationScopeSchema} from '../context-navigation.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {EvidenceReader} from '../evidence-reader.js';
import {buildContextEnvelope,taskTools,systemInstructions,contextToolDefinitions} from '@mote/agent';
import {openingMemoryContext,openingMemoryFilters} from '../opening-memory.js';
import {requestLocale} from '../i18n.js';
const scope={...navigationScopeSchema.shape,limit:z.coerce.number().int().min(1).max(20).default(12),cursor:z.string().max(4096).optional()};

/** Read-only Agent browsing uses the same authorized reader as Ask, without
 * creating Activity projections or automatic model work. */
export interface AgentViewRouteDependencies {
  readonly archiveReader:ContextReader;
  readonly readRevision?:()=>Promise<string>;
  readonly diagnostics:Pick<ServerDiagnostics,'snapshot'|'events'>;
  readonly evidenceReader:Pick<EvidenceReader,'artifact'>;
}

const page={...AGENT_VIEW_NAVIGATION,pageId:AGENT_VIEW_PAGE_ID,route:`#/${AGENT_VIEW_ROUTE}`};

function payloadPreview(payload:string){
  const bytes=Buffer.from(payload);
  let end=12000;
  // Do not split a UTF-8 character or insert a replacement character at the boundary.
  while((bytes[end]!&0xc0)===0x80)end--;
  return bytes.toString('utf8',0,end);
}

// The host readers live only in this closure. Cordis holds the bounded, read-only
// operations for the lifetime of the enabled build, never the readers themselves.
function createController({archiveReader,diagnostics,evidenceReader,readRevision}:AgentViewRouteDependencies){
  return {
    readRevision,
    async catalog(raw:unknown){return archiveReader.catalog!(z.object({...scope,path:z.string().max(100).optional()}).strict().parse(raw));},
    async materials(raw:unknown){return archiveReader.materialCatalog!(z.object({...scope,kind:z.string().max(128).optional()}).strict().parse(raw));},
    async materialRead(raw:unknown){return archiveReader.materialRead!(z.object({...navigationScopeSchema.shape,ref:z.string().min(1).max(1600),offset:z.coerce.number().int().min(0).default(0),length:z.coerce.number().int().min(1).max(4000).default(4000)}).strict().parse(raw));},
    async memories(raw:unknown){
      const page=await archiveReader.memories!(z.object({...scope,id:z.string().max(128).optional(),includeEvidence:z.enum(['true','false']).transform(v=>v==='true').optional()}).strict().parse(raw));
      return {...page,...(page.sourceSpans?{sourceSpans:page.sourceSpans.map(span=>({...span,offset:0,record:{...span.record,ocrText:span.record.ocrText.slice(span.offset,span.offset+span.length)}}))}:{})};
    },
    async sourceItems(raw:unknown){
      const page=await archiveReader.sourceItems!(z.object({...scope,sourceId:z.string().max(128)}).strict().parse(raw));
      const items=(Array.isArray(page)?page:page.items).map(record=>({id:record.id,ref:record.ref,appName:record.appName,windowTitle:record.windowTitle,capturedAt:record.capturedAt,sourceType:record.sourceType,revisionState:record.revisionState,preview:record.ocrText.slice(0,400),characters:record.ocrText.length}));
      return {items,nextCursor:Array.isArray(page)?null:page.nextCursor};
    },
    async segments(raw:unknown){
      const {offset,length,...range}=z.object({...scope,id:z.string().max(1600).optional(),offset:z.coerce.number().int().min(0).default(0),length:z.coerce.number().int().min(1).max(4000).default(4000)}).strict().parse(raw);
      // Discover through the same Agent exposure guard before expanding the exact scoped revision.
      const page=await archiveReader.segments!(range);
      if(!range.id)return page;
      return {...page,items:await asyncFlatMap(page.items,async item=>{
        const artifact=typeof item.ref==='string'?await evidenceReader.artifact(item.ref,range):undefined;
        if(!artifact)return [];
        const rangeText=readUtf16Range(artifact.text,offset,length);
        if(!rangeText)throw new StoreError('Invalid UTF-16 text range',416);
        return [{...item,...rangeText}];
      })};
    },
    async startup(raw:unknown){
      const input=z.object({question:z.string().max(4000).default(''),after:navigationScopeSchema.shape.after,before:navigationScopeSchema.shape.before,deviceId:navigationScopeSchema.shape.deviceId,timeZone:z.string().max(100).default('UTC')}).strict().parse(raw);
      // Preview a NEW conversation through the same reader and envelope builder.
      // Never compact dialogue, invoke a provider, or reconstruct a previous run.
      const contextTime=new Date().toISOString(),opening=await openingMemoryContext({
        memories:archiveReader.memories?args=>archiveReader.memories!({...args,...openingMemoryFilters(args,false)}):undefined,
      },input.question,{...input,contextTime});
      const query={...input,language:requestLocale.getStore()??'zh-CN',contextTime,openingMemories:opening.leads,openingStandingIndex:opening.standingIndex,toolContributions:archiveReader.contextTools?.()};
      const tools=taskTools(query);
      return {kind:'new_conversation_preview',context:buildContextEnvelope(query,[]),system:systemInstructions(query,[]),tools,toolDefinitions:contextToolDefinitions(query).filter(([name])=>tools.includes(name)),modelCalls:0};
    },
    async evidence(raw:unknown){
      const {id,offset,length,...range}=z.object({...navigationScopeSchema.shape,id:z.string().min(1).max(1600),offset:z.coerce.number().int().min(0).default(0),length:z.coerce.number().int().min(1).max(4000).default(4000)}).strict().parse(raw);
      const records=await archiveReader.evidence({...range,ids:[id]});
      return {items:records.map(record=>{
        const rangeText=readUtf16Range(record.ocrText,offset,length);
        if(!rangeText)throw new StoreError('Invalid UTF-16 text range',416);
        return {...record,ocrText:rangeText.text,textRange:rangeText.textRange};
      })};
    },
    async runs(){
      const snapshot=diagnostics.snapshot(),runs=new Map<string,{runId:string;at:string;type:string;firstSeq:number}>();
      // Retained model runs remain discoverable after unrelated background diagnostics.
      // Read only the bounded in-memory retention buffer, stopping at this snapshot.
      let afterSeq=0;
      while(afterSeq<snapshot.lastSeq){
        const events=diagnostics.events(afterSeq,500);
        for(const event of events.items){if(event.seq>snapshot.lastSeq)break;const trace=event.trace;if(event.event!=='agent.trace'||typeof trace?.runId!=='string'||typeof trace.type!=='string')continue;const previous=runs.get(trace.runId);runs.set(trace.runId,{runId:trace.runId,at:event.at,type:trace.type,firstSeq:previous?.firstSeq??event.seq});}
        if(events.nextSeq<=afterSeq)break;
        afterSeq=events.nextSeq;
      }
      return {items:[...runs.values()].reverse().slice(0,20),recording:snapshot.agentTrace,partial:true};
    },
    async read(raw:unknown){
      const {ref,offset,length,...range}=z.object({...navigationScopeSchema.shape,ref:z.string().min(1).max(1600),offset:z.number().int().min(0).default(0),length:z.number().int().min(1).max(4000).default(4000)}).strict().parse(raw);
      return archiveReader.materialRead!({...range,ref,offset,length});
    },
    // The client can start anywhere in the global retention window. Never
    // advance past a matching event that did not fit on this page.
    async events(raw:unknown){
      const {afterSeq,runId}=z.object({afterSeq:z.coerce.number().int().min(0).default(0),runId:z.string().min(1).max(200).optional()}).strict().parse(raw);
      const snapshot=diagnostics.snapshot();
      let batch=diagnostics.events(afterSeq,100);
      const {oldestSeq}=batch,items:typeof batch.items=[];
      const recording=snapshot.agentTrace;
      // Reserve the complete response envelope, including the longest possible cursor.
      let bytes=Buffer.byteLength(JSON.stringify({items,nextSeq:snapshot.lastSeq,oldestSeq,recording,hasMore:false}));
      let nextSeq=afterSeq;
      scan: for(;;){
        for(const event of batch.items){
          if(event.seq>snapshot.lastSeq)break scan;
          if(event.event==='agent.trace'&&(!runId||event.trace?.runId===runId)){
            const payload=JSON.stringify(event.trace?.payload??null);
            const bounded=Buffer.byteLength(payload)>12000
              ?{...event,trace:{...event.trace,truncated:true,payload:{preview:payloadPreview(payload)}}}
              :event;
            const size=Buffer.byteLength(JSON.stringify(bounded))+(items.length?1:0);
            if(bytes+size>60000)break scan;
            items.push(bounded);
            bytes+=size;
          }
          nextSeq=event.seq;
        }
        if(!runId||nextSeq>=snapshot.lastSeq||!batch.items.length)break;
        batch=diagnostics.events(nextSeq,100);
      }
      return {items,nextSeq,oldestSeq,recording,hasMore:nextSeq<snapshot.lastSeq};
    },
  };
}

function routeFor(routes:MotePluginRoutesService):CordisPluginRouteRegistration{
  type Controller=ReturnType<typeof createController>;
  const read=async<T>(request:FastifyRequest,run:(controller:Controller)=>Promise<T>)=>{
    routes.ownerGuard(request);
    const controller=routes.requireController<Controller>(AGENT_VIEW_PLUGIN_ID);
    const revision=await controller.readRevision?.();
    const current=async()=>{
      const latest=await controller.readRevision?.();
      routes.ownerGuard(request);
      return revision===latest&&routes.controller(AGENT_VIEW_PLUGIN_ID)===controller;
    };
    const value=await run(controller);
    if(!await current())throw new StoreError('Agent view changed during read',503);
    responseReadFences.set(request,current);
    return value;
  };
  return {
    id:AGENT_VIEW_PLUGIN_ID,version:'1',
    mount(app){
      app.get('/api/agent-view/catalog',req=>read(req,controller=>controller.catalog(req.query)));
      app.get('/api/agent-view/materials',req=>read(req,controller=>controller.materials(req.query)));
      app.get('/api/agent-view/material-read',req=>read(req,controller=>controller.materialRead(req.query)));
      app.get('/api/agent-view/memories',req=>read(req,controller=>controller.memories(req.query)));
      app.get('/api/agent-view/source-items',req=>read(req,controller=>controller.sourceItems(req.query)));
      app.get('/api/agent-view/segments',req=>read(req,controller=>controller.segments(req.query)));
      app.post('/api/agent-view/startup',{bodyLimit:16384},req=>read(req,controller=>controller.startup(req.body)));
      app.get('/api/agent-view/evidence',req=>read(req,controller=>controller.evidence(req.query)));
      app.get('/api/agent-view/runs',req=>read(req,controller=>controller.runs()));
      app.post('/api/agent-view/read',{bodyLimit:8192},req=>read(req,controller=>controller.read(req.body)));
      app.get('/api/agent-view/events',req=>read(req,controller=>controller.events(req.query)));
    },
  };
}

export function createAgentViewHostPlugin(dependencies:AgentViewRouteDependencies,defaultEnabled=false){
  const build:MotePluginRegistration={
    id:AGENT_VIEW_BUILD_ID,packageId:AGENT_VIEW_PLUGIN_ID,version:'1.0.0',name:page.label,
    pages:[page],defaultEnabled,seedBuild:true,sourceConnector:false,
    capabilities:[{id:'ui.page',state:'verified'}],
    cordisPlugin:{
      name:AGENT_VIEW_PLUGIN_ID,
      inject:['motePluginRoutes','motePluginPages'],
      apply(ctx){
        ctx.motePluginRoutes.activateFeature(AGENT_VIEW_PLUGIN_ID,createController(dependencies));
        ctx.motePluginPages.registerPage({...page,packageId:AGENT_VIEW_PLUGIN_ID,buildId:AGENT_VIEW_BUILD_ID});
      },
    },
  };
  return Object.freeze({id:AGENT_VIEW_PLUGIN_ID,build,routeFor});
}
