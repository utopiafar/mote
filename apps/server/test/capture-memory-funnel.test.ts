import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uiPageText, type CaptureInput, type UiPageV3 } from '@mote/shared';
import { CaptureMemoryFunnel, type CaptureMemoryFunnelInput } from '../src/capture-memory-funnel.js';
import { installCaptureMemoryIntake } from '../src/capture-memory-intake.js';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { MaterialStore } from '../src/materials.js';
import { MaterialMemoryWork } from '../src/material-memory-work.js';

const at = '2026-10-01T00:00:00.000Z';
const page = (text: string, extra: Partial<CaptureMemoryFunnelInput> = {}): CaptureMemoryFunnelInput => ({
  source: 'ui_page',
  deviceId: 'generated-device',
  appId: 'generated.reader',
  observedAt: at,
  durationMs: 12_000,
  text,
  ...extra,
});

test('system interfaces and high-confidence credentials are hard suppressed without blocking ordinary commerce or technical discussion', () => {
  const funnel = new CaptureMemoryFunnel();
  const systemApps = [
    'com.android.systemui',
    'com.miui.home',
    'com.android.keyguard',
    'com.google.android.inputmethod.latin',
    'com.android.permissioncontroller',
    'com.android.packageinstaller',
    'com.apple.loginwindow',
    'explorer.exe',
  ];
  for (const appId of systemApps) {
    assert.equal(funnel.evaluate(page('', { appId })).reason, 'system_interface');
  }
  assert.equal(funnel.evaluate(page('', { appId: 'generated.desktop', title: '桌面' })).reason, 'system_interface');
  const sensitive = [
    page('请输入短信验证码 482913 以完成登录', { appId: 'generated.browser' }),
    page('Enter verification code 591024 to continue', { appId: 'generated.browser' }),
    page('支付密码 请输入支付密码以确认付款', { appId: 'generated.checkout' }),
    page('银行卡号 6222 0202 0011 2233 账户信息', { appId: 'generated.bank' }),
    page('身份证号 110101199003078421', { appId: 'generated.identity' }),
    page('账户余额 ￥82,610.50', { appId: 'generated.finance' }),
    page('Card CVV 321', { appId: 'generated.payment' }),
    page('', { appId: 'generated.authenticator' }),
  ];
  for (const input of sensitive) {
    const decision = funnel.evaluate(input);
    assert.equal(decision.admit, false, input.text);
    assert.match(decision.reason, /^sensitive_/);
  }
  const allowed = [
    page('跨平台商品比价：同款降噪耳机价格分别为 ¥2999 和 ￥2799，保修政策不同。', { appId: 'generated.shopping' }),
    page('技术设计讨论：verification code 应该具备限流、过期和单次使用语义，不记录任何真实代码。', { appId: 'generated.docs' }),
    page('个人理财课程解释 account balance 的概念，本页没有账户数字或资产金额。', { appId: 'generated.course' }),
  ];
  for (const input of allowed) assert.equal(funnel.evaluate(input).admit, true, input.text);
});

test('empty screenshots are suppressed while OCR and real image evidence retain their existing route', () => {
  const funnel = new CaptureMemoryFunnel();
  assert.equal(funnel.evaluate({ source: 'screen', ocrText: '   ' }).reason, 'empty_screen');
  assert.equal(funnel.evaluate({ source: 'screen', ocrText: '生成的会议标题与正文' }).admit, true);
  assert.equal(funnel.evaluate({ source: 'screen', ocrText: '', imageBase64: 'Z2VuZXJhdGVkLWltYWdl' }).admit, true);
});

test('activity fragments are bounded by duration, meaningful state and per-stream bursts', () => {
  const funnel = new CaptureMemoryFunnel();
  const activity = (extra: Partial<CaptureMemoryFunnelInput> = {}): CaptureMemoryFunnelInput => ({
    source: 'activity', deviceId: 'generated-device', appId: 'generated.app', observedAt: at, ...extra,
  });
  assert.equal(funnel.evaluate(activity({ durationMs: 0 })).reason, 'activity_zero_duration');
  assert.equal(funnel.evaluate(activity({ durationMs: 900 })).reason, 'activity_short_fragment');
  assert.equal(funnel.evaluate(activity({ durationMs: 900, stateSeries: [{ foreground: true }, { foreground: true }] })).reason, 'activity_short_fragment');
  assert.equal(funnel.evaluate(activity({ durationMs: 900, stateSeries: [{ foreground: true }, { foreground: false }] })).admit, true);
  const first = activity({ appId: 'generated.burst', durationMs: 2_500 });
  assert.equal(funnel.evaluate(first).admit, true);
  assert.equal(funnel.evaluate({ ...first, nowMs: Date.parse(at) + 1_000 }).reason, 'activity_burst');
  assert.equal(funnel.evaluate({ ...first, appId: 'generated.other', nowMs: Date.parse(at) + 1_000 }).admit, true);
  assert.equal(funnel.evaluate({ ...first, nowMs: Date.parse(at) + 61_000 }).admit, true);
});

