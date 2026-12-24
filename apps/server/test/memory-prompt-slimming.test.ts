import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assembleHostContext, originalEvidenceReceipt, type QueryInput } from '@mote/agent';
import { materialId } from '../src/materials.js';
import type { MemoryStore } from '../src/memory.js';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import type { MemoryPipelineQuery } from '../src/memory-pipeline.js';
import { generatedMemoryOutput } from './fixtures/memory-planning.js';
import { withFixtureOwnerModelWork } from './fixtures/model-authorization.js';
import type { MemoryWorkMember } from '../src/memory-work-contract.js';

const at = '2026-11-01T08:00:00Z';

type Call = { phase: string; input: MemoryPipelineQuery; promptCharacters: number };

async function renderPrompt(input: QueryInput, memories: MemoryStore): Promise<number> {
  const records = new Map((await memories.readEvidence(input.evidenceIds ?? [])).map(record => [record.id, record]));
  const seeds = (input.evidenceRanges ?? []).map(range => originalEvidenceReceipt(records.get(range.id)!, range.offset, range.length, input.timeZone));
  return assembleHostContext(input, seeds, 16_384).prompt.length;
}

function work(input: MemoryPipelineQuery) {
  return input.taskContext!.memoryWork as {
    members: MemoryWorkMember[];
    contextMembers: MemoryWorkMember[];
    authorizedMembers: MemoryWorkMember[];
  };
}

