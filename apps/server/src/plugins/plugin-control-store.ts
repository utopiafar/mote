import type {PluginPackageView,PluginInstanceView} from '@mote/shared';
import type {PluginCrashLoopGuard} from './plugin-guardrails.js';
import type {PluginManifest,ResolvedPluginRelease} from '../plugin-release.js';

export interface PluginCommand {readonly operationId:string;readonly expectedRevision:number}
/** An acknowledgement of a committed control intent, not proof of a remote effect. */
export interface PluginCommandReceipt {readonly operationId:string;readonly kind:string;readonly revision:number}
export interface BuildSelection {readonly packageId:string;readonly version:string;readonly configurationRevision:number}
export type BuildObserved='queued'|'starting'|'active'|'stopped'|'blocked'|'restart_required'|'draining';
/** One durable build/instance record. Native builds select a trusted host
 * contribution; worker packages retain their release artifact and configured
 * instance in the same record instead of separate package/instance tables. */
export interface BuildInstance {
  readonly id:string;readonly packageId:string;readonly installationId:string;
  revision:number;desired:BuildSelection|null;retired:boolean;
  observed:BuildObserved;
  blockers:string[];operationId:string;
  /** Worker activation retained for draining despite desired becoming null. */
  activeSelection?:BuildSelection|null;
  /** Persisted declarative configuration for configurable host/bundled plugins. */
  configuration?:Record<string,string|number|boolean>;
  configurationRevision?:number;
  readonly kind?:'native'|'package'|'instance';
  readonly version?:string;
  readonly package?:BuildPackageRecord;
  readonly instance?:BuildInstanceRecord;
}
export interface BuildPackageRecord {
  installationId:string;view:PluginPackageView;manifest:PluginManifest;directory?:string;previewId:string;
}
export interface BuildInstanceRecord {view:PluginInstanceView;configurationId?:string;stepId?:string}

/** Intent and read capabilities supplied by the Vault owner. No database, Store
 * or namespace chooser is part of the control consumer's value. */
export interface PluginControlStore {
  revision():Promise<number>;
  bump():Promise<void>;
  command(kind:string,input:PluginCommand,revision:()=>number|Promise<number>,apply:()=>void|Promise<void>):Promise<boolean>;
  receipt(operationId:string):Promise<PluginCommandReceipt|undefined>;
  build(id:string):Promise<BuildInstance|undefined>;
  /** Trusted runtime-only selection guard. Returns committed snapshots for
   * synchronous Cordis traps, never a database capability. */
  observeBuild(id:string):Promise<()=>BuildInstance|undefined>;
  builds():Promise<BuildInstance[]>;
  saveBuild(value:BuildInstance):Promise<void>;
}

/** Trusted assembly only. Release previews, boot and publication are never
 * part of the control port delegated to a connector or settings client. */
export interface PluginControlRuntime extends PluginControlStore {
  readonly boot:Pick<PluginCrashLoopGuard,'isDisabled'|'beginBoot'|'finishBoot'|'abortBoot'|'reset'|'state'>;
  savePreview(value:ResolvedPluginRelease):Promise<void>;
  preview(id:string):Promise<ResolvedPluginRelease>;
  publishActivation(apply:()=>Promise<void>):Promise<void>;
  onCommitted(effect:()=>void):void;
}

export function pluginControlPort(runtime:PluginControlStore):PluginControlStore {
  const {revision,bump,command,receipt,build,observeBuild,builds,saveBuild}=runtime;
  return Object.freeze({revision,bump,command,receipt,build,observeBuild,builds,saveBuild});
}
