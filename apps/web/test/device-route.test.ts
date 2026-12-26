import '@mote/shared/i18n-all';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {featuresReady} from '../src/features/bootstrap.js';
import {webFeatures} from '../src/features/registry.js';
import {readPage} from '../src/navigation.js';
import {readWorkspaceRoute} from '../src/workspace-route.js';

test('retired device routes resolve directly to unavailable without a legacy redirect shim',async()=>{
 await featuresReady;
 assert.equal(webFeatures.pages().filter(entry=>entry.id==='devices').length,0,'device settings live in the Library source bar');
 assert.equal(existsSync(fileURLToPath(new URL('../src/device-route.ts',import.meta.url))),false,'retired device-route redirect shim is removed');
 assert.equal(readPage('#/sources/devices'),'unavailable');
 assert.equal(readPage('#/connections/devices'),'unavailable','a saved old URL no longer opens a device workspace');
 assert.equal(readWorkspaceRoute('#/connections/devices?deviceId=generated-device',readPage,[],undefined).page,'unavailable');
 assert.equal(readWorkspaceRoute('#/sources/devices?deviceId=generated-device',readPage,[],undefined).page,'unavailable');
});
