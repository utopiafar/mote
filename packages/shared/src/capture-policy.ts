import { z } from 'zod';
import { uiRulesSchema, type UiRule } from './ui-page.js';

export const CAPTURE_POLICY_VERSION = 1;

const appIdSchema = z.string().trim().min(1).max(256).refine(
  value => !/[\x00-\x20\x7f]/.test(value),
  'App identifier cannot contain whitespace or control characters',
);

const uniqueAppList = (max = 512) => z.array(appIdSchema).max(max).transform(values => [...new Set(values)]);

export const screenImageProcessingModeSchema = z.enum(['archive', 'ocr', 'ocr_and_vlm']);
export type ScreenImageProcessingMode = z.infer<typeof screenImageProcessingModeSchema>;

export const appImageProcessingRuleSchema = z.object({
  platform: z.enum(['android', 'macos', 'ios', 'all']).default('all'),
  appId: appIdSchema,
  mode: screenImageProcessingModeSchema,
}).strict();
export type AppImageProcessingRule = z.infer<typeof appImageProcessingRuleSchema>;

export const adaptiveScreenshotPolicySchema = z.object({
  enabled: z.boolean().default(true),
  minTextChars: z.number().int().min(0).max(2000).default(40),
  triggerOnEmptyTree: z.boolean().default(true),
  triggerOnTruncated: z.boolean().default(true),
  triggerOnLargeMediaSurface: z.boolean().default(true),
  largeMediaAreaRatio: z.number().min(0.05).max(0.95).default(0.32),
}).strict();
export type AdaptiveScreenshotPolicy = z.infer<typeof adaptiveScreenshotPolicySchema>;

export const captureCadencePolicySchema = z.object({
  textSettleMs: z.number().int().min(100).max(10000).default(600),
  textScrollDebounceMs: z.number().int().min(100).max(10000).default(800),
  textCooldownMs: z.number().int().min(200).max(30000).default(1000),
  screenshotMinIntervalMs: z.number().int().min(1000).max(300000).default(15000),
  defaultImageDedupeMode: z.enum(['off', 'strict', 'balanced']).default('balanced'),
}).strict();
export type CaptureCadencePolicy = z.infer<typeof captureCadencePolicySchema>;

/** Decoupled, lightweight notification filter rules managed by Central policy. */
export const notificationFilterPolicySchema = z.object({
  excludedAppIds: uniqueAppList(256).default([]),
  blockedPatterns: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
}).strict();
export type NotificationFilterPolicy = z.infer<typeof notificationFilterPolicySchema>;

/** High-privacy Android apps excluded by default (banks, payment apps, password managers, authenticators). */
export const DEFAULT_EXCLUDED_ANDROID_APPS: readonly string[] = Object.freeze([
  'com.eg.android.AlipayGphone',
  'com.unionpay',
  'com.icbc',
  'com.chinamworld.main',
  'com.cmbchina.pb',
  'com.abchina.ebank',
  'com.bankcomm.Bankcomm',
  'com.pingan.paces.ccms',
  'com.agilebits.onepassword',
  'com.onepassword.android',
  'com.x8bit.bitwarden',
  'keepass2android.keepass2android',
  'com.google.android.apps.authenticator2',
  'com.azure.authenticator',
  'com.authy.authy',
]);

/** High-privacy macOS apps excluded by default (password managers and OS credential vaults). */
export const DEFAULT_EXCLUDED_MACOS_APPS: readonly string[] = Object.freeze([
  'com.1password.1password',
  'com.agilebits.onepassword7',
  'com.bitwarden.desktop',
  'com.apple.keychainaccess',
  'com.apple.Passwords',
  'org.keepassxc.keepassxc',
  'com.lastpass.LastPass',
  'com.dashlane.Dashlane',
]);

/** Visual/image-heavy Android apps that benefit from dual Accessibility + gated screenshot OCR capture. */
export const DEFAULT_DUAL_CAPTURE_ANDROID_APPS: readonly string[] = Object.freeze([
  'com.xingin.xhs',
  'com.taobao.taobao',
  'com.jingdong.app.mall',
  'com.sankuai.meituan',
  'com.xunmeng.pinduoduo',
  'com.ss.android.ugc.aweme',
]);

export const DEFAULT_DUAL_CAPTURE_MACOS_APPS: readonly string[] = Object.freeze([]);

/**
 * Built-in L1 declarative uiPageRules starter packs for major Android and macOS apps.
 * Executed deterministically on-device at zero LLM cost; updateable via Central policy
 * without releasing new collector binaries.
 */
