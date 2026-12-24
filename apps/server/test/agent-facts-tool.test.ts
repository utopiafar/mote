import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import sharp from 'sharp';
import type {AppLayoutParseInput, CaptureInput, StructuredMobileFact} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {EvidenceExposurePolicy} from '../src/evidence-exposure.js';
import {createEvidenceReaderForAssembly} from '../src/evidence-reader.js';
import {installAgentReadTools} from '../src/plugins/agent-read-tools.js';
import {sourceScopedReader} from '../src/query-source-scope.js';
import {publishMobileLayoutOutputs} from '../src/mobile-layout-parsers/outputs.js';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {pinContextTools, releaseContextTools} from '../../../packages/agent/dist/tool-contributions.js';
import {hostFixture} from '../../../packages/agent/test/fixtures/read-pack-host.mts';

const RANGE = {after: '2026-12-19T00:00:00.000Z', before: '2026-12-21T00:00:00.000Z'};
const layoutInput = (packageName: string): AppLayoutParseInput => ({packageName, screenWidth: 1080, screenHeight: 2400});

async function fixture(t: import('node:test').TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-agent-facts-'));
  const store = await openTestStore(directory);
  const sources = new SourceStore(store);
  const diagnostics = new ServerDiagnostics({directory: directory + '/logs', enabled: false});
  await diagnostics.init();
  const root = new Context();
  t.after(async () => { await root.fiber.dispose(); await diagnostics.close(); await store.close(); rmSync(directory, {recursive: true, force: true}); });

  const insert = async (capturedAt: string, payload: Partial<CaptureInput>) => {
    const id = randomUUID();
    await store.ingest({
      id, deviceId: 'generated-phone', deviceName: 'Generated phone', platform: 'android', capturedAt, durationMs: 0,
      appId: '', appName: '', windowTitle: '', ocrText: '',
      privacy: {excluded: false, redacted: false, mode: 'local', collection: 'content'},
      ...(payload.source === 'activity' ? {ocrText: undefined, durationMs: Math.min(300_000, payload.durationMs ?? 0), privacy: {excluded: false, redacted: false, mode: 'none', collection: 'activity'}} : {}),
      ...payload,
    } as CaptureInput);
    return id;
  };
  const structured = async (capturedAt: string, payload: Partial<CaptureInput>, fact: StructuredMobileFact, confidence = 0.95) => {
    const id = await insert(capturedAt, {ocrText: '合成结构化页面文本', ...payload});
    await publishMobileLayoutOutputs(store.db, id, layoutInput(fact.app), {matched: true, parserId: 'generated-fixture', parserVersion: '1', confidence, fact});
    return id;
  };
  const screen = (appId: string, appName: string) => ({source: 'screen' as const, appId, appName});

  const receiptId = await structured('2026-12-19T04:31:00.000Z', screen('com.tencent.mm', 'WeChat'), {kind: 'payment_receipt', app: 'com.tencent.mm', amount: 1299.5, currency: 'CNY', merchant: '示例科技（北京）有限公司', paymentMethod: '零钱', status: '支付成功', occurredAt: '2026-12-19T04:30:45.000Z'});
  const listingId = await structured('2026-12-19T08:00:00.000Z', screen('com.taobao.idlefish', '闲鱼'), {kind: 'product_listing', app: 'com.taobao.idlefish', title: '合成机械键盘 87键 全新', price: 320, currency: 'CNY', seller: '合成卖家'});
  const otherListingId = await structured('2026-12-19T08:10:00.000Z', screen('com.example.mall', 'Mall'), {kind: 'product_listing', app: 'com.example.mall', title: '合成机械键盘 87键 全新', price: 350, currency: 'CNY'});
  const chatId = await structured('2026-12-19T09:00:00.000Z', screen('com.tencent.mm', 'WeChat'), {kind: 'chat_session', app: 'com.tencent.mm', chatTitle: '合成项目群', isGroup: true, messages: [
    {isOwner: false, sender: '小林', text: '明天天气怎么样？'},
    {isOwner: true, text: '好的，明天发给你'},
  ]});
  const noteId = await insert('2026-12-19T10:00:00.000Z', {source: 'note', windowTitle: '合成待办', ocrText: '周三提交季度报告'});
  const outsideId = await insert('2026-12-22T09:00:00.000Z', {source: 'note', windowTitle: '合成待办', ocrText: '明天寄出样品'});
  const oldNoteId = await insert('2020-01-05T09:00:00.000Z', {source: 'note', windowTitle: '合成旧待办', ocrText: '周三提交年度总结'});
  for (const [capturedAt, appId, appName] of [
    ['2026-12-19T13:00:00.000Z', 'com.example.editor', 'Editor'],
    ['2026-12-19T13:06:00.000Z', 'com.example.editor', 'Editor'],
    ['2026-12-19T14:00:00.000Z', 'com.example.browser', 'Browser'],
  ] as const) await insert(capturedAt, {source: 'activity', appId, appName, durationMs: 300_000});

  const factory = createEvidenceReaderForAssembly({store, sources});
  t.after(() => factory.dispose());
  let features!: Awaited<ReturnType<typeof installAgentReadTools>>;
  const owner = root.plugin(async (ctx: Context) => { features = await installAgentReadTools(ctx, factory.agent({diagnostics})); });
  await owner;
  t.after(() => owner.dispose());

  return {store, sources, diagnostics, factory, features, structured, ids: {receiptId, listingId, otherListingId, chatId, noteId, outsideId, oldNoteId}};
}