test('scrolling duplicates are suppressed but substantial new content survives', () => {
  const funnel = new CaptureMemoryFunnel();
  const original = '深度文章讨论本地优先知识库的授权边界、引用锚点、增量索引与隐私删除，确保原文检索始终可用。'.repeat(3);
  assert.equal(funnel.evaluate(page(original)).admit, true);
  assert.equal(funnel.evaluate(page(original, { observedAt: '2026-10-01T00:00:01.000Z' })).reason, 'ui_page_exact_duplicate');
  assert.equal(funnel.evaluate(page(`${original.slice(0, -1)}异`, { observedAt: '2026-10-01T00:00:02.000Z' })).reason, 'ui_page_near_duplicate');
  assert.equal(funnel.evaluate(page(original.slice(0, original.length - 20), { observedAt: '2026-10-01T00:00:03.000Z' })).reason, 'ui_page_scroll_subset');
  assert.equal(funnel.evaluate(page(`${original}新增章节详细解释用户主动笔记、承诺追踪与跨平台比价的差异。`, { observedAt: '2026-10-01T00:00:04.000Z' })).admit, true);
  assert.equal(funnel.evaluate(page(original, { appId: 'generated.other', observedAt: '2026-10-01T00:00:05.000Z' })).admit, true);
});

test('low-information shells and shallow feeds are separated from deliberate high-value journeys', () => {
  const funnel = new CaptureMemoryFunnel();
  assert.equal(funnel.evaluate(page('首页 推荐 更多', { title: '', durationMs: 8_000 })).reason, 'ui_page_low_information');
  assert.equal(funnel.evaluate(page('首页 为你推荐 热门 关注 发现 更多 推荐视频 推荐文章 推荐话题', { durationMs: 1_500 })).reason, 'shallow_feed_shell');
  assert.equal(funnel.evaluate(page('商品详情 降噪耳机 ¥2999 参数与售后', { durationMs: 1_500, hasUserInteraction: true })).reason, 'ui_page_user_interaction');
  assert.equal(funnel.evaluate({ source: 'note', text: '我承诺周五前发送修订方案。' }).reason, 'high_signal_source');
  assert.equal(funnel.evaluate({ source: 'notification', text: '项目群：请在周五前确认发布窗口。' }).reason, 'high_signal_notification');
  assert.equal(funnel.evaluate({ source: 'notification', text: '…' }).reason, 'default_admit');
});

