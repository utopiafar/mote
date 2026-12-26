import type {FastifyInstance,FastifyRequest} from 'fastify';
import {heartbeatSchema,type DeviceRecord,type Heartbeat} from '@mote/shared';
import type {PluginScope,StopReason} from '@mote/shared/plugin-contracts';
import {StoreError} from '../evidence-store.js';
import {sendConditionalJson} from '../http-etag.js';
import type {RequestAuthority} from './central-contracts.js';
import type {AuthorizationPlatform} from './authorization-platform.js';
import type {firstDeviceData} from '../first-device-data.js';
type FirstDeviceData=ReturnType<typeof firstDeviceData>;

/** Trusted request-authority members only. Request pins come from the host's bindRequest hook. */
export type DeviceRequestAuthority=Pick<AuthorizationPlatform,'bindRequest'|'releaseRequest'|'requests'>;

/** Narrow device repository. Implemented by trusted assembly over the real
 * Store; the plugin never receives the raw Store or SQL handle. */
export interface DeviceHeartbeatStore {
  heartbeat(beat:Heartbeat):Promise<{ok:boolean}>;
  devices():Promise<DeviceRecord[]>;
}

/** Collector identity checks stay in trusted assembly because platform ownership
 * is not part of the frozen RequestAuthorization contract yet. */
export interface DeviceIdentityCheck {
  assertOwnDevice(request:RequestAuthority,beat:Heartbeat):void;
  assertOwnPlatform(request:RequestAuthority,platform:Heartbeat['platform']):void;
}
export interface DeviceRouteContext {
  readonly request:(request:FastifyRequest)=>RequestAuthority|undefined;
}

export interface DeviceSourceOptions {
  /** Narrow existing diagnostics sink; no writer or trace surface is published. */
  readonly recordQueueSnapshot?:(beat:Heartbeat)=>void;
}
export interface DeviceSourceDependencies {
  readonly devices:DeviceHeartbeatStore;
  /** Owner-only view from first-device-data.ts; assembly supplies its real reads. */
  readonly firstData:()=>FirstDeviceData;
  readonly authority:DeviceRequestAuthority;
  readonly identity:DeviceIdentityCheck;
}

const unavailable=()=>new StoreError('Devices source is unavailable',503);

// Android sends an independent heartbeat every 15 minutes, even when its
// configured upload interval is shorter. Allow two expected intervals before
// reporting a lack of contact; upload receipts also advance lastSeenAt.
function contactDeadline(device:DeviceRecord):number{
  const sync=device.sync;
  if(!sync||sync.mode==='manual')return Infinity;
  const lastSeen=Date.parse(device.lastSeenAt);
  const heartbeatMinutes=15;
  const expectedMinutes=sync.mode==='realtime'?heartbeatMinutes:Math.max(heartbeatMinutes,sync.intervalMinutes);
  return Number.isFinite(lastSeen)?lastSeen+expectedMinutes*2*60_000+1:Infinity;
}

export function deviceContactLost(device:DeviceRecord,now:number):boolean{
  return now>=contactDeadline(device);
}

export function nextDeviceContactChange(devices:readonly DeviceRecord[],now:number){
  let next=Infinity;
  for(const device of devices){
    const deadline=contactDeadline(device);
    if(deadline>now)next=Math.min(next,deadline);
  }
  return Number.isFinite(next)?next:undefined;
}

/** Owns the devices HTTP contribution. Heartbeats are writes and stop at quiesce;
 * read views keep working until close. Archived device/capture rows are never
 * deleted here, so disabling the plugin cannot erase history. */
export function createDevicesSource(options:DeviceSourceOptions,dependencies:DeviceSourceDependencies,owner?:Pick<PluginScope,'assertCurrent'>){
  const {devices,firstData,authority,identity}=dependencies;
  let phase:'created'|'active'|'quiescing'|'stopped'|'disposed'='created';
  let routesInstalled=false,closing:Promise<void>|undefined;
  const currentOwner=()=>{try{owner?.assertCurrent();}catch{throw unavailable();}};
  const reading=()=>{currentOwner();if(phase!=='active'&&phase!=='quiescing')throw unavailable();};
  const writing=()=>{currentOwner();if(phase!=='active')throw unavailable();};
  const close=()=>closing??=(async()=>{phase='disposed';})();
  function routes(app:FastifyInstance,context:DeviceRouteContext){
    if(routesInstalled)throw new StoreError('Device routes are already installed',409);
    if(phase!=='created'&&phase!=='active')throw unavailable();
    routesInstalled=true;
    const pin=(request:FastifyRequest)=>{
      const value=context.request(request);
      if(!value)throw new StoreError('Owner authorization is required',401);
      // The host map can still hold a pin whose authority was released or
      // revoked after admission; every route revalidates the current authority.
      authority.requests.assertCurrent(value);
      return value;
    };
    app.post('/api/devices/heartbeat',async request=>{
      const beat=heartbeatSchema.parse(request.body),requestPin=pin(request);
      writing();
      // Collector scope still follows the existing device/platform ownership
      // rules; owner credentials skip both checks inside the trusted assembly.
      identity.assertOwnDevice(requestPin,beat);
      identity.assertOwnPlatform(requestPin,beat.platform);
      writing();authority.requests.assertCurrent(requestPin);
      const result=await devices.heartbeat(beat);
      writing();authority.requests.assertCurrent(requestPin);
      options.recordQueueSnapshot?.(beat);
      return result;
    });
    app.get('/api/devices',async(request,reply)=>{
      const requestPin=pin(request);reading();
      const items=await devices.devices(),now=Date.now();
      reading();authority.requests.assertCurrent(requestPin);
      return sendConditionalJson(request,reply,{items,nextRefreshAt:nextDeviceContactChange(items,now),disconnectedDeviceIds:items.filter(device=>deviceContactLost(device,now)).map(device=>device.deviceId)});
    });
    // Owner-only through the host's default-deny collector allowlist. This module
    // never loosens it: no collector/MCP route is registered for first data.
    app.get('/api/devices/first-data',async request=>{
      const requestPin=pin(request);reading();
      const result=await firstData();reading();authority.requests.assertCurrent(requestPin);return result;
    });
  }
  return Object.freeze({
    start(){if(phase!=='created')throw unavailable();phase='active';},
    quiesce(_reason?:StopReason){if(phase==='active')phase='quiescing';},
    stop:async(_reason?:StopReason)=>{await close();},dispose:close,close,
    /** Trusted assembly registers these on the feature child app, never globally. */
    routes,
  });
}
export type DevicesSource=ReturnType<typeof createDevicesSource>;
