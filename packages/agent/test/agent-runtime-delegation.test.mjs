import test from 'node:test';
import assert from 'node:assert/strict';
import {createDshRuntimeProvider} from '../dist/runtime/dsh/provider.js';
import {createCodexRuntimeProvider} from '../dist/runtime/codex/provider.js';
import {CODEX_NATIVE_DELEGATION_FEATURES, codexAppServerConfig} from '../dist/runtime/codex/launch.js';

test('HTTP (DSH) and Codex descriptors disable native delegation and keep only the Host channel', async () => {
  for (const provider of [createDshRuntimeProvider(), createCodexRuntimeProvider()]) {
    try {
      assert.equal(provider.capabilities.nativeDelegation, false);
      assert.equal(provider.capabilities.hostDelegation, true);
    } finally { await provider.close(); }
  }
});

test('Codex App Server policy keeps native subagent and team features off', () => {
  for (const serviceTier of ['default', 'fast']) {
    const config = codexAppServerConfig({workspace: false, serviceTier});
    for (const key of CODEX_NATIVE_DELEGATION_FEATURES) assert.match(config, new RegExp(`^${key} = false$`, 'm'), key);
    assert.match(config, /^web_search = "disabled"$/m);
    if (serviceTier === 'fast') assert.match(config, /^fast_mode = true$/m);
  }
});
