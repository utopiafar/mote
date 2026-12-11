import test from 'node:test';
import assert from 'node:assert/strict';
import {modelConnection,resolveModelCapabilities,CONSERVATIVE_CONTEXT_WINDOW,validateModelOptions} from '../dist/models/provider-registry.js';
import {AgentConfigurationError} from '../dist/index.js';

test('explicit endpoints are preserved and only an omitted endpoint selects the current preset',()=>{
 assert.equal(modelConnection({protocol:'deepseek'}).baseUrl,'https://api.deepseek.com/anthropic');
 for(const baseUrl of ['https://custom.invalid/v1','https://api.deepseek.com/v1','https://api.deepseek.com'])assert.equal(modelConnection({protocol:'deepseek',baseUrl}).baseUrl,baseUrl);
});

test('explicit model context capacity is separate from the output limit',()=>{
  const capability=resolveModelCapabilities({contextWindow:8192,maxTokens:1024});
  assert.deepEqual(capability,{contextWindow:8192,maxOutputTokens:1024,contextWindowSource:'configured'});
  const fallback=resolveModelCapabilities({maxTokens:1024});
  assert.equal(fallback.contextWindow,CONSERVATIVE_CONTEXT_WINDOW);
  assert.equal(fallback.contextWindowSource,'conservative-fallback');
  assert.notEqual(fallback.contextWindow,128_000);
});

test('invalid capacity configuration is rejected instead of turning maxTokens into an input window',()=>{
  for(const options of [{contextWindow:0,maxTokens:1},{contextWindow:1024,maxTokens:1024},{contextWindow:1024,maxTokens:2048}])assert.throws(()=>resolveModelCapabilities(options),AgentConfigurationError);
  assert.throws(()=>validateModelOptions({protocol:'deepseek',contextWindow:1024,maxTokens:1024}),AgentConfigurationError);
  const largeOutput=resolveModelCapabilities({maxTokens:128_000});
  assert.equal(largeOutput.contextWindowSource,'conservative-fallback');
  assert.ok(largeOutput.contextWindow>largeOutput.maxOutputTokens);
  assert.notEqual(largeOutput.contextWindow,128_000);
  assert.doesNotThrow(()=>validateModelOptions({protocol:'deepseek',maxTokens:128_000}));
  assert.doesNotThrow(()=>validateModelOptions({protocol:'deepseek',contextWindow:131_072,maxTokens:128_000}));
  assert.doesNotThrow(()=>validateModelOptions({protocol:'codex-app-server',maxTokens:128_000}));
});
