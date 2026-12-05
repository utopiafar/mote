import type {EvidenceStore as Store} from '../evidence-store.js';
import type {MaterialStore} from '../materials.js';
import type {MaterialMemoryWork} from '../material-memory-work.js';
import type {FileStore} from '../files.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import type {ServerFoundation,ServerRouteRegistry} from '../foundation.js';
import type {AuthorizationPlatform} from '../plugins/authorization-platform.js';
import type {ExecutionPlatform} from '../plugins/execution-platform.js';
import {fileAttachmentAvailable} from '../file-attachments.js';
import {closeSourcePlatforms} from '../platform-close-order.js';
import {registerFileRoutes} from '../file-routes.js';
import {createSourceRuntime} from '../plugins/source-runtime.js';
import {bindSourceFilesForControl,createC10AuthorizationPort,createSourceRuntimeOwner} from '../source-runtime-storage.js';
import {createCaptureOwner} from '../capture-storage.js';
import {createCodingSource,createCodingSourceRoutes} from '../coding-source-plugin.js';
import {createFilesSource} from '../plugins/files-source.js';
import {createCaptureIntake} from '../plugins/capture-intake.js';
import {createNotesSource} from '../plugins/notes-source.js';
import {createDevicesSource} from '../plugins/devices-source.js';
import {firstDeviceData} from '../first-device-data.js';
import {notesFeature,type NotesCapture,type NotesFeatureDependencies} from '../features/notes.js';
import {filesFeature,type FilesFeatureDependencies} from '../features/files.js';
import {captureFeature,type CaptureFeatureDependencies} from '../features/capture.js';
import {sourcesFeature,type SourcesFeatureDependencies} from '../features/sources.js';
import {openMaterialNoteDeletion} from '../plugins/material-repository.js';

export interface SourcesAssemblyDependencies {
  readonly foundation:ServerFoundation;
  readonly routes:ServerRouteRegistry;
  readonly store:Store;
  readonly materials:MaterialStore;
  readonly materialMemoryWork:MaterialMemoryWork;
  readonly executionPlatform:ExecutionPlatform;
  readonly authorizationPlatform:AuthorizationPlatform;
  readonly diagnostics:Pick<ServerDiagnostics,'measure'>;
  readonly resources:ServerResources;
}

/** SourceRuntime, SourceStore, Files, Capture and Notes construction plus the
 * source-facing platform close order. */