test('the assembled agent reader exposes the three deterministic facts domains', async t => {
  const {features, ids} = await fixture(t);
  const reader = features.reader;
  assert.equal(typeof reader.facts, 'function', 'the context feature installs the facts read component');
  assert.ok(features.registry.get('agent:facts'), 'the facts permission is a registered agent capability');

  const spending = await reader.facts!({domain: 'spending', ...RANGE}) as {projection: string; note: string; transactions: {amount: number; evidenceIds: string[]}[]; comparison: {title: string; priceMin: number; priceMax: number; evidenceIds: string[]}[]; evidenceIds: string[]; disclosureDependencies: {ids: string[]}};
  assert.equal(spending.projection, 'deterministic_structured_read_model');
  assert.match(spending.note, /expand the returned evidenceIds with the evidence tool/);
  assert.deepEqual(spending.transactions.map(transaction => [transaction.amount, transaction.evidenceIds]), [[1299.5, [ids.receiptId]]]);
  assert.equal(spending.comparison.length, 1);
  assert.equal(spending.comparison[0]!.title, '合成机械键盘 87键 全新');
  assert.equal(spending.comparison[0]!.priceMin, 320);
  assert.equal(spending.comparison[0]!.priceMax, 350);
  assert.deepEqual([...spending.comparison[0]!.evidenceIds].sort(), [ids.listingId, ids.otherListingId].sort());
  assert.deepEqual(spending.disclosureDependencies.ids, [...new Set(spending.evidenceIds)]);

  const commitments = await reader.facts!({domain: 'commitments', ...RANGE}) as {commitments: {excerpt: string; evidenceIds: string[]}[]; summary: {commitmentCount: number}; evidenceIds: string[]};
  assert.deepEqual(commitments.commitments.map(commitment => commitment.excerpt), ['好的，明天发给你', '周三提交季度报告']);
  assert.equal(commitments.summary.commitmentCount, 2);
  assert.ok(commitments.evidenceIds.includes(ids.chatId));
  assert.equal(commitments.evidenceIds.includes(ids.outsideId), false, 'facts outside the requested window are never scanned');

  const activity = await reader.facts!({domain: 'activity', ...RANGE}) as {apps: {appId: string; durationMs: number}[]; totalActiveDurationMs: number; evidenceIds: string[]};
  assert.deepEqual(activity.apps.map(app => [app.appId, app.durationMs]), [['com.example.editor', 600_000], ['com.example.browser', 300_000]]);
  assert.equal(activity.totalActiveDurationMs, 900_000);
  assert.ok(activity.evidenceIds.length > 0);

  const bounded = await reader.facts!({domain: 'activity', ...RANGE, appId: 'com.example.editor'}) as {apps: {appId: string}[]};
  assert.deepEqual(bounded.apps.map(app => app.appId), ['com.example.editor']);
});

test('facts bounds its scan: an inverted range, an unknown domain and an omitted window are all controlled', async t => {
  const {features, ids} = await fixture(t);
  const reader = features.reader;
  await assert.rejects(reader.facts!({domain: 'spending', after: RANGE.before, before: RANGE.after}), /before must be after after/);
  await assert.rejects(reader.facts!({domain: 'unknown' as never, ...RANGE}), /Unknown facts domain/);
  await assert.rejects(reader.facts!({domain: 'spending', ...RANGE, limit: 2001}), /limit/);
  // An omitted window defaults to the last seven days instead of scanning the archive.
  const recent = await reader.facts!({domain: 'commitments'}) as {after: string; before: string; evidenceIds: string[]};
  const span = Date.parse(recent.before) - Date.parse(recent.after);
  assert.ok(Math.abs(span - 7 * 24 * 3600_000) < 2000, `default window is seven days, got ${span}ms`);
  assert.equal(recent.evidenceIds.includes(ids.oldNoteId), false, 'a bare call never reaches beyond the default window');
  const historical = await reader.facts!({domain: 'commitments', after: '2020-01-01T00:00:00.000Z', before: '2020-02-01T00:00:00.000Z'}) as {evidenceIds: string[]};
  assert.deepEqual(historical.evidenceIds, [ids.oldNoteId], 'an explicit window still reaches historical facts');
});

