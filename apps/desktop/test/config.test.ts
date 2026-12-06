import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigStore, defaultConfig, publicConfig, updateConfig, validateServerUrl } from '../src/config';

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'mote-config-test-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe('configuration security', () => {
  it('requires TLS for remote nodes and rejects URL credentials, paths and deceptive loopback names', () => {
    expect(validateServerUrl('http://127.0.0.1:47832/')).toBe('http://127.0.0.1:47832');
    expect(validateServerUrl('https://mote.example')).toBe('https://mote.example');
    for (const url of ['http://192.168.1.2', 'http://localhost.example', 'https://user:secret@host.test', 'https://host.test/api', 'https://host.test?token=secret', 'file:///etc/passwd']) expect(() => validateServerUrl(url)).toThrow();
  });
  it('requires a strong remote token and validates finite masks and cadence', () => {
    const config = defaultConfig();
    expect(() => updateConfig(config, { ...config, serverUrl: 'https://mote.example', token: 'short' })).toThrow('32');
    expect(updateConfig(config, { ...config, serverUrl: 'https://mote.example', token: 'a'.repeat(32) }).serverUrl).toBe('https://mote.example');
    expect(() => updateConfig(config, { ...config, intervalMs: 0 })).toThrow();
    expect(() => updateConfig(config, { ...config, masks: [{ x: NaN, y: 0, width: 0.2, height: 0.2 }] })).toThrow();
  });
  it('persists only an OS-encrypted token, keeps it out of public UI state and retains device identity', async () => {
    const store = new ConfigStore(directory, {
      available: () => true,
      encrypt: value => Buffer.from([...value].reverse().join('')),
      decrypt: value => [...value.toString()].reverse().join(''),
    });
    const config = { ...defaultConfig(), token: 'synthetic-secret-for-config-test' };
    await store.save(config);
    expect(await readFile(join(directory, 'config.json'), 'utf8')).not.toContain(config.token);
    const loaded = await store.load();
    expect(loaded.token).toBe(config.token);
    expect(loaded.deviceId).toBe(config.deviceId);
    expect(publicConfig(loaded)).not.toHaveProperty('token');
    expect(publicConfig(loaded).tokenConfigured).toBe(true);
  });
  it('does not silently fall back to plaintext when secure storage is unavailable', async () => {
    const store = new ConfigStore(directory, { available: () => false, encrypt: value => Buffer.from(value), decrypt: value => value.toString() });
    await expect(store.save({ ...defaultConfig(), token: 'synthetic-secret' })).rejects.toThrow('明文');
  });
  it('never reuses a token or moves queued notes/screens to a different central origin during configure', () => {
    const current = { ...defaultConfig(), token: 'old-node-only-token' };
    expect(() => updateConfig(current, { ...current, serverUrl: 'http://127.0.0.1:47999', token: undefined })).toThrow('新节点令牌');
    expect(() => updateConfig(current, { ...current, serverUrl: 'http://127.0.0.1:47999', token: 'explicit-new-node-token' }, 1)).toThrow('待传记录');
    expect(updateConfig(current, { ...current, serverUrl: 'http://127.0.0.1:47999', token: 'explicit-new-node-token' }, 0).token).toBe('explicit-new-node-token');
    expect(updateConfig(current, { ...current, token: undefined }, 2).token).toBe(current.token);
  });

});

it('persists image deduplication and renamed identity without replacing the device ID', async () => {
  const config = defaultConfig();
  const next = updateConfig(config, { ...config, imageDedupeMode: 'exact', deviceName: ' Renamed Mac ' });
  expect(next.deviceName).toBe('Renamed Mac'); expect(next.deviceId).toBe(config.deviceId);
  expect(next.imageDedupeMode).toBe('exact');
  expect(() => updateConfig(config, { ...config, imageDedupeMode: 'invalid' as any })).toThrow();
});

it('rejects old and incomplete saved configuration instead of filling fields or restoring excluded lists',async()=>{
 const store=new ConfigStore(directory,{available:()=>true,encrypt:Buffer.from,decrypt:value=>value.toString()}),config=defaultConfig();
 for(const value of [{version:1,config},{version:4,config:{...config,credentialScope:'collector'}},{version:4,config:{...config,credentialScope:'mcp'}},{version:4,config:{...config,excludedAppIds:['dev.private']}},{version:4,config:Object.fromEntries(Object.entries(config).filter(([key])=>key!=='appCollectionRules'))}]){
  const raw=JSON.stringify(value);await writeFile(join(directory,'config.json'),raw);await expect(store.load()).rejects.toThrow('Unsupported desktop storage format');expect(await readFile(join(directory,'config.json'),'utf8')).toBe(raw);
 }
});


