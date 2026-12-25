import {asyncMap} from '../async-collections.js';
import {noteCapture,noteSchema,rangeSchema,type CaptureRecord} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {CaptureIntakeAuthority,CaptureRouteContext} from '../plugins/capture-intake.js';
import type {CaptureIntake} from '../plugins/central-contracts.js';
import {StoreError,type EvidenceStore as Store,type Range} from '../evidence-store.js';
import type {MaterialStore} from '../materials.js';
import {MaterialNoteIdentity,NoteProjection} from '../material-note-identity.js';
import type {ConnectionCredential,Connections} from '../connections.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {FileStore} from '../files.js';
import type {IngressService} from '../ingress.js';
import type {FeatureRoute} from './index.js';

export type NotesAttribution=Awaited<ReturnType<MaterialStore['contextForEvidence']>>;
export type NotePage={items:CaptureRecord[];nextCursor:string|null;totalCount:number|undefined};
export type NoteListPage=Omit<NotePage,'items'> & {items:(CaptureRecord&{attributionContext:NotesAttribution})[]};
export type NoteDeleteResult={deleted:number};
export type MaterialNoteAlias=ReturnType<MaterialNoteIdentity['resolve']>;

export interface NotesSourceAssembly {
  readonly projection:NoteProjection;
  list(args:Range):Promise<NoteListPage>;
  delete(id:string):Promise<NoteDeleteResult>;
  resolve(id:string):MaterialNoteAlias;
}

export function createNotesSourceAssembly(store:Store,materials:MaterialStore,options:{noteIdentity?:Pick<MaterialNoteIdentity,'resolve'>;canWrite?:()=>boolean}={}):NotesSourceAssembly {
  const noteIdentity=options.noteIdentity??new MaterialNoteIdentity(store,materials);
  const canWrite=options.canWrite??(()=>true);
  return Object.freeze({
    projection:new NoteProjection(store,materials,noteIdentity),
    async list(args:Range){
      const result=await store.list({...args,source:'note'});
      return {...result,items:await asyncMap(result.items,async record=>({...record,attributionContext:await materials.contextForEvidence(record)}))};
    },
    async delete(id:string){
      if(!canWrite())throw new StoreError('Notes source is unavailable',503);
      if((await noteIdentity.resolve(id)).virtual)return {deleted:0};
      const record=(await store.evidence([id]))[0];
      if(record&&record.source!=='note')throw new StoreError('Note not found',404);
      if(!canWrite())throw new StoreError('Notes source is unavailable',503);
      return await store.delete(id);
    },
    async resolve(id:string){return await noteIdentity.resolve(id);},
  });
}

/** The trusted capture assembly supplies the single authorization platform, request pin and
 * the lifecycle-guarded published capture port; none is minted here. */
export interface NotesCapture {readonly authority:CaptureIntakeAuthority;readonly route:CaptureRouteContext;readonly intake:CaptureIntake}

export interface NotesFeatureDependencies {
  readonly assertRequestActive:(request:FastifyRequest)=>void;
  readonly connections:Connections;
  readonly credential:(request:FastifyRequest)=>ConnectionCredential|undefined;
  readonly diagnostics:ServerDiagnostics;
  readonly files:FileStore;
  readonly ingress:IngressService;
  readonly notesSource:NotesSourceAssembly;
  readonly notesCapture:NotesCapture;
}

/** notes: owns its transport, data and command contributions. Every write goes
 * through the attached capture intake; no secondary ingress is accepted. */
export function notesFeature(dependencies:NotesFeatureDependencies):FeatureRoute {
  const {diagnostics,notesSource,notesCapture}=dependencies;
  return Object.freeze({id:'mote.notes',mount(app:FastifyInstance){
    app.post('/api/notes',async(req,reply)=>{
      const input=noteCapture(noteSchema.parse(req.body));
      const request=notesCapture.route.request(req);
      if(!request)throw new StoreError('Owner authorization is required',401);
      const result=await diagnostics.measure('ingest','note',async ()=>await notesCapture.authority.withCapture(request,input,async ()=>await notesCapture.intake.capture(input,notesCapture.authority.commits.capture())),r=>({count:r.duplicate?0:1}));
      return reply.code(result.duplicate?200:201).send(result);
    });
    app.get('/api/notes',async req=>{
      const raw=req.query as Record<string,string>;const args=rangeSchema.parse(raw);
      return await diagnostics.measure('source','timeline',async ()=>await notesSource.list({...args,cursor:raw.cursor}),page=>({count:page.items.length}));
    });
    app.delete('/api/notes/:id',async req=>await notesSource.delete((req.params as {id:string}).id));
  }});
}