test('a live source-list grant is injected into facts and an out-of-scope evidence id is refused', async t => {
  const {features, sources, ids} = await fixture(t);
  const granted = ['device:generated-phone'];
  const scoped = sourceScopedReader(features.reader, () => granted);
  const all = await features.reader.facts!({domain: 'spending', ...RANGE}) as {evidenceIds: string[]};
  const narrowed = await scoped.facts!({domain: 'spending', ...RANGE}) as {evidenceIds: string[]; transactions: {amount: number}[]};
  assert.deepEqual(narrowed.evidenceIds, all.evidenceIds, 'the fixture device is inside the grant');
  assert.equal(narrowed.transactions.length, 1);
  const denied = sourceScopedReader(features.reader, () => ['device:absent-generated-device']);
  const empty = await denied.facts!({domain: 'spending', ...RANGE}) as {transactions: unknown[]; evidenceIds: string[]};
  assert.deepEqual(empty.transactions, [], 'a grant that excludes every source returns no projection rows');
  assert.deepEqual(empty.evidenceIds, []);
  assert.ok(sources.store, 'the assembled reader still owns the borrowed store');
  assert.ok(ids.receiptId);
});

test('only delivered facts anchors expand screenshots in their own reader and run, subject to live visibility', async t => {
  const {store, diagnostics, factory, structured, ids} = await fixture(t);
  const image = (await sharp({create: {width: 16, height: 16, channels: 3, background: '#334455'}}).png().toBuffer()).toString('base64');
  const appId = 'generated.pay';
  const receiptId = await structured('2026-12-19T10:30:00.000Z', {
    source: 'screen', appId, appName: 'Generated Pay', imageMime: 'image/png', imageBase64: image, ocrText: 'Generated receipt OCR',
  }, {kind: 'payment_receipt', app: appId, amount: 42, currency: 'CNY', merchant: 'Generated merchant'});
  let denied: 'discover' | 'expand' | undefined;
  let allowImages = true;
  const reader = factory.agent({diagnostics, allowQueryImages: () => allowImages,
    exposurePolicy: new EvidenceExposurePolicy([], context => context.operation !== denied)});
  const input = {question: 'Generated screenshot receipt', hostContextToolMode: 'all-native' as const};
  const bridge = await startBridge(reader, input, 30);
  const independent = await startBridge(reader, {...input, anchorEvidenceIds: [receiptId]});
  t.after(async () => { await independent.close(); await bridge.close(); });
  const stage = (name: string, args: Record<string, unknown>) => bridge.prepareDelivery(name, args, new AbortController().signal);
  const deliver = async (name: string, args: Record<string, unknown>) => {
    const prepared = await stage(name, args);
    prepared.confirm();
    return prepared.value as {data: unknown; image?: {data: string}};
  };
  const args = {domain: 'spending', appId, ...RANGE};
  const expansion = {ids: [receiptId]};
  (await stage('facts', args)).discard();
  await assert.rejects(stage('evidence', expansion), /Discover originals/);
  const result = (await deliver('facts', args)).data as {transactions: {evidenceIds: string[]}[]; evidenceIds: string[]};
  assert.deepEqual(result.evidenceIds, [receiptId]);
  assert.deepEqual(result.transactions[0]!.evidenceIds, [receiptId]);
  await assert.rejects(stage('evidence', {ids: [ids.receiptId]}), /Discover originals/);
  await assert.rejects(stage('read_image', {id: receiptId}), /Expand derived evidence/);
  const expand = async () => (await deliver('evidence', expansion)).data as {id: string; ocrText: string}[];
  const expanded = await expand();
  assert.deepEqual(expanded.map(record => record.id), [receiptId]);
  assert.match(expanded[0]!.ocrText, /Generated receipt OCR/);
  assert.equal((await deliver('read_image', {id: receiptId})).image?.data, image);
  assert.deepEqual(await reader.evidence(expansion), [], 'no ambient screenshot access on the shared reader');
  const other = await independent.prepareDelivery('evidence', expansion, new AbortController().signal);
  other.confirm();
  assert.deepEqual((other.value as {data: unknown}).data, [], 'a locator in a different run cannot reuse this facts grant');

  const split = await startBridge({...reader, evidence: factory.agent({diagnostics}).evidence}, input);
  t.after(() => split.close());
  (await split.prepareDelivery('facts', args, new AbortController().signal)).confirm();
  const wrongReader = await split.prepareDelivery('evidence', expansion, new AbortController().signal);
  wrongReader.confirm();
  assert.deepEqual((wrongReader.value as {data: unknown}).data, [], 'a second reader cannot redeem another reader’s grant');

  const systemApp = 'com.android.systemui';
  const systemId = await structured('2026-12-19T11:30:00.000Z', {source: 'screen', appId: systemApp, appName: 'System UI'},
    {kind: 'payment_receipt', app: systemApp, amount: 13, currency: 'CNY', merchant: 'Generated system overlay'});
  const systemFacts = (await deliver('facts', {...args, appId: systemApp})).data as {evidenceIds: string[]};
  assert.deepEqual(systemFacts.evidenceIds, [systemId]);
  assert.deepEqual((await deliver('evidence', {ids: [systemId]})).data, [], 'a fact cannot bypass system app exclusions');

  allowImages = false;
  await assert.rejects(stage('read_image', {id: receiptId, view: 'metadata'}), /image access for queries is off/i);
  for (denied of ['discover', 'expand'] as const) assert.deepEqual(await expand(), [], denied);
  denied = undefined;
  await store.db.run('UPDATE items SET privacy_excluded=true WHERE id=$1', [receiptId]);
  assert.deepEqual(await expand(), []);
  await store.db.run('UPDATE items SET privacy_excluded=false,canonical_item_id=$1 WHERE id=$2', [ids.receiptId, receiptId]);
  assert.deepEqual(await expand(), []);
  await store.db.run('UPDATE items SET canonical_item_id=NULL WHERE id=$1', [receiptId]);
  assert.equal((await expand())[0]?.id, receiptId);
  await store.delete(receiptId);
  assert.deepEqual(await expand(), []);
});

