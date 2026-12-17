import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeWorkspaceView, workspacePath } from '../src/plugins/assistant-workbench';
import { pluginInstanceActions, pluginInstanceDescriptor, pluginInstanceInvoker } from '../src/features/runtime';
import type { PluginInstanceView } from '@mote/shared';

test('decodeWorkspaceView enforces strict workbench envelope and command directory parity', () => {
  const request = { template: 'project' as const, scope: { kind: 'all' as const } };
  const value = {
    request,
    descriptor: {
      id: 'assistant.workbench.project',
      kind: 'declarative-view',
      apiVersion: '1',
      platforms: ['web', 'mac', 'android'],
      presentation: { labelKey: 'project', i18nNamespace: 'mote' },
      commands: [{ id: 'refresh', apiVersion: '1' }],
    },
    spec: {
      components: [
        { type: 'detail', fields: [{ key: 'goal', labelKey: 'goal' }] },
        { type: 'action', command: 'refresh', labelKey: 'refresh' },
      ],
    },
    data: { goal: 'Ship unification' },
    commands: [{ id: 'refresh', apiVersion: '1' }],
  };
  assert.deepEqual(decodeWorkspaceView(JSON.parse(JSON.stringify(value))).request.scope, request.scope);
  assert.ok(workspacePath(request).startsWith('/api/assistant/workbench?'));
  assert.throws(() => decodeWorkspaceView({ ...value, request: { ...request, template: 'script' } }));
  assert.throws(() => decodeWorkspaceView({ ...value, request: { ...request, queryRef: 'x' } }));
  assert.throws(() => decodeWorkspaceView({ ...value, spec: { components: [{ type: 'script', source: 'x()' }] } }), /unknown component|Invalid object fields/);
  assert.throws(() => decodeWorkspaceView({ ...value, spec: { components: [{ type: 'action', command: 'send-message', labelKey: 'send' }] } }), /undeclared/);
  assert.throws(() => decodeWorkspaceView({ ...value, commands: [{ id: 'refresh', apiVersion: '2' }] }));
  assert.throws(() => decodeWorkspaceView({ ...value, commands: [] }), /command directory/);
});

test('pluginInstanceActions exposes only domain-allowed commands and passes exact revision', async () => {
  const instance = {
    id: 'inst-1',
    packageId: 'pkg-1',
    name: 'Fixture',
    scope: 'default',
    revision: 7,
    desired: true,
    observed: 'ready',
    configuration: {},
    allowedActions: ['configure', 'disable', 'check'],
    capabilities: [],
    issues: [],
  } as unknown as PluginInstanceView;
  assert.deepEqual(pluginInstanceActions(instance), ['check', 'disable']);
  assert.deepEqual(pluginInstanceDescriptor(instance).commands, [
    { id: 'check', apiVersion: '1' },
    { id: 'disable', apiVersion: '1' },
  ]);
  const calls: Array<[string, number]> = [];
  const invoke = pluginInstanceInvoker(instance, (path, revision) => { calls.push([path, revision]); });
  await invoke({ id: 'disable' });
  assert.deepEqual(calls, [['/api/plugin-instances/inst-1/disable', 7]]);
});