it('retires model settings from an installed client while rejecting explicit obsolete controls',async()=>{
 const store=new ConfigStore(directory,{available:()=>true,encrypt:Buffer.from,decrypt:value=>value.toString()}), config=defaultConfig();
 const prior={version:4,config:{...config,nsfwEnabled:true,reviewPolicy:'retired fixture policy',privacyModelUrl:'http://127.0.0.1:1/review'}};
 await writeFile(join(directory,'config.json'),JSON.stringify(prior));
 const loaded=await store.load();expect(loaded.deviceId).toBe(config.deviceId);expect(loaded.uploadGate).toEqual(config.uploadGate);
 for(const key of ['nsfwEnabled','reviewPolicy','privacyModelUrl']){expect(loaded).not.toHaveProperty(key);expect(JSON.parse(await readFile(join(directory,'config.json'),'utf8')).config).not.toHaveProperty(key);}
 expect(()=>updateConfig(config,{...config,nsfwEnabled:true} as any)).toThrow('已停用');
});

it('requires every current configuration field and persists independent channels',async()=>{
 const store=new ConfigStore(directory,{available:()=>true,encrypt:Buffer.from,decrypt:value=>value.toString()}),config=defaultConfig();
 const {syncPaused:_,...incomplete}=config;await writeFile(join(directory,'config.json'),JSON.stringify({version:4,config:incomplete}));
 await expect(store.load()).rejects.toThrow('Unsupported desktop storage format');
 const selected={duration:false,screenshots:true,structured:true};await store.save({...config,defaultCollection:selected,excludedBrowserHosts:['vault.example.com'],structuredOcrEnabled:true});
 expect(await store.load()).toMatchObject({defaultCollection:selected,excludedBrowserHosts:['vault.example.com'],structuredOcrEnabled:true});
 expect(()=>updateConfig(config,{...config,syncPaused:'true'} as any)).toThrow();
});

it('retires legacy chromeOrigins (both non-empty and empty allowlists) without expanding Chrome capture',async()=>{
 const store=new ConfigStore(directory,{available:()=>true,encrypt:Buffer.from,decrypt:value=>value.toString()}),config=defaultConfig();
 const legacy={version:4,config:{...config,defaultCollection:{duration:true,screenshots:true,structured:true},appCollectionRules:{},chromeOrigins:['https://only-one-site.example']}};
 await writeFile(join(directory,'config.json'),JSON.stringify(legacy));
 const loaded=await store.load();
 expect(loaded).not.toHaveProperty('chromeOrigins');
 expect(loaded.appCollectionRules['com.google.Chrome']).toEqual({duration:true,screenshots:false,structured:false});

 const legacyEmpty={version:4,config:{...config,defaultCollection:{duration:true,screenshots:true,structured:true},appCollectionRules:{},chromeOrigins:[]}};
 await writeFile(join(directory,'config.json'),JSON.stringify(legacyEmpty));
 const loadedEmpty=await store.load();
 expect(loadedEmpty).not.toHaveProperty('chromeOrigins');
 expect(loadedEmpty.appCollectionRules['com.google.Chrome']).toEqual({duration:true,screenshots:false,structured:false});

 // Max-sized 500-rule profile without Chrome override + chromeOrigins: [] must remain loadable and fail closed!
 const maxRules:Record<string,{duration:boolean;screenshots:boolean;structured:boolean}>={};
 for(let i=0;i<500;i++)maxRules[`dev.generated.app${i}`]={duration:true,screenshots:false,structured:false};
 const legacyMax={version:4,config:{...config,defaultCollection:{duration:true,screenshots:true,structured:true},appCollectionRules:maxRules,chromeOrigins:[]}};
 await writeFile(join(directory,'config.json'),JSON.stringify(legacyMax));
 const loadedMax=await store.load();
 expect(loadedMax).not.toHaveProperty('chromeOrigins');
 expect(Object.keys(loadedMax.appCollectionRules)).toHaveLength(500);
 expect(loadedMax.defaultCollection).toEqual({duration:true,screenshots:false,structured:false});
});