test('1,200 generated mobile events preserve every original while reducing Memory admission and retaining all valuable journeys', (t) => {
  const funnel = new CaptureMemoryFunnel();
  const originals: CaptureMemoryFunnelInput[] = [];
  const admitted: CaptureMemoryFunnelInput[] = [];
  const sensitive: CaptureMemoryFunnelInput[] = [];
  const valuable: CaptureMemoryFunnelInput[] = [];
  const evaluate = (input: CaptureMemoryFunnelInput) => {
    originals.push(input);
    if (funnel.evaluate(input).admit) admitted.push(input);
  };

  for (let index = 0; index < 400; index++) {
    evaluate({ source: 'activity', deviceId: 'generated-device', appId: index % 2 ? 'com.android.systemui' : 'com.miui.home', durationMs: 5_000, observedAt: index });
  }
  for (let index = 0; index < 250; index++) {
    evaluate({ source: 'activity', deviceId: 'generated-device', appId: `generated.app.${index % 8}`, durationMs: 0, observedAt: index });
  }
  for (let index = 0; index < 150; index++) {
    evaluate({ source: 'screen', deviceId: 'generated-device', appId: 'generated.screen', ocrText: '', observedAt: index });
  }
  for (let index = 0; index < 100; index++) {
    const input = page(index % 2 ? `登录验证码 ${String(100000 + index)}` : `账户余额 ￥${1000 + index}.00`, {
      appId: 'generated.sensitive', text: index % 2 ? `登录验证码 ${String(100000 + index)}` : `账户余额 ￥${1000 + index}.00`, observedAt: index,
    });
    sensitive.push(input);
    evaluate(input);
  }
  const scrollText = '滚动文章解释统一采集、证据检索、记忆授权与原文保留的完整实现。'.repeat(4);
  for (let index = 0; index < 100; index++) {
    evaluate(page(scrollText, { appId: 'generated.scroll', observedAt: 10_000 + index }));
  }
  for (let index = 0; index < 100; index++) {
    evaluate(page('首页 为你推荐 热门 关注 发现 更多', { appId: 'generated.feed', durationMs: 1_200, observedAt: 20_000 + index }));
  }
  for (let index = 0; index < 100; index++) {
    const uniquePassage = Array.from({ length: 90 }, (_, offset) => String.fromCharCode(0x4e00 + (index * 131 + offset) % 5000)).join('');
    const variants: CaptureMemoryFunnelInput[] = [
      { source: 'note', deviceId: 'generated-device', appId: 'generated.notes', text: `主动笔记 ${index}：周五前完成发布复核。`, observedAt: 30_000 + index },
      page(`跨平台商品比价 ${index}：比较价格、保修、退货和隐私政策后决定购买。`, { appId: 'generated.shop', observedAt: 30_000 + index, hasUserInteraction: true }),
      page(`沟通承诺 ${index}：同事确认下周二交付设计稿，我负责星期四完成评审。`, { appId: 'generated.chat', observedAt: 30_000 + index, hasUserInteraction: true }),
      page(`深度阅读 ${index}：${uniquePassage}文章分析本地优先架构的隐私边界与数据可迁移性。`, { appId: 'generated.article', observedAt: 30_000 + index }),
    ];
    const input = variants[index % variants.length];
    valuable.push(input);
    evaluate(input);
  }

  assert.equal(originals.length, 1_200);
  assert.ok(admitted.length <= originals.length * 0.4, `admitted ${admitted.length}/${originals.length}`);
  const stats = funnel.stats();
  for (const input of sensitive) {
    assert.equal(admitted.includes(input), false);
    assert.equal(funnel.evaluate({ ...input, appId: 'generated.audit', deviceId: 'audit' }).admit, false);
  }
  for (const input of valuable) assert.equal(admitted.includes(input), true, input.text);
  assert.equal(stats.evaluated, 1_200);
  assert.equal(stats.admitted, admitted.length);
  assert.equal(stats.suppressed, originals.length - admitted.length);
  t.diagnostic(`generated journey: ${originals.length} originals, ${admitted.length} admitted, ${(100 * (1 - admitted.length / originals.length)).toFixed(1)}% suppressed`);
});

function storedPage(text: string, index: number, options: { durationMs?: number; kind?: string } = {}): CaptureInput {
  const lastAt = new Date(Date.parse(at) + 10_000 + index).toISOString();
  const firstAt = new Date(Date.parse(lastAt) - (options.durationMs ?? 12_000)).toISOString();
  const page: UiPageV3 = {
    version: 3, scope: 'visible_window', adapterId: 'generated.fields', adapterVersion: '1', appVersion: '1',
    activity: 'generated.Page', status: 'ok', truncated: false,
    observations: { firstAt, lastAt, count: 2 },
    objects: [{ kind: options.kind ?? 'article', fields: [{ name: 'body', values: [{ text, source: 'ocr' }] }] }],
  };
  return {
    id: randomUUID(), deviceId: 'generated-device', deviceName: 'Generated phone', platform: 'android', source: 'ui_page',
    appId: 'generated.reader', appName: 'Generated reader', capturedAt: lastAt, durationMs: 0, ocrText: uiPageText(page),
    privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
    metadata: { version: 1, observedAt: lastAt, collector: { method: 'accessibility' }, uiPage: page },
  };
}

