import type {Context,Plugin} from '@deepseek-ai/cordis';
import type {BundledCordisConfig,MotePluginRegistration} from '../plugin-center.js';
import type {BuildSelection} from './plugin-control-store.js';
import type {VoiceprintService} from '../voiceprints.js';

export const VOICEPRINT_IDENTITY_INSTANCE='voiceprint-identity';
export const voiceprintIdentitySelection={
  packageId:'mote.voiceprint-identity',version:'1.0.0',configurationRevision:0,
} as const satisfies BuildSelection;

export interface VoiceprintIdentityPort {
  state():Promise<{enabled:boolean;profiles:number;ownerState:Awaited<ReturnType<VoiceprintService['ownerAnchorStatus']>>['state']}>;
  readonly service:VoiceprintService;
}

/** Optional local processing plugin wrapping `VoiceprintService` with Mote's
 * unified Cordis `MotePluginRegistration` lifecycle. */
export function createVoiceprintIdentityPlugin(service:VoiceprintService){
  let active=true;
  const port:VoiceprintIdentityPort=Object.freeze({
    state:async()=>{
      const profiles=(await service.listProfiles()).length;
      const ownerState=(await service.ownerAnchorStatus()).state;
      const enabled=await service.isEnabled();
      return {enabled:active&&enabled,profiles,ownerState};
    },
    service,
  });

  const cordisPlugin:Plugin<BundledCordisConfig>={
    name:voiceprintIdentitySelection.packageId,
    apply(ctx:Context){
      active=true;
      ctx.effect(()=>()=>{active=false;},`${VOICEPRINT_IDENTITY_INSTANCE}:lifecycle`);
    },
  } as Plugin<BundledCordisConfig>;

  const registration:MotePluginRegistration=Object.freeze<MotePluginRegistration>({
    id:VOICEPRINT_IDENTITY_INSTANCE,
    packageId:voiceprintIdentitySelection.packageId,
    name:'Voiceprint Identity',
    version:voiceprintIdentitySelection.version,
    defaultEnabled:false,
    seedBuild:false,
    capabilities:[{id:'processing.voiceprint',state:'verified'}],
    cordisPlugin,
    isActive:()=>active,
  });

  return Object.freeze({registration,cordisPlugin,port,selection:voiceprintIdentitySelection});
}
