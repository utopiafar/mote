import {describe,expect,it} from 'vitest';
import {collectionForApp,DEFAULT_EXCLUDED_APP_IDS,normalizeAppCollectionRules,normalizeCollectionMode,permitsVisibleContent} from '../src/app-collection';
import {defaultConfig,updateConfig} from '../src/config';
import {matchesExcludedBrowserHost,normalizeExcludedBrowserHosts} from '../src/browser-policy';
const off={duration:false,screenshots:false,structured:false};
const allOn={duration:true,screenshots:true,structured:true};
describe('independent collection policy',()=>{
 it('defaults to blacklist mode with built-in password manager exclusions and exact per-app overrides',()=>{
  const base=defaultConfig();
  expect(base.defaultCollection).toEqual(allOn);
  for(const id of DEFAULT_EXCLUDED_APP_IDS)expect(collectionForApp(id,base)).toEqual(off);
  const config={...base,appCollectionRules:{'dev.private':off,'dev.screen':{...off,screenshots:true}}};
  expect(collectionForApp('dev.normal',config)).toEqual(allOn);
  expect(collectionForApp('dev.screen',config)).toEqual({...off,screenshots:true});
  expect(collectionForApp('dev.private',config)).toEqual(off);
  expect(collectionForApp('dev.private.other',config)).toEqual(allOn);
 });
 it('fails closed for unknown foregrounds and unknown visible windows under every policy',()=>{
  const config={...defaultConfig(),defaultCollection:allOn};
  expect(collectionForApp(undefined,config)).toEqual(off);expect(collectionForApp('dev.mote.unknown-foreground',config)).toEqual(off);
  expect(permitsVisibleContent([],true,config)).toBe(false);
  expect(permitsVisibleContent(['dev.app'],false,config)).toBe(true);
  expect(permitsVisibleContent(['dev.app','dev.private'],false,{...config,appCollectionRules:{'dev.private':{duration:true,screenshots:false,structured:true}}})).toBe(false);
 });
 it('rejects legacy modes, missing/extra keys and malformed per-app grants',()=>{
  for(const value of ['content','activity','off',{}, {...off,duration:'true'}, {...off,content:true}])expect(()=>normalizeCollectionMode(value)).toThrow();
  for(const rules of [[],{'dev.app':'content'},{'':off},JSON.parse('{"__proto__":{"duration":true,"screenshots":true,"structured":true}}')])expect(()=>normalizeAppCollectionRules(rules)).toThrow();
  expect(()=>updateConfig(defaultConfig(),{...defaultConfig(),uiPageMode:'page_only'} as never)).toThrow();
  for(const key of ['defaultCollection','appCollectionRules'])expect(()=>updateConfig(defaultConfig(),{...defaultConfig(),[key]:null} as never)).toThrow();
 });
 it('normalizes excluded browser hosts and matches exact or subdomain hosts (failing closed on malformed URLs)',()=>{
  expect(normalizeExcludedBrowserHosts(['*.Bank.Example.com.', 'vault.local', 'bank.example.com'])).toEqual(['bank.example.com', 'vault.local']);
  for(const value of [['https://bank.example'], ['bad host'], [''], Array(201).fill('a.test')])expect(()=>normalizeExcludedBrowserHosts(value)).toThrow();
  expect(matchesExcludedBrowserHost('https://sub.bank.example.com/account', ['bank.example.com'])).toBe(true);
  expect(matchesExcludedBrowserHost('https://bank.example.com/', ['bank.example.com'])).toBe(true);
  expect(matchesExcludedBrowserHost('https://notbank.example.com/', ['bank.example.com'])).toBe(false);
  expect(matchesExcludedBrowserHost('not-a-valid-url', ['bank.example.com'])).toBe(true);
 });
});