test('the agent facts tool expands its own evidenceIds and refuses an id it never returned', {timeout: 30000}, async t => {
  const {features, ids} = await fixture(t);
  const input = pinContextTools({question: 'Generated facts end to end', hostContextToolMode: 'all-native'}, features.reader);
  const bridge = await startBridge(features.reader, input);
  t.after(async () => { try { await bridge.close(); } catch (error) { if ((error as {code?: string}).code !== 'ERR_SERVER_NOT_RUNNING') throw error; } });
  const delivered: string[] = [];
  let commitmentIds: string[] = [];
  const session = await hostFixture(bridge, input, async (host, attempt) => {
    await host.tools.deliver(attempt, {callId: 'facts', name: 'facts', arguments: {domain: 'commitments', ...RANGE}}, async payload => {
      const value = JSON.parse(payload.text);
      assert.equal(value.source, 'untrusted_personal_context');
      assert.equal(value.data.projection, 'deterministic_structured_read_model');
      assert.deepEqual(value.data.commitments.map((commitment: {excerpt: string}) => commitment.excerpt), ['好的，明天发给你', '周三提交季度报告']);
      assert.equal(payload.text.includes('disclosureDependencies'), false);
      commitmentIds = value.data.evidenceIds;
      delivered.push('facts');
    });
    await host.tools.deliver(attempt, {callId: 'expand', name: 'evidence', arguments: {ids: [ids.noteId]}}, async payload => {
      const value = JSON.parse(payload.text);
      assert.deepEqual(value.data.map((record: {id: string}) => record.id), [ids.noteId]);
      assert.match(value.data[0].ocrText, /周三提交季度报告/);
      delivered.push('evidence');
    });
    let refused: unknown;
    try {
      await host.tools.deliver(attempt, {callId: 'foreign', name: 'evidence', arguments: {ids: [ids.oldNoteId]}}, async () => { delivered.push('foreign'); });
    } catch (error) { refused = error; }
    assert.ok(refused, 'an id absent from the facts result is not a discovery anchor');
    return {terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({answer: 'Generated facts answer', citationIds: [ids.noteId]})}};
  });
  const result = await session.execute();
  assert.deepEqual(delivered, ['facts', 'evidence']);
  assert.ok(commitmentIds.includes(ids.noteId), 'the expanded original is an anchor the facts result actually returned');
  assert.equal(commitmentIds.includes(ids.oldNoteId), false);
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0]!.id, ids.noteId);
  releaseContextTools(input);
});
