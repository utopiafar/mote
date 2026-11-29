import {randomUUID} from 'node:crypto';
import type {ServiceBinding} from '@mote/plugin-api/contracts';
import {centralServices} from '../plugins/central-contracts.js';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {MaterialStore} from '../materials.js';
import type {MaterialMemoryWork} from '../material-memory-work.js';
import type {FileStore} from '../files.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {ServerResources} from '../server-resources.js';
import type {bootstrapCentral,CentralDomainPlugin} from '../bootstrap.js';
import type {AuthorizationPlatform} from '../plugins/authorization-platform.js';
import type {ExecutionPlatform} from '../plugins/execution-platform.js';
import {fileAttachmentAvailable} from '../file-attachments.js';
import {closeSourcePlatforms} from '../platform-close-order.js';
import {registerFileRoutes} from '../file-routes.js';
import {createSourceRuntime,createSourceRuntimeFactory,sourceRuntimeContribution,sourceRuntimeDeclaration,sourceRuntimeReplacement} from '../plugins/source-runtime.js';
import {bindSourceFilesForControl,createC10AuthorizationPort,createSourceRuntimeOwner} from '../source-runtime-storage.js';
import {createCaptureOwner} from '../capture-storage.js';
import {codingSourceContribution,codingSourceDeclaration,codingSourceReplacement,createCodingSourceFactory,createCodingSourceRoutes} from '../coding-source-plugin.js';
import {createFilesSource,createFilesSourceFactory,filesSourceContribution,filesSourceDeclaration,filesSourceReplacement} from '../plugins/files-source.js';
import {createCaptureIntake,captureIntakeContribution,captureIntakeDeclaration,captureIntakeReplacement} from '../plugins/capture-intake.js';
import {createNotesSource,notesSourceContribution,notesSourceDeclaration,notesSourceReplacement,unavailableNotesSource} from '../plugins/notes-source.js';
import {c10IntegrationContribution,c10IntegrationDeclaration,c10IntegrationReplacement} from '../plugins/c10-integration.js';
import {devicesSourcePlugin,devicesFactoryContribution,devicesFactoryDeclaration,createDevicesDomainFactory,bindDevicesDomainFactory} from '../plugins/devices-domain.js';
import {firstDeviceData} from '../first-device-data.js';
import {notesFeature,type NotesCapture,type NotesFeatureDependencies} from '../features/notes.js';
import {filesFeature,type FilesFeatureDependencies} from '../features/files.js';
import {captureFeature,type CaptureFeatureDependencies} from '../features/capture.js';
import {sourcesFeature,type SourcesFeatureDependencies} from '../features/sources.js';
import {openMaterialNoteDeletion} from '../plugins/material-repository.js';
import type {FeatureRoute} from '../features/index.js';
import {contributeDomainRoutes} from '../plugins/domain-routes.js';
import {sourceUpdatePath} from '../source-routes.js';
import type {Context} from '@deepseek-ai/cordis';

/** Declared build-time domain plugins the sources assembly wires; the
 * distribution concatenates each domain's list into one selected table. */
export const plugins:readonly CentralDomainPlugin[]=Object.freeze([
  {contribution:sourceRuntimeContribution,declaration:sourceRuntimeDeclaration,replacement:sourceRuntimeReplacement},
  {contribution:codingSourceContribution,declaration:codingSourceDeclaration,replacement:codingSourceReplacement},
  {contribution:filesSourceContribution,declaration:filesSourceDeclaration,replacement:filesSourceReplacement},
  {contribution:captureIntakeContribution,declaration:captureIntakeDeclaration,replacement:captureIntakeReplacement},
  {contribution:c10IntegrationContribution,declaration:c10IntegrationDeclaration,replacement:c10IntegrationReplacement,
    components:[{id:`http:PATCH:${sourceUpdatePath}`,version:'1',surface:'command'}]},
  {contribution:notesSourceContribution,declaration:notesSourceDeclaration,replacement:notesSourceReplacement},
  {contribution:devicesFactoryContribution,declaration:devicesFactoryDeclaration,replacement:'restart'},
  devicesSourcePlugin,
]);

export interface SourcesAssemblyDependencies {
  readonly bootstrap:Awaited<ReturnType<typeof bootstrapCentral>>;
  readonly backendContext:Context;
  readonly store:Store;
  readonly materials:MaterialStore;
  readonly materialMemoryWork:MaterialMemoryWork;
  readonly executionPlatform:ExecutionPlatform;
  readonly authorizationPlatform:AuthorizationPlatform;
  readonly diagnostics:Pick<ServerDiagnostics,'measure'>;
  readonly resources:ServerResources;
}

