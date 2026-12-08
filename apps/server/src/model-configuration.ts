import {createHash} from 'node:crypto';
import type {ModelSettings} from '@mote/shared/models';
/** Public receipt only. Transport/credential settings (API keys, headers, extraBody, timeouts)
 * never enter the semantic model fingerprint so key rotation or timeout tuning does not stall work. */
export type ModelConfiguration=import('@mote/shared/models').ModelConfigurationReceipt;
export function modelConfiguration(profileId:string,settings:ModelSettings,revision:number):ModelConfiguration {
 const {apiKey:_apiKey,headers:_headers,extraBody:_extraBody,modelRequestTimeoutMs:_reqTimeout,agentTimeoutMs:_agentTimeout,...semantic}=settings;
 const fingerprint=createHash('sha256').update(JSON.stringify({profileId,settings:semantic},(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value)).digest('hex');
 return {owner:'models',fingerprint,revision,profileId,provider:settings.provider,model:settings.model};
}
