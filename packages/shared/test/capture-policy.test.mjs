import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE_POLICY_VERSION,
  DEFAULT_DUAL_CAPTURE_ANDROID_APPS,
  DEFAULT_EXCLUDED_ANDROID_APPS,
  DEFAULT_EXCLUDED_MACOS_APPS,
  DEFAULT_STARTER_UI_PAGE_RULES,
  capturePolicyForPlatform,
  capturePolicySchema,
  decideAdaptiveScreenshot,
  defaultCapturePolicy,
  extractUiPages,
  horizontalAlignmentSide,
  resolveScreenImageProcessing,
  uiRulesSchema,
  uiSnapshotSchema,
} from '../dist/index.js';

test('defaultCapturePolicy keeps routine screen VLM off and provides high-privacy exclusions and starter rules', () => {
  const policy = defaultCapturePolicy();
  assert.equal(policy.version, CAPTURE_POLICY_VERSION);
  assert.equal(policy.defaultScreenProcessing, 'ocr');
  assert.deepEqual(policy.appProcessingRules, []);
  assert.deepEqual(policy.notificationFilter, { excludedAppIds: [], blockedPatterns: [] });
  assert.equal(policy.captureCadence.defaultImageDedupeMode, 'balanced');
  assert.ok(policy.excludedApps.android.includes('com.eg.android.AlipayGphone'));
  assert.ok(policy.excludedApps.android.includes('com.agilebits.onepassword'));
  assert.ok(policy.excludedApps.macos.includes('com.1password.1password'));
  assert.ok(policy.excludedApps.macos.includes('com.apple.Passwords'));
  assert.ok(policy.dualCaptureApps.android.includes('com.xingin.xhs'));
  assert.ok(policy.dualCaptureApps.android.includes('com.taobao.taobao'));
  assert.deepEqual(policy.excludedApps.android, [...DEFAULT_EXCLUDED_ANDROID_APPS]);
  assert.deepEqual(policy.excludedApps.macos, [...DEFAULT_EXCLUDED_MACOS_APPS]);
  assert.deepEqual(policy.dualCaptureApps.android, [...DEFAULT_DUAL_CAPTURE_ANDROID_APPS]);
  assert.ok(policy.rulePacks.some(rule => rule.platform === 'android'));
  assert.ok(policy.rulePacks.some(rule => rule.platform === 'macos'));
  assert.equal(uiRulesSchema.safeParse(DEFAULT_STARTER_UI_PAGE_RULES).success, true);
});

test('resolveScreenImageProcessing prioritizes exact platform rule over wildcard and default', () => {
  const policy = capturePolicySchema.parse({
    defaultScreenProcessing: 'ocr',
    appProcessingRules: [
      { platform: 'all', appId: 'com.example.shared', mode: 'archive' },
      { platform: 'android', appId: 'com.example.shared', mode: 'ocr_and_vlm' },
      { platform: 'macos', appId: 'com.apple.Preview', mode: 'ocr_and_vlm' },
    ],
  });
  assert.equal(resolveScreenImageProcessing(policy, { platform: 'android', appId: 'com.example.shared' }), 'ocr_and_vlm');
  assert.equal(resolveScreenImageProcessing(policy, { platform: 'macos', appId: 'com.example.shared' }), 'archive');
  assert.equal(resolveScreenImageProcessing(policy, { platform: 'macos', appId: 'com.apple.Preview' }), 'ocr_and_vlm');
  assert.equal(resolveScreenImageProcessing(policy, { platform: 'android', appId: 'com.apple.Preview' }), 'ocr');
  assert.equal(resolveScreenImageProcessing(policy, { platform: 'android', appId: '' }), 'ocr');
});

test('decideAdaptiveScreenshot suppresses redundant screenshots and triggers deterministic fallbacks', () => {
  const policy = defaultCapturePolicy();
  assert.deepEqual(
    decideAdaptiveScreenshot({
      platform: 'android',
      appId: 'com.tencent.mm',
      structuredSucceeded: true,
      structuredTextChars: 180,
      truncated: false,
      emptyTree: false,
      largestMediaAreaRatio: 0.1,
    }, policy),
    { takeScreenshot: false, reason: 'structured_sufficient' },
  );
  assert.deepEqual(
    decideAdaptiveScreenshot({
      platform: 'android',
      appId: 'com.xingin.xhs',
      structuredSucceeded: true,
      structuredTextChars: 400,
      truncated: false,
      emptyTree: false,
      largestMediaAreaRatio: 0.1,
    }, policy),
    { takeScreenshot: true, reason: 'dual_capture_app' },
  );
  assert.deepEqual(
    decideAdaptiveScreenshot({
      platform: 'macos',
      appId: 'com.google.Chrome',
      structuredSucceeded: true,
      structuredTextChars: 12,
      truncated: false,
      emptyTree: false,
      largestMediaAreaRatio: 0.1,
    }, policy),
    { takeScreenshot: true, reason: 'sparse_text' },
  );
  assert.deepEqual(
    decideAdaptiveScreenshot({
      platform: 'android',
      appId: 'com.example.reader',
      structuredSucceeded: true,
      structuredTextChars: 200,
      truncated: true,
      emptyTree: false,
      largestMediaAreaRatio: 0.1,
    }, policy),
    { takeScreenshot: true, reason: 'truncated_tree' },
  );
  assert.deepEqual(
    decideAdaptiveScreenshot({
      platform: 'android',
      appId: 'com.example.gallery',
      structuredSucceeded: true,
      structuredTextChars: 120,
      truncated: false,
      emptyTree: false,
      largestMediaAreaRatio: 0.48,
    }, policy),
    { takeScreenshot: true, reason: 'large_media_surface' },
  );
  assert.deepEqual(
    decideAdaptiveScreenshot({
      platform: 'android',
      appId: 'com.xingin.xhs',
      structuredSucceeded: false,
      structuredTextChars: 0,
      truncated: false,
      emptyTree: true,
      largestMediaAreaRatio: 0.8,
      lastScreenshotAgeMs: 4000,
    }, policy),
    { takeScreenshot: false, reason: 'screenshot_cooldown' },
  );
});