/** SourceRuntime, SourceStore, Files, Capture and Notes construction plus the
 * source-facing platform close order app.ts previously held inline. */
export async function assembleSources(dependencies:SourcesAssemblyDependencies){
  const {bootstrap,backendContext,store,materials,materialMemoryWork,executionPlatform,authorizationPlatform,diagnostics,resources}=dependencies;
  const sourceRuntimeStorage=createSourceRuntimeOwner({store,materials,memoryWork:materialMemoryWork,execution:executionPlatform});
  const sourceRuntime=createSourceRuntime({},{port:sourceRuntimeStorage.port});
  const sourceRuntimeOwner=await bootstrap.host.install({identity:{packageId:'mote.source-runtime',installationId:'build:source-runtime@1.0.0',instanceId:'source-runtime',activationId:randomUUID(),host:bootstrap.snapshot().host},
    contributions:[sourceRuntimeDeclaration],factory:createSourceRuntimeFactory(sourceRuntime)});
  resources.defer(()=>sourceRuntimeOwner.close('disabled'));
  const sourcePipelines=sourceRuntimeStorage.ownerRuntime();
  const sources=sourceRuntimeStorage.sourceStoreForAssembly();
  const sourceControl=sourceRuntimeStorage.sourceControlForAssembly(),sourceIdentity=sourceRuntimeStorage.sourceIdentityForAssembly();
  const codingRoutes=createCodingSourceRoutes(sourcePipelines),codingFeature:FeatureRoute={id:'mote.coding',mount:app=>codingRoutes.mount(app)};
  if(bootstrap.selectsFeature('mote.coding'))contributeDomainRoutes(backendContext,{'mote.coding':{mount:codingFeature.mount}});
  const codingSourceOwner=await bootstrap.host.install({identity:{packageId:'mote.coding-source',installationId:'build:coding-source@1.0.0',instanceId:'coding-source',activationId:randomUUID(),host:bootstrap.snapshot().host},
    contributions:[codingSourceDeclaration],factory:createCodingSourceFactory({runtime:sourcePipelines,sources,store},codingRoutes)});
  resources.defer(()=>codingSourceOwner.close('disabled'));
  let filesForAccess:FileStore|undefined;
  const filesPlatform=createFilesSource({store,sources,archivedFiles:bootstrap.vault.archivedFiles,registerRoutes:registerFileRoutes,rawAccess:{
    mayReadFileVersion:(_sourceId,id)=>{try{const current=filesForAccess;if(!current)return false;const version=current.version(id);return Boolean(version.object_hash&&store.evidence([id]).length&&fileAttachmentAvailable(store,id)&&!store.db.prepare('SELECT deleted FROM source_heads WHERE source_id=? AND external_id=?').get(version.source_id,version.external_id)?.deleted);}catch{return false;}},
    mayReadArchivedFile:()=>false,mayListSourceFiles:()=>false,mayListArchivedFiles:()=>false,
  }});
  const filesSelected=bootstrap.selectsPlugin(filesSourceContribution.id);
  if(!filesSelected&&bootstrap.selectsFeature('mote.files'))throw new StoreError('Required plugin files-source is not selected for mote.files',503);
  let fileOriginalBinding:ServiceBinding|undefined;
  if(filesSelected){
    const handle=await bootstrap.host.install({
      identity:{packageId:'mote.files-source',installationId:'build:files-source@1.0.0',instanceId:'files-source',activationId:randomUUID(),host:bootstrap.snapshot().host},
      contributions:[filesSourceDeclaration],factory:createFilesSourceFactory(filesPlatform,binding=>{fileOriginalBinding=binding;}),
    });
    resources.defer(()=>handle.close('shutdown'));
  }else{
    // Capture/Notes still use the underlying file repository in a build
    // without the Files feature, but it doesn't publish a plugin service.
    resources.defer(()=>filesPlatform.close());
    await filesPlatform.prepare();filesPlatform.start();
  }
  const filesAssembly=filesPlatform.assemblyForRoutes(),files=filesAssembly.files,fileEvidence=filesAssembly.evidence;
  let fileRawReader=filesAssembly.originalRead;
  if(filesSelected){
    if(!fileOriginalBinding)throw new StoreError('Files source original-read service was not provided',503);
    const lease=await bootstrap.host.acquire(centralServices.fileOriginalRead,fileOriginalBinding);
    resources.defer(()=>lease.release());fileRawReader=lease.value;
  }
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
  const notesSelected=bootstrap.selectsPlugin('notes-source');
  if(!notesSelected&&bootstrap.selectsFeature('mote.notes'))throw new StoreError('Required plugin notes-source is not selected for mote.notes',503);
  const notesSource=notesSelected?createNotesSource({page:args=>store.list({...args,source:'note'}),attribution:record=>materials.contextForEvidence(record),evidence:ids=>store.evidence(ids),deleteNote:id=>store.delete(id),noteDeletion:openMaterialNoteDeletion(store,materials)}):unavailableNotesSource();
  await notesSource.prepare();notesSource.start();resources.defer(()=>notesSource.close());
  materialMemoryWork.inputs.onOriginalInput=(input,automatic)=>modelAuthorizationHost.source(input,automatic);
  // sourceRuntime, capture and files slices.
  return Object.freeze({sourceRuntime,sourceRuntimeStorage,sourcePipelines,sources,sourceControl,sourceIdentity,c10Authorization,captureOwner,capturePort:captureOwner.port,captureC04,filesPlatform,files,fileEvidence,fileRawReader,captureIntake,ingress,notesSource,modelAuthorizationHost,filesPlayback:filesAssembly.playback});
}