export async function assembleSources(dependencies:SourcesAssemblyDependencies){
  const {foundation,routes,store,materials,materialMemoryWork,executionPlatform,authorizationPlatform,diagnostics,resources}=dependencies;
  const sourceRuntimeStorage=createSourceRuntimeOwner({store,materials,memoryWork:materialMemoryWork,execution:executionPlatform});
  const sourceRuntime=createSourceRuntime({},{port:sourceRuntimeStorage.port});
  resources.defer(()=>sourceRuntime.close());
  await sourceRuntime.prepare(foundation.hostScope);
  sourceRuntime.start();
  const sourcePipelines=sourceRuntimeStorage.ownerRuntime();
  const sources=sourceRuntimeStorage.sourceStoreForAssembly();
  const sourceControl=sourceRuntimeStorage.sourceControlForAssembly(),sourceIdentity=sourceRuntimeStorage.sourceIdentityForAssembly();
  const codingRoutes=createCodingSourceRoutes(sourcePipelines);
  routes.add('mote.coding',app=>codingRoutes.mount(app));
  const codingSource=createCodingSource({runtime:sourcePipelines,sources,store},codingRoutes,foundation.hostScope);
  resources.defer(()=>codingSource.close());
  await codingSource.prepare();
  codingSource.start();
  let filesForAccess:FileStore|undefined;
  const filesPlatform=createFilesSource({store,sources,archivedFiles:foundation.vault.archivedFiles,registerRoutes:registerFileRoutes,rawAccess:{
    mayReadFileVersion:(_sourceId,id)=>{try{const current=filesForAccess;if(!current)return false;const version=current.version(id);return Boolean(version.object_hash&&store.evidence([id]).length&&fileAttachmentAvailable(store,id)&&!store.db.prepare('SELECT deleted FROM source_heads WHERE source_id=? AND external_id=?').get(version.source_id,version.external_id)?.deleted);}catch{return false;}},
    mayReadArchivedFile:()=>false,mayListSourceFiles:()=>false,mayListArchivedFiles:()=>false,
  }});
  resources.defer(()=>filesPlatform.close());
  await filesPlatform.prepare();
  filesPlatform.start();
  const filesAssembly=filesPlatform.assemblyForRoutes(),files=filesAssembly.files,fileEvidence=filesAssembly.evidence;
  const fileRawReader=filesAssembly.originalRead;
  filesForAccess=files;
  bindSourceFilesForControl(sourceControl,files);
  const captureOwner=createCaptureOwner({store,sources,files,materials,memoryInputs:materialMemoryWork.inputs,memoryWork:materialMemoryWork});
  const captureIntake=createCaptureIntake({diagnostics},{port:captureOwner.port});
  resources.defer(()=>captureIntake.close());
  await captureIntake.prepare();
  captureOwner.bindRepositories(authorizationPlatform);
  await authorizationPlatform.start();
  const captureC04=captureOwner.c04Port(authorizationPlatform);
  captureIntake.bindAuthorization(captureC04);captureIntake.start();
  const c10Authorization=createC10AuthorizationPort(authorizationPlatform,store);
  const ingress=captureOwner.ingress,modelAuthorizationHost=authorizationPlatform.trusted().modelAuthorizationHost!;
  resources.beforeClose(()=>closeSourcePlatforms({authorization:authorizationPlatform,capture:captureIntake,files:filesPlatform,source:sourceRuntime,execution:executionPlatform}));
  const notesSource=createNotesSource({page:args=>store.list({...args,source:'note'}),attribution:record=>materials.contextForEvidence(record),evidence:ids=>store.evidence(ids),deleteNote:id=>store.delete(id),noteDeletion:openMaterialNoteDeletion(store,materials)});
  await notesSource.prepare();notesSource.start();resources.defer(()=>notesSource.close());
  materialMemoryWork.inputs.onOriginalInput=(input,automatic)=>modelAuthorizationHost.source(input,automatic);
  return Object.freeze({sourceRuntime,sourceRuntimeStorage,sourcePipelines,sources,sourceControl,sourceIdentity,c10Authorization,captureOwner,capturePort:captureOwner.port,captureC04,filesPlatform,files,fileEvidence,fileRawReader,captureIntake,ingress,notesSource,modelAuthorizationHost,filesPlayback:filesAssembly.playback});
}

export interface SourceFeatureRouteDependencies {
  readonly routes:ServerRouteRegistry;
  readonly files:FilesFeatureDependencies;
  readonly capture:CaptureFeatureDependencies;
  readonly sources:SourcesFeatureDependencies;
  readonly notes:NotesFeatureDependencies;
}

export function prepareSourceFeatureRoutes(dependencies:SourceFeatureRouteDependencies){
  const {routes,files,capture,sources,notes}=dependencies;
  routes.add('mote.files',filesFeature(files));
  routes.add('mote.capture',captureFeature(capture));
  routes.add('mote.sources',sourcesFeature(sources));
  routes.add('mote.notes',notesFeature(notes));
}

export function prepareDevicesDomain(dependencies:{
  readonly foundation:ServerFoundation;readonly routes:ServerRouteRegistry;readonly resources:ServerResources;
  readonly store:Store;readonly files:FileStore;readonly reader:Parameters<typeof firstDeviceData>[2];
  readonly diagnostics:Pick<ServerDiagnostics,'record'>;readonly notesCapture:NotesCapture;
}){
  const {foundation,routes,resources,store,files,reader,diagnostics,notesCapture}=dependencies;
  const devicesSource=createDevicesSource({recordQueueSnapshot:beat=>diagnostics.record('queue.snapshot',{queueDepth:beat.queueDepth})},{
    devices:{heartbeat:beat=>store.heartbeat(beat),devices:()=>store.devices()},firstData:()=>firstDeviceData(store,files,reader),authority:notesCapture.authority,
    identity:{assertOwnDevice:(request,beat)=>notesCapture.authority.requests.assertOwnDevice(request,beat),assertOwnPlatform:(request,platform)=>notesCapture.authority.requests.assertOwnPlatform(request,platform)},
  },foundation.hostScope);
  resources.beforeClose(()=>devicesSource.quiesce('shutdown'));
  resources.defer(()=>devicesSource.close());
  devicesSource.start();
  routes.add('mote.devices',(app,scope)=>{
    devicesSource.routes(app,notesCapture.route);
    scope?.defer(()=>devicesSource.close());
  });
}