test('1,200 stored mobile originals remain readable and searchable while only admitted captures receive Memory authorization', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-capture-funnel-'));
  const store = new Store(directory, { maintenance: false });
  const materials = new MaterialStore(store);
  const work = new MaterialMemoryWork(store, materials);
  const funnel = new CaptureMemoryFunnel();
  let originals = 0;
  const dispose = installCaptureMemoryIntake(store, work, () => { originals++; }, funnel);
  t.after(() => { dispose(); store.close(); rmSync(directory, { recursive: true, force: true }); });

  const inputs: CaptureInput[] = [];
  const activity = (index: number, appId: string, durationMs: number): CaptureInput => {
    const capturedAt = new Date(Date.parse(at) + index).toISOString();
    return {
      id: randomUUID(), deviceId: 'generated-device', deviceName: 'Generated phone', platform: 'android', source: 'activity',
      appId, appName: 'Generated app', capturedAt, durationMs, ocrText: '',
      privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
      metadata: { version: 1, observedAt: capturedAt },
    };
  };
  const note = (text: string, index: number): CaptureInput => ({
    id: randomUUID(), deviceId: 'generated-device', deviceName: 'Generated phone', platform: 'android', source: 'note',
    appId: 'generated.notes', appName: 'Generated notes', capturedAt: new Date(Date.parse(at) + index).toISOString(), durationMs: 0,
    ocrText: text, privacy: { excluded: false, redacted: false, mode: 'none' },
  });
  for (let index = 0; index < 400; index++) inputs.push(activity(index, index % 2 ? 'com.android.systemui' : 'com.miui.home', 5_000));
  for (let index = 0; index < 250; index++) inputs.push(activity(400 + index, `generated.app.${index % 8}`, 0));
  for (let index = 0; index < 150; index++) {
    const capturedAt = new Date(Date.parse(at) + 650 + index).toISOString();
    inputs.push({
      id: randomUUID(), deviceId: 'generated-device', deviceName: 'Generated phone', platform: 'android', source: 'screen',
      appId: 'generated.screen', appName: 'Generated screen', capturedAt, durationMs: 0, ocrText: '', ocr: { status: 'disabled' },
      privacy: { excluded: false, redacted: false, mode: 'local', collection: 'content' },
      metadata: { version: 1, observedAt: capturedAt, capture: { deduplication: { mode: 'balanced', duplicate: true }, ocrEnabled: false } },
    });
  }
  const sensitive: CaptureInput[] = [];
  for (let index = 0; index < 100; index++) {
    const input = note(index % 2 ? `登录验证码 ${100000 + index}` : `账户余额 ￥${1000 + index}.00`, 800 + index);
    sensitive.push(input);
    inputs.push(input);
  }
  const scrollText = '滚动文章解释统一采集、证据检索、记忆授权与原文保留的完整实现。'.repeat(4);
  const scrolling = Array.from({ length: 100 }, (_, index) => storedPage(scrollText, index));
  inputs.push(...scrolling);
  const feeds = Array.from({ length: 100 }, (_, index) => storedPage('首页 为你推荐 热门 关注 发现 更多', 100 + index, { durationMs: 1_200, kind: 'nav' }));
  inputs.push(...feeds);
  const valuable: CaptureInput[] = [];
  for (let index = 0; index < 100; index++) {
    const passages = [
      `主动笔记 ${index}：周五前完成发布复核。`,
      `跨平台商品比价 ${index}：比较价格、保修、退货和隐私政策后决定购买。`,
      `沟通承诺 ${index}：同事确认下周二交付设计稿，我负责星期四完成评审。`,
      `深度阅读 ${index}：文章分析本地优先架构的隐私边界、增量索引与数据可迁移性。`,
    ];
    const input = note(passages[index % passages.length], 30_000 + index);
    valuable.push(input);
    inputs.push(input);
  }

  const results = await store.ingestBatch(inputs);
  assert.equal(originals, 1_200);
  assert.ok(results.every(result => !result.duplicate));
  assert.equal(store.stats().captures, 1_200);
  assert.equal(store.evidence(inputs.map(input => input.id)).length, 1_200);
  assert.equal(store.search({ query: '登录验证码', limit: 200 }).length, 50);
  assert.equal(store.search({ query: '滚动文章解释统一采集', limit: 200 }).length, 100);

  const authorized = new Set((store.db.prepare('SELECT input_key FROM memory_input_authorizations WHERE authorized=1').all() as { input_key: string }[]).map(row => row.input_key));
  const stats = funnel.stats();
  assert.equal(stats.evaluated, 1_200);
  assert.equal(authorized.size, stats.admitted);
  assert.ok(stats.admitted <= stats.evaluated * 0.4, `authorized ${stats.admitted}/${stats.evaluated}`);
  for (const input of [...sensitive, ...inputs.slice(0, 800), ...feeds]) assert.equal(authorized.has(input.id), false, input.id);
  for (const input of valuable) assert.equal(authorized.has(input.id), true, input.ocrText);
  assert.equal(scrolling.filter(input => authorized.has(input.id)).length, 1);
  t.diagnostic(`stored journey: ${inputs.length} searchable originals, ${authorized.size} Memory authorizations, ${(100 * (1 - authorized.size / inputs.length)).toFixed(1)}% suppressed`);
});
