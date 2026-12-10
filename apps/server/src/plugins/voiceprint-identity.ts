import type {ManifestContribution} from '@mote/plugin-api';
import {serviceContract,type PluginLifecycle,type ServiceContract,type StopReason} from '@mote/plugin-api/contracts';
import type {HostPluginContext} from '@mote/plugin-host';
import type {TrustedPluginBuild} from '../plugin-center.js';
import type {BuildSelection} from './plugin-control-store.js';
import type {VoiceprintService} from '../voiceprints.js';

export const VOICEPRINT_IDENTITY_INSTANCE='voiceprint-identity';
export const voiceprintIdentitySelection={
  packageId:'mote.voiceprint-identity',version:'1.0.0',configurationRevision:0,
} as const satisfies BuildSelection;

export interface VoiceprintIdentityPort {
  state():{enabled:boolean;profiles:number;ownerState:ReturnType<VoiceprintService['ownerAnchorStatus']>['state']};
  readonly service:VoiceprintService;
}

export const voiceprintIdentityContract:ServiceContract<VoiceprintIdentityPort>=serviceContract<VoiceprintIdentityPort>('mote.voiceprint-identity','1');
export const voiceprintIdentityContribution={
  id:'voiceprint-identity',version:voiceprintIdentitySelection.version,surface:'processing',runtime:'host',
  provides:[{kind:'service',id:voiceprintIdentityContract.id,apiVersion:voiceprintIdentityContract.apiVersion,cardinality:'single'}],
} as const satisfies ManifestContribution;

/** Optional trusted plugin build wrapping VoiceprintService with Mote's standard
 * PluginCenter lifecycle & HostScope fencing (parallel to local-image-processing). */
export function createVoiceprintIdentityPlugin(service:VoiceprintService){
  let active=true;
  const port:VoiceprintIdentityPort=Object.freeze({
    state:()=>({
      enabled:active&&service.isEnabled(),
      profiles:service.listProfiles().length,
      ownerState:service.ownerAnchorStatus().state,
    }),
    service,
  });

  const factory=(context:HostPluginContext):PluginLifecycle=>{
    let disposed=false;
    const scope=context.scope;
    const stop=(_reason?:StopReason)=>{active=false;};
    const dispose=()=>{if(disposed)return;disposed=true;active=false;};
    scope.defer(dispose);
    return {
      prepare(){scope.assertCurrent();},
      start(){
        scope.assertCurrent();
        if(!disposed){
          context.provide(voiceprintIdentityContribution.id,voiceprintIdentityContract,port);
          active=true;
        }
      },
      quiesce(){active=false;},
      stop,
      dispose,
    };
  };

  const build:TrustedPluginBuild=Object.freeze({
    packageId:voiceprintIdentitySelection.packageId,
    version:voiceprintIdentitySelection.version,
    replacement:'hot',
    contribution:voiceprintIdentityContribution,
    factory,
  });

  return Object.freeze({build,port,factory,selection:voiceprintIdentitySelection,contract:voiceprintIdentityContract,contribution:voiceprintIdentityContribution});
}