export const DEFAULT_STARTER_UI_PAGE_RULES: readonly UiRule[] = Object.freeze(uiRulesSchema.parse([
  {
    id: 'mote.starter.android.wechat-chat',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'android',
    appId: 'com.tencent.mm',
    appVersion: '*',
    activity: 'com.tencent.mm.ui.LauncherUI',
    kind: 'chat_thread',
    required: [{ role: 'android.widget.TextView' }],
    fields: {
      messages: {
        select: { role: 'android.widget.TextView' },
        source: 'text',
        cardinality: 'many',
        required: true,
        prefixHorizontalSide: true,
      },
      descriptions: {
        select: { role: 'android.widget.ImageView' },
        source: 'description',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.android.xiaohongshu-note',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'android',
    appId: 'com.xingin.xhs',
    appVersion: '*',
    kind: 'social_post',
    required: [{ role: 'android.widget.TextView' }],
    fields: {
      post_text: {
        select: { role: 'android.widget.TextView' },
        source: 'text',
        cardinality: 'many',
        required: true,
      },
      media_descriptions: {
        select: { role: 'android.widget.ImageView' },
        source: 'description',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.android.taobao-page',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'android',
    appId: 'com.taobao.taobao',
    appVersion: '*',
    kind: 'ecommerce_page',
    required: [{ role: 'android.widget.TextView' }],
    fields: {
      page_text: {
        select: { role: 'android.widget.TextView' },
        source: 'text',
        cardinality: 'many',
        required: true,
      },
      descriptions: {
        select: { role: 'android.view.View' },
        source: 'description',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.android.jd-page',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'android',
    appId: 'com.jingdong.app.mall',
    appVersion: '*',
    kind: 'ecommerce_page',
    required: [{ role: 'android.widget.TextView' }],
    fields: {
      page_text: {
        select: { role: 'android.widget.TextView' },
        source: 'text',
        cardinality: 'many',
        required: true,
      },
      descriptions: {
        select: { role: 'android.view.View' },
        source: 'description',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.android.meituan-page',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'android',
    appId: 'com.sankuai.meituan',
    appVersion: '*',
    kind: 'local_service_page',
    required: [{ role: 'android.widget.TextView' }],
    fields: {
      page_text: {
        select: { role: 'android.widget.TextView' },
        source: 'text',
        cardinality: 'many',
        required: true,
      },
      descriptions: {
        select: { role: 'android.view.View' },
        source: 'description',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.android.chrome-page',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'android',
    appId: 'com.android.chrome',
    appVersion: '*',
    kind: 'web_page',
    required: [{ resourceId: 'com.android.chrome:id/url_bar' }],
    fields: {
      url: {
        select: { resourceId: 'com.android.chrome:id/url_bar' },
        source: 'text',
        cardinality: 'one',
        required: true,
      },
      content: {
        select: { role: 'android.widget.TextView' },
        source: 'text',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.macos.wechat-chat',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'macos',
    appId: 'com.tencent.xinWeChat',
    appVersion: '*',
    kind: 'chat_thread',
    required: [{ role: 'AXStaticText' }],
    fields: {
      messages: {
        select: { role: 'AXStaticText' },
        source: 'text',
        cardinality: 'many',
        required: true,
        prefixHorizontalSide: true,
      },
      text_areas: {
        select: { role: 'AXTextArea' },
        source: 'text',
        cardinality: 'many',
        required: false,
        prefixHorizontalSide: true,
      },
    },
  },
  {
    id: 'mote.starter.macos.lark-chat',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'macos',
    appId: 'com.electron.lark',
    appVersion: '*',
    kind: 'chat_thread',
    required: [{ role: 'AXStaticText' }],
    fields: {
      messages: {
        select: { role: 'AXStaticText' },
        source: 'text',
        cardinality: 'many',
        required: true,
        prefixHorizontalSide: true,
      },
    },
  },
  {
    id: 'mote.starter.macos.chrome-page',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'macos',
    appId: 'com.google.Chrome',
    appVersion: '*',
    kind: 'web_page',
    required: [{ resourceId: 'browser_url' }],
    fields: {
      url: {
        select: { resourceId: 'browser_url' },
        source: 'text',
        cardinality: 'one',
        required: true,
      },
      headings: {
        select: { role: 'AXHeading' },
        source: 'text',
        cardinality: 'many',
        required: false,
      },
      content: {
        select: { role: 'AXStaticText' },
        source: 'text',
        cardinality: 'many',
        required: false,
      },
    },
  },
  {
    id: 'mote.starter.macos.safari-page',
    version: '1.0.0',
    formatVersion: 3,
    platform: 'macos',
    appId: 'com.apple.Safari',
    appVersion: '*',
    kind: 'web_page',
    required: [{ resourceId: 'browser_url' }],
    fields: {
      url: {
        select: { resourceId: 'browser_url' },
        source: 'text',
        cardinality: 'one',
        required: true,
      },
      headings: {
        select: { role: 'AXHeading' },
        source: 'text',
        cardinality: 'many',
        required: false,
      },
      content: {
        select: { role: 'AXStaticText' },
        source: 'text',
        cardinality: 'many',
        required: false,
      },
    },
  },
]));

export const DEFAULT_EXCLUDED_IOS_APPS: readonly string[] = Object.freeze([]);
export const DEFAULT_DUAL_CAPTURE_IOS_APPS: readonly string[] = Object.freeze([]);

export const platformAppListsSchema = z.object({
  android: uniqueAppList(512),
  macos: uniqueAppList(512),
  ios: uniqueAppList(512).default([]),
}).strict();

export const capturePolicySchema = z.object({
  version: z.literal(CAPTURE_POLICY_VERSION).default(CAPTURE_POLICY_VERSION),
  excludedApps: z.object({
    android: uniqueAppList(512).default([...DEFAULT_EXCLUDED_ANDROID_APPS]),
    macos: uniqueAppList(512).default([...DEFAULT_EXCLUDED_MACOS_APPS]),
    ios: uniqueAppList(512).default([...DEFAULT_EXCLUDED_IOS_APPS]),
  }).strict().default({
    android: [...DEFAULT_EXCLUDED_ANDROID_APPS],
    macos: [...DEFAULT_EXCLUDED_MACOS_APPS],
    ios: [...DEFAULT_EXCLUDED_IOS_APPS],
  }),
  dualCaptureApps: z.object({
    android: uniqueAppList(512).default([...DEFAULT_DUAL_CAPTURE_ANDROID_APPS]),
    macos: uniqueAppList(512).default([...DEFAULT_DUAL_CAPTURE_MACOS_APPS]),
    ios: uniqueAppList(512).default([...DEFAULT_DUAL_CAPTURE_IOS_APPS]),
  }).strict().default({
    android: [...DEFAULT_DUAL_CAPTURE_ANDROID_APPS],
    macos: [...DEFAULT_DUAL_CAPTURE_MACOS_APPS],
    ios: [...DEFAULT_DUAL_CAPTURE_IOS_APPS],
  }),
  adaptiveScreenshot: adaptiveScreenshotPolicySchema.default({}),
  captureCadence: captureCadencePolicySchema.default({}),
  notificationFilter: notificationFilterPolicySchema.default({}),
  /** Routine screen captures default to OCR-only so VLM is never invoked unless explicitly configured. */
  defaultScreenProcessing: screenImageProcessingModeSchema.default('ocr'),
  appProcessingRules: z.array(appImageProcessingRuleSchema).max(512).default([]).superRefine((rules, ctx) => {
    const seen = new Set<string>();
    for (const rule of rules) {
      const key = `${rule.platform}:${rule.appId}`;
      if (seen.has(key)) ctx.addIssue({ code: 'custom', message: `Duplicate app processing rule for ${key}` });
      seen.add(key);
    }
  }),
  rulePacks: uiRulesSchema.default([...DEFAULT_STARTER_UI_PAGE_RULES]),
}).strict();

export type CapturePolicy = z.infer<typeof capturePolicySchema>;

export function defaultCapturePolicy(): CapturePolicy {
  return capturePolicySchema.parse({});
}

/**
 * Resolve how Central processes an incoming screen capture image for a given (platform, appId).
 * Exact (platform, appId) rule takes precedence over platform='all', falling back to defaultScreenProcessing.
 */
export function resolveScreenImageProcessing(
  policy: Pick<CapturePolicy, 'defaultScreenProcessing' | 'appProcessingRules'>,
  target: { platform?: string; appId?: string },
): ScreenImageProcessingMode {
  const appId = target.appId?.trim() ?? '';
  const platform = target.platform === 'android' || target.platform === 'macos' || target.platform === 'ios' ? target.platform : undefined;
  if (appId) {
    if (platform) {
      const exact = policy.appProcessingRules.find(r => r.platform === platform && r.appId === appId);
      if (exact) return exact.mode;
    }
    const wildcard = policy.appProcessingRules.find(r => r.platform === 'all' && r.appId === appId);
    if (wildcard) return wildcard.mode;
  }
  return policy.defaultScreenProcessing;
}

export type AdaptiveScreenshotInput = {
  platform: 'android' | 'macos';
  appId: string;
  structuredSucceeded: boolean;
  structuredTextChars: number;
  truncated: boolean;
  emptyTree: boolean;
  largestMediaAreaRatio: number;
  lastScreenshotAgeMs?: number;
};

export type AdaptiveScreenshotDecision = {
  takeScreenshot: boolean;
  reason:
    | 'adaptive_disabled'
    | 'screenshot_cooldown'
    | 'dual_capture_app'
    | 'structured_unavailable'
    | 'empty_tree'
    | 'sparse_text'
    | 'truncated_tree'
    | 'large_media_surface'
    | 'structured_sufficient';
};

/**
 * Pure deterministic screenshot fallback decision shared across collectors.
 * Suppresses redundant screenshots when structured Accessibility capture is healthy,
 * while triggering screenshot OCR fallback when content is missing, truncated, image-heavy,
 * or belongs to an explicitly configured dual-capture app.
 */
export function decideAdaptiveScreenshot(
  input: AdaptiveScreenshotInput,
  policy: Pick<CapturePolicy, 'dualCaptureApps' | 'adaptiveScreenshot' | 'captureCadence'>,
): AdaptiveScreenshotDecision {
  if (!policy.adaptiveScreenshot.enabled) {
    return { takeScreenshot: false, reason: 'adaptive_disabled' };
  }
  if (
    input.lastScreenshotAgeMs !== undefined
    && input.lastScreenshotAgeMs < policy.captureCadence.screenshotMinIntervalMs
  ) {
    return { takeScreenshot: false, reason: 'screenshot_cooldown' };
  }
  const dualApps = policy.dualCaptureApps[input.platform] ?? [];
  if (input.appId && dualApps.includes(input.appId)) {
    return { takeScreenshot: true, reason: 'dual_capture_app' };
  }
  if (!input.structuredSucceeded) {
    return { takeScreenshot: true, reason: 'structured_unavailable' };
  }
  if (policy.adaptiveScreenshot.triggerOnEmptyTree && input.emptyTree) {
    return { takeScreenshot: true, reason: 'empty_tree' };
  }
  if (input.structuredTextChars < policy.adaptiveScreenshot.minTextChars) {
    return { takeScreenshot: true, reason: 'sparse_text' };
  }
  if (policy.adaptiveScreenshot.triggerOnTruncated && input.truncated) {
    return { takeScreenshot: true, reason: 'truncated_tree' };
  }
  if (
    policy.adaptiveScreenshot.triggerOnLargeMediaSurface
    && input.largestMediaAreaRatio >= policy.adaptiveScreenshot.largeMediaAreaRatio
  ) {
    return { takeScreenshot: true, reason: 'large_media_surface' };
  }
  return { takeScreenshot: false, reason: 'structured_sufficient' };
}

export type CapturePolicyPlatform = 'android' | 'macos' | 'ios';

/** Filter policy for a specific collector platform while preserving shared schema shape. */
export function capturePolicyForPlatform(policy: CapturePolicy, platform?: CapturePolicyPlatform): CapturePolicy {
  if (!platform) return structuredClone(policy);
  return {
    ...structuredClone(policy),
    excludedApps: {
      android: platform === 'android' ? [...policy.excludedApps.android] : [],
      macos: platform === 'macos' ? [...policy.excludedApps.macos] : [],
      ios: platform === 'ios' ? [...policy.excludedApps.ios] : [],
    },
    dualCaptureApps: {
      android: platform === 'android' ? [...policy.dualCaptureApps.android] : [],
      macos: platform === 'macos' ? [...policy.dualCaptureApps.macos] : [],
      ios: platform === 'ios' ? [...policy.dualCaptureApps.ios] : [],
    },
    appProcessingRules: policy.appProcessingRules
      .filter(rule => rule.platform === 'all' || rule.platform === platform)
      .map(rule => ({ ...rule })),
    rulePacks: platform === 'ios'
      ? []
      : policy.rulePacks
          .filter(rule => rule.platform === platform)
          .map(rule => structuredClone(rule)),
  };
}