export interface SourceFeatureRouteDependencies {
  readonly bootstrap:Awaited<ReturnType<typeof bootstrapCentral>>;
  readonly backendContext:Context;
  readonly files:FilesFeatureDependencies;
  readonly capture:CaptureFeatureDependencies;
  readonly sources:SourcesFeatureDependencies;
  readonly notes:NotesFeatureDependencies;
}

/** Register the source-owned HTTP surfaces in the one selected route table.
 * The common collector mounts only ids present in the pinned distribution;
 * an omitted feature never constructs its factory, table, timer or handler. */
export function prepareSourceFeatureRoutes(dependencies:SourceFeatureRouteDependencies){
  const {bootstrap,backendContext,files,capture,sources,notes}=dependencies;
  if(bootstrap.selectsFeature('mote.files'))contributeDomainRoutes(backendContext,{'mote.files':{mount:filesFeature(files).mount}});
  if(bootstrap.selectsFeature('mote.capture'))contributeDomainRoutes(backendContext,{'mote.capture':{mount:captureFeature(capture).mount}});
  if(bootstrap.selectsFeature('mote.sources'))contributeDomainRoutes(backendContext,{'mote.sources':{mount:sourcesFeature(sources).mount}});
  if(bootstrap.selectsFeature('mote.notes')&&bootstrap.selectsPlugin('notes-source'))contributeDomainRoutes(backendContext,{'mote.notes':{mount:notesFeature(notes).mount}});
}

/** Only narrow device operations and the existing request authority enter the
 * constructor closure. Vault, files and evidence retain their original owners. */
export async function prepareDevicesDomain(dependencies:{
 readonly bootstrap:Awaited<ReturnType<typeof bootstrapCentral>>;readonly resources:ServerResources;
 readonly store:Store;readonly files:FileStore;readonly reader:Parameters<typeof firstDeviceData>[2];
 readonly diagnostics:Pick<ServerDiagnostics,'record'>;readonly notesCapture:NotesCapture;
}){
 const {bootstrap,resources,store,files,reader,diagnostics,notesCapture}=dependencies;
 if(!bootstrap.selectsFeature('mote.devices')||!bootstrap.selectsPlugin(devicesSourcePlugin.contribution.id))return;
 const factory=createDevicesDomainFactory({recordQueueSnapshot:beat=>diagnostics.record('queue.snapshot',{queueDepth:beat.queueDepth})},{
  devices:{heartbeat:beat=>store.heartbeat(beat),devices:()=>store.devices()},firstData:()=>firstDeviceData(store,files,reader),authority:notesCapture.authority,
  identity:{assertOwnDevice:(request,beat)=>notesCapture.authority.requests.assertOwnDevice(request,beat),assertOwnPlatform:(request,platform)=>notesCapture.authority.requests.assertOwnPlatform(request,platform)},
 },notesCapture.route);
 await bindDevicesDomainFactory(bootstrap,resources,factory);
}
