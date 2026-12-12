import type {DeviceRecord} from '@mote/shared';

function isValidTimeZone(value:unknown):value is string {
  if(typeof value!=='string'||!value.trim()||value.length>100)return false;
  try{
    new Intl.DateTimeFormat('en-US',{timeZone:value.trim()});
    return true;
  }catch{
    return false;
  }
}

function isUtcTimeZone(zone:string){
  const upper=zone.trim().toUpperCase();
  return upper==='UTC'||upper==='ETC/UTC'||upper==='GMT'||upper==='ETC/GMT';
}

function deviceTimeZone(devices:readonly DeviceRecord[]|undefined):string|undefined {
  if(!devices?.length)return undefined;
  const sorted=[...devices].sort((a,b)=>{
    const at=Date.parse(b.lastSeenAt??'')-Date.parse(a.lastSeenAt??'');
    return Number.isFinite(at)?at:0;
  });
  for(const device of sorted){
    const raw=(device.metadata as {device?:{timeZone?:unknown}} | undefined)?.device?.timeZone;
    if(isValidTimeZone(raw)&&!isUtcTimeZone(raw))return raw.trim();
  }
  for(const device of sorted){
    const raw=(device.metadata as {device?:{timeZone?:unknown}} | undefined)?.device?.timeZone;
    if(isValidTimeZone(raw))return raw.trim();
  }
  return undefined;
}

export interface TimeZoneResolutionInput {
  readonly explicitTimeZone?:string;
  readonly actionsTimeZone?:string;
  readonly notificationsTimeZone?:string;
  readonly devices?:readonly DeviceRecord[];
  readonly systemTimeZone?:string;
}

/** Resolve the owner's effective IANA timezone without letting a default UTC
 * notifications config mask configured actions.timeZone or active device zones. */
export function resolveDefaultTimeZone(input:TimeZoneResolutionInput):string {
  if(isValidTimeZone(input.explicitTimeZone))return input.explicitTimeZone.trim();
  const actions=isValidTimeZone(input.actionsTimeZone)?input.actionsTimeZone.trim():undefined;
  const notifications=isValidTimeZone(input.notificationsTimeZone)?input.notificationsTimeZone.trim():undefined;
  const device=deviceTimeZone(input.devices);
  // Prefer explicit non-UTC owner/device timezones before falling back to UTC.
  if(actions&&!isUtcTimeZone(actions))return actions;
  if(device&&!isUtcTimeZone(device))return device;
  if(notifications&&!isUtcTimeZone(notifications))return notifications;
  if(actions)return actions;
  if(device)return device;
  if(notifications)return notifications;
  const fallback=input.systemTimeZone??Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isValidTimeZone(fallback)?fallback.trim():'UTC';
}