// This journey renders both versions of every batch across 128 authorized originals.
test('eight Materials keep each split batch prompt local without weakening coverage or evidence authorization', {timeout:240_000}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-memory-prompt-slimming-'));
  const config: ConfigurationPlatformOptions = {
    path: join(directory, 'mote.yaml'), privateCredential: { token: 'generated-prompt-owner', tokenPath: 'generated' },
    initialDocument: {
      version: 1, revision: 0, storage: { dataDir: directory, maxExportBytes: 1_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] }, execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: 'generated', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high', maxTokens: 16_384, contextWindow: 200_000 },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { enabled: false },
    },
  };
  const node = await buildApp(config, {
    backgroundWorker: false,
    createModelAgent: async (_settings, _reader, host) => ({
      configured: true, close: async () => {},
      query: input => host!.runModel!(async () => query(input as MemoryPipelineQuery), input.signal),
    }),
  });
  await node.app.ready();
  const { store, sources, materials, memories } = node;
  const calls: Call[] = [];
  let rejectedOutsideRead = false;
  const query = async (input: MemoryPipelineQuery) => {
    const phase = input.traceContext!.phase!;
    calls.push({ phase, input, promptCharacters: await renderPrompt(input, memories) });
    if (phase === 'extract' && !rejectedOutsideRead) {
      const outside = await sources.upsert('generated-prompt', {
        externalId: 'outside', revision: '1', text: 'Generated original outside the authorized job.', observedAt: at, kind: 'file', layer: 'original',
      });
      const denied = {
        answer: generatedMemoryOutput(input), runId: randomUUID(), trace: [], citations: [],
        evidenceReadRanges: [{ id: outside.id, offset: 0, length: 1 }],
      };
      const validation = input.validateOutput!(denied);
      assert.ok(validation instanceof Promise, 'the validator must check the current evidence scope asynchronously');
      await assert.rejects(validation, /context|evidence|authorization|selection/i);
      rejectedOutsideRead = true;
    }
    return { answer: generatedMemoryOutput(input), runId: randomUUID(), trace: [], citations: [] };
  };
  const pipeline = node.memoryPipeline;
  t.after(async () => { await node.app.close(); rmSync(directory, { recursive: true, force: true }); });

  await sources.register({ id: 'generated-prompt', name: 'Generated prompt source', kind: 'custom', deviceId: 'generated', platform: 'import' });
  const evidenceIds: string[] = [];
  const packageInputs = [];
  for (let index = 0; index < 8; index++) {
    const externalId = `material-${index}`;
    const originals = [];
    for (let block = 0; block < 16; block++) {
      const text = `Generated deep-reading passage ${index}-${block}: ${'local evidence remains exact and independently reviewed. '.repeat(3)}`;
      originals.push({
        original: await sources.upsert('generated-prompt', {
          externalId: `${externalId}-${block}`, revision: '1', title: `Generated Material ${index}.${block}`,
          text, observedAt: at, kind: 'file', layer: 'original',
        }),
        text,
      });
    }
    const blockIds = originals.map((_, block) => `body-${block}`);
    const material = await materials.publish({
      id: materialId('generated-prompt', externalId), kind: 'mote.note', schemaVersion: 1, title: `Generated Material ${index}`,
      origin: { sourceId: 'generated-prompt', externalId, deviceId: 'generated', firstAt: at, lastAt: at },
      members: originals.map(({ original }) => ({ id: original.id, kind: 'capture', ref: `capture:${original.id}` })),
      blocks: originals.map(({ original, text }, block) => ({ id: blockIds[block], kind: 'text' as const, format: 'plain' as const, text, memberIds: [original.id] })),
      artifacts: [{ key: 'source-body', state: 'ready', blockIds }, { key: 'material', state: 'ready', blockIds }],
      coverage: { state: 'complete' }, fidelity: { state: 'lossless' }, retention: { original: 'retained', policy: 'keep' },
    });
    const selected = (await materials.input(material.ref, ['source-body']))!;
    evidenceIds.push(...selected.evidenceIds);
    packageInputs.push({
      materialId: material.id, ref: material.ref, sourceId: 'generated-prompt', inputKey: externalId,
      scope: 'memory.default', contextTime: at, fingerprint: selected.fingerprint,
    });
  }
  assert.equal(packageInputs.length, 8);
  assert.equal((await memories.readCurrentEvidence(evidenceIds)).length, 128);
  const job = await pipeline.create({
    evidenceIds,
    batchCharacters: 1_000,
    recipes: [{ id: 'mote.personal-memory', version: '5' }],
    workPackage: {
      id: 'generated-eight-material-package', goal: 'Inspect eight independent generated Materials',
      instruction: 'Preserve exact anchors and independent attribution for every target.', inputs: packageInputs,
    },
  });
  assert.ok(job.totalBatches > 1, `expected multiple batches, received ${job.totalBatches}`);
  const done = await withFixtureOwnerModelWork(node, () => pipeline.run(job.id));
  assert.equal(done.status, 'completed', JSON.stringify(done.batches.map(batch => ({ status: batch.status, error: batch.errorCode }))));
  assert.equal(rejectedOutsideRead, true);

  const extracts = calls.filter(call => call.phase === 'extract');
  const allAuthorized = new Map<string, MemoryWorkMember>();
  const allProcessingEvidence: Record<string, string> = {};
  const allMaterialInputs = new Map<string, NonNullable<QueryInput['processingMaterialInputs']>[number]>();
  for (const call of extracts) {
    for (const member of work(call.input).authorizedMembers) allAuthorized.set(member.key, member);
    Object.assign(allProcessingEvidence, call.input.processingEvidence);
    for (const pin of call.input.processingMaterialInputs ?? []) allMaterialInputs.set(pin.fingerprint, pin);
  }
  const reductions: number[] = [];
  const beforeCharacters: number[] = [];
  const afterCharacters: number[] = [];
  for (const call of extracts) {
    const current = work(call.input);
    const localKeys = new Set([...current.members, ...current.contextMembers].map(member => member.key));
    const legacyInput: MemoryPipelineQuery = {
      ...call.input,
      processingEvidence: allProcessingEvidence,
      processingMaterialInputs: [...allMaterialInputs.values()],
      evidenceReadRanges: [...allAuthorized.values()].map(({ id, offset, length }) => ({ id, offset, length })),
      evidenceReadRangeFormat: 'paged',
      taskContext: {
        ...call.input.taskContext!,
        memoryWork: { ...current, authorizedMembers: [...allAuthorized.values()] },
      },
    };
    const before = await renderPrompt(legacyInput, memories);
    const after = call.promptCharacters;
    reductions.push(1 - after / before);
    beforeCharacters.push(before);
    afterCharacters.push(after);
    assert.deepEqual(new Set(current.authorizedMembers.map(member => member.key)), localKeys);
    assert.deepEqual(new Set(call.input.evidenceReadRanges!.map(range => `${range.id}:${range.offset}:${range.length}`)), new Set([...allAuthorized.values()].map(member => `${member.id}:${member.offset}:${member.length}`)));
    assert.ok(after <= before * 0.6, `prompt reduction must be at least 40% (${before} -> ${after})`);
    assert.ok(current.members.every((member, index) => member.anchor === `T${String(index + 1).padStart(2, '0')}`));
  }
  assert.equal(extracts.length, done.totalBatches);
  assert.equal(done.batches.flatMap(batch => batch.coverage ?? []).length, evidenceIds.length);
  assert.deepEqual(new Set(extracts.flatMap(call => work(call.input).members.map(member => member.id))), new Set(evidenceIds));
  assert.ok(done.batches.every(batch => batch.reviewReceipt?.decision === 'independent'));
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n, evidenceIds.length);
  t.diagnostic(`${extracts.length} batches; rendered Prompt ${Math.min(...beforeCharacters)}-${Math.max(...beforeCharacters)} -> ${Math.min(...afterCharacters)}-${Math.max(...afterCharacters)} characters; minimum reduction ${(100 * Math.min(...reductions)).toFixed(1)}%`);
});