test('capturePolicyForPlatform scopes rulePacks and app lists to requested platform', () => {
  const policy = capturePolicySchema.parse({
    appProcessingRules: [
      { platform: 'android', appId: 'com.example.android', mode: 'archive' },
      { platform: 'macos', appId: 'com.example.macos', mode: 'ocr_and_vlm' },
      { platform: 'all', appId: 'com.example.both', mode: 'archive' },
    ],
  });
  const android = capturePolicyForPlatform(policy, 'android');
  assert.ok(android.rulePacks.length > 0);
  assert.ok(android.rulePacks.every(rule => rule.platform === 'android'));
  assert.deepEqual(android.excludedApps.macos, []);
  assert.deepEqual(android.dualCaptureApps.macos, []);
  assert.deepEqual(android.appProcessingRules.map(rule => rule.appId).sort(), ['com.example.android', 'com.example.both']);

  const macos = capturePolicyForPlatform(policy, 'macos');
  assert.ok(macos.rulePacks.length > 0);
  assert.ok(macos.rulePacks.every(rule => rule.platform === 'macos'));
  assert.deepEqual(macos.excludedApps.android, []);
  assert.deepEqual(macos.appProcessingRules.map(rule => rule.appId).sort(), ['com.example.both', 'com.example.macos']);

  const withIos = capturePolicySchema.parse({
    excludedApps: { ios: ['com.example.vault'] },
    appProcessingRules: [
      { platform: 'ios', appId: 'com.example.ios', mode: 'archive' },
      { platform: 'all', appId: 'com.example.both', mode: 'ocr' },
    ],
  });
  const ios = capturePolicyForPlatform(withIos, 'ios');
  assert.deepEqual(ios.excludedApps.ios, ['com.example.vault']);
  assert.deepEqual(ios.excludedApps.android, []);
  assert.deepEqual(ios.excludedApps.macos, []);
  assert.deepEqual(ios.rulePacks, []);
  assert.deepEqual(ios.appProcessingRules.map(rule => rule.appId).sort(), ['com.example.both', 'com.example.ios']);
});

test('starter WeChat L1 rule preserves deterministic left/right/center horizontal alignment', () => {
  const viewport = { x: 0, y: 0, width: 1000, height: 2000 };
  assert.equal(horizontalAlignmentSide({ x: 80, y: 300, width: 320, height: 60 }, viewport), 'left');
  assert.equal(horizontalAlignmentSide({ x: 600, y: 420, width: 320, height: 60 }, viewport), 'right');
  assert.equal(horizontalAlignmentSide({ x: 50, y: 100, width: 900, height: 60 }, viewport), 'center');

  const snapshot = uiSnapshotSchema.parse({
    appId: 'com.tencent.mm',
    appVersion: '8.0.50',
    activity: 'com.tencent.mm.ui.LauncherUI',
    observedAt: '2026-11-01T10:00:00Z',
    truncated: false,
    nodes: [
      { id: 'root', resourceId: '', role: 'android.widget.FrameLayout', bounds: viewport, text: '' },
      { id: 'header', parentId: 'root', childIndex: 0, resourceId: '', role: 'android.widget.TextView', bounds: { x: 100, y: 40, width: 800, height: 60 }, text: 'Product Sync' },
      { id: 'm1', parentId: 'root', childIndex: 1, resourceId: '', role: 'android.widget.TextView', bounds: { x: 90, y: 300, width: 320, height: 60 }, text: 'Can we meet at 3pm?' },
      { id: 'm2', parentId: 'root', childIndex: 2, resourceId: '', role: 'android.widget.TextView', bounds: { x: 590, y: 420, width: 320, height: 60 }, text: 'Sounds good, see you then.' },
    ],
  });
  const pages = extractUiPages(snapshot, [...DEFAULT_STARTER_UI_PAGE_RULES], 'android');
  assert.equal(pages.length, 1);
  assert.equal(pages[0].adapterId, 'mote.starter.android.wechat-chat');
  const messages = pages[0].objects[0].fields.find(field => field.name === 'messages');
  assert.ok(messages);
  assert.deepEqual(messages.values.map(v => v.text), [
    '[center] Product Sync',
    '[left] Can we meet at 3pm?',
    '[right] Sounds good, see you then.',
  ]);
});

test('capturePolicySchema rejects duplicate app rules and invalid app identifiers', () => {
  assert.equal(capturePolicySchema.safeParse({
    appProcessingRules: [
      { platform: 'android', appId: 'com.example.dup', mode: 'archive' },
      { platform: 'android', appId: 'com.example.dup', mode: 'ocr_and_vlm' },
    ],
  }).success, false);
  assert.equal(capturePolicySchema.safeParse({
    excludedApps: { android: ['bad app id'], macos: [] },
  }).success, false);
});
