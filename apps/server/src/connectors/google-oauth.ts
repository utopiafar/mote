import {join} from 'node:path';
import {OAuth2Client} from 'google-auth-library';
import {ArchivedFileStore} from '../archived-files.js';
import type {SourceStore} from '../sources.js';
import {gmailSyncState,type GmailSyncState} from './gmail-state.js';
import {ConnectorError,type ConnectorConfig,type ConnectorContext} from './types.js';

export type GoogleOAuth = Pick<OAuth2Client,'generateCodeVerifierAsync'|'generateAuthUrl'|'getToken'|'setCredentials'|'getAccessToken'|'credentials'>;
export interface GoogleDependencies {oauthFactory?:()=>GoogleOAuth;fetch?:typeof fetch;clock?:()=>number}
export type GoogleOAuthConfiguration = Pick<ConnectorConfig,'googleClientId'|'googleClientSecret'|'googleRedirectUri'|'syncIntervalMs'>;

/** Calendar synchronization receives only its source operations and OAuth settings. */
export interface GoogleCalendarContext {
  directory:string;
  configuration:GoogleOAuthConfiguration;
  sources:Pick<SourceStore,'register'|'update'|'getSource'|'withSyncScope'|'getItem'|'upsert'|'listItems'|'reportStatus'>;
}

/** Project runtime objects as well as types; Gmail never receives the global Store or credentials. */
export interface GmailContext {
  directory:string;
  configuration:GoogleOAuthConfiguration;
  sources:Pick<SourceStore,'register'|'update'|'getSource'|'withSyncScope'|'getItem'|'upsert'|'upsertBatch'|'reportStatus'>;
  archives:Pick<ArchivedFileStore,'read'|'get'|'put'|'attach'>;
  syncState:GmailSyncState;
}

export function googleConfigured(config?:GoogleOAuthConfiguration):boolean {
  return Boolean(config?.googleClientId&&config.googleClientSecret&&config.googleRedirectUri);
}

export function createGoogleOAuth(config:GoogleOAuthConfiguration|undefined,dependencies:GoogleDependencies={}):GoogleOAuth {
  if(!googleConfigured(config))throw new ConnectorError('google_not_configured',503);
  return dependencies.oauthFactory?.()??new OAuth2Client({
    clientId:config!.googleClientId,
    clientSecret:config!.googleClientSecret,
    redirectUri:config!.googleRedirectUri,
    transporterOptions:{timeout:20000},
  });
}

export async function readGoogleJson<T>(
  response:Response,
  codes:{tooLarge:string;invalid:string},
  check?:()=>void,
):Promise<T> {
  const reader=response.body?.getReader(),chunks:Uint8Array[]=[];
  let bytes=0;
  if(reader)try{
    while(true){
      const part=await reader.read();
      if(part.done)break;
      bytes+=part.value.byteLength;
      if(bytes>8*1024*1024){
        await reader.cancel();
        throw new ConnectorError(codes.tooLarge,413);
      }
      chunks.push(part.value);
    }
  }finally{reader.releaseLock();}
  check?.();
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;}catch{throw new ConnectorError(codes.invalid,502);}
}

function googleBase(context:Pick<ConnectorContext,'config'>){
  const configuration=context.config.connectors;
  return {
    directory:configuration?.directory??join(context.config.dataDir,'connectors'),
    configuration:{
      googleClientId:configuration?.googleClientId,
      googleClientSecret:configuration?.googleClientSecret,
      googleRedirectUri:configuration?.googleRedirectUri,
      syncIntervalMs:configuration?.syncIntervalMs,
    },
  };
}

export function googleCalendarContext(context:Pick<ConnectorContext,'sources'|'config'>):GoogleCalendarContext {
  const {sources}=context;
  return {
    ...googleBase(context),
    sources:{
      register:sources.register.bind(sources),
      update:sources.update.bind(sources),
      getSource:sources.getSource.bind(sources),
      withSyncScope:sources.withSyncScope.bind(sources),
      getItem:sources.getItem.bind(sources),
      upsert:sources.upsert.bind(sources),
      listItems:sources.listItems.bind(sources),
      reportStatus:sources.reportStatus.bind(sources),
    },
  };
}

export function gmailContext(context:Pick<ConnectorContext,'store'|'sources'|'config'>):GmailContext {
  const archives=new ArchivedFileStore(context.store),syncState=gmailSyncState(context.store);
  const {sources}=context;
  return {
    ...googleBase(context),
    sources:{
      register:sources.register.bind(sources),
      update:sources.update.bind(sources),
      getSource:sources.getSource.bind(sources),
      withSyncScope:sources.withSyncScope.bind(sources),
      getItem:sources.getItem.bind(sources),
      upsert:sources.upsert.bind(sources),
      upsertBatch:sources.upsertBatch.bind(sources),
      reportStatus:sources.reportStatus.bind(sources),
    },
    archives:{
      read:archives.read.bind(archives),
      get:archives.get.bind(archives),
      put:archives.put.bind(archives),
      attach:archives.attach.bind(archives),
    },
    syncState,
  };
}
