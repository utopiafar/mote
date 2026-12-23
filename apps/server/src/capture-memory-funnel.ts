import type { CaptureInput, CaptureRecord } from '@mote/shared';
import { isMarketUpdateSurface } from './mobile-layout-parsers/surfaces.js';

export type CaptureMemorySignalTier = 'high' | 'medium' | 'suppressed';

export interface CaptureMemoryFunnelInput {
  source: string;
  deviceId?: string;
  appId?: string;
  observedAt?: string | number;
  nowMs?: number;
  durationMs?: number;
  text?: string;
  title?: string;
  ocrText?: string;
  imageBase64?: string;
  hasStoredImage?: boolean;
  isSystemMaintenance?: boolean;
  stateSeries?: readonly unknown[];
  hasUserInteraction?: boolean;
  objectType?: string;
}

/** Intake has validated image MIME for both inline and referenced images.
 * Stored captures have a blob reference and may
 * already have a rendered notification body in place of the original empty OCR. */
export function captureMemoryFunnelInput(input: CaptureInput | CaptureRecord): CaptureMemoryFunnelInput {
  const notification = input.metadata?.notification;
  const media = input.metadata?.media?.sessions;
  const page = input.metadata?.uiPage;
  const ocrText = notification ? '' : input.ocrText;
  const text = ocrText || [
    notification?.title, notification?.text, notification?.bigText, notification?.subText, ...(notification?.textLines ?? []),
    ...(media ?? []).flatMap(session => [session.title, session.artist, session.album]),
  ].filter(Boolean).join('\n');
  return {
    source: input.source, deviceId: input.deviceId, appId: input.appId, observedAt: input.capturedAt,
    durationMs: page ? Math.max(0, Date.parse(page.observations.lastAt) - Date.parse(page.observations.firstAt)) : input.durationMs,
    text, title: input.windowTitle, ocrText,
    isSystemMaintenance: isMarketUpdateSurface(input.appId, input.metadata?.activityName, input.metadata?.rawUiTree),
    ...('blobHash' in input ? { hasStoredImage: Boolean(input.blobHash) } : { imageBase64: input.imageBase64, hasStoredImage: Boolean(input.imageMime) }),
    stateSeries: input.stateSeries?.samples, objectType: page?.objects[0]?.kind,
  };
}

export interface CaptureMemoryFunnelDecision {
  admit: boolean;
  reason: string;
  signalTier: CaptureMemorySignalTier;
}

export interface CaptureMemoryFunnelStats {
  evaluated: number;
  admitted: number;
  suppressed: number;
  reasons: Readonly<Record<string, number>>;
}

interface PageFingerprint {
  normalized: string;
  bigrams: ReadonlySet<string>;
}

interface StreamState {
  lastActivityAt?: number;
  pages: PageFingerprint[];
}

const MAX_STREAMS = 256;
const MAX_PAGES_PER_STREAM = 32;
const ACTIVITY_THROTTLE_MS = 60_000;

const SYSTEM_APP = /(?:^|[.\-_/])(?:launcher|systemui|inputmethod|keyguard|permissioncontroller|packageinstaller|lockscreen|loginwindow|systempreferences|windowmanager)(?:$|[.\-_/])|(?:^|\.)miui\.home$|(?:^|\.)android\.settings$|(?:^|\/)(?:finder|explorer)(?:\.exe)?$/i;
const SYSTEM_WINDOW = /^(?:桌面|主屏幕|系统界面|锁屏|通知栏|控制中心|输入法|home screen|launcher|system ui|lock screen|notification shade|control center|keyboard)$/i;
const CREDENTIAL_APP = /(?:^|[.\-_/])(?:passwords?|onepassword|1password|passkeys?|authenticator|2fa|otp)(?:$|[.\-_/])/i;
const VERIFICATION_CONTEXT = /验证码|校验码|动态口令|动态码|一次性密码|verification\s*code|one[-\s]*time\s*(?:code|password)|\botp\b|\b2fa\b/i;
const VERIFICATION_ENTRY = /请输入.{0,12}(?:验证码|校验码|动态口令)|输入.{0,12}(?:验证码|校验码|动态口令)|enter.{0,24}(?:verification\s*code|one[-\s]*time\s*(?:code|password))|(?:验证码|校验码).{0,8}(?:登录|验证|确认)/i;
const PASSWORD_ENTRY = /请输入.{0,12}(?:登录|支付|交易|取款)?密码|输入.{0,12}(?:登录|支付|交易|取款)?密码|enter\s+(?:your\s+)?(?:login\s+|payment\s+)?password|password\s+required|(?:指纹|面容).{0,10}(?:验证|支付|确认)|(?:fingerprint|face\s*id|biometric).{0,24}(?:authenticate|verify|pay|confirm)/i;
const FINANCIAL_BALANCE = /账户余额|可用余额|当前余额|总资产|净资产|账户资产|资产总览|account\s+balance|available\s+balance|total\s+assets|net\s+worth/i;
const CARD_CONTEXT = /银行卡|信用卡|借记卡|bank\s+card|credit\s+card|debit\s+card|card\s+number|卡号/i;
const ID_CONTEXT = /身份证|居民身份证|national\s+id|identity\s+card|id\s+number/i;
const FEED_SHELL = /推荐|为你推荐|热门|发现|首页|关注|for\s+you|recommended|trending|explore|home/i;
const NAVIGATION_ONLY = /^(?:推荐|为你推荐|热门|发现|首页|关注|消息|我的|分类|搜索|返回|更多|home|for you|recommended|trending|explore|search|back|more|profile|messages?|[\s|·•\-_,，。:：/]+)$/i;

function effectiveText(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, '').trim();
}

function normalizeSimilarityText(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, '').replace(/[\p{P}\p{S}]+/gu, '');
}

function bigrams(value: string): Set<string> {
  const result = new Set<string>();
  for (let index = 0; index < value.length - 1; index++) result.add(value.slice(index, index + 2));
  return result;
}

function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): { jaccard: number; containment: number } {
  if (!left.size || !right.size) return { jaccard: 0, containment: 0 };
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let intersection = 0;
  for (const value of small) if (large.has(value)) intersection++;
  return {
    jaccard: intersection / (left.size + right.size - intersection),
    containment: intersection / small.size,
  };
}

function timestamp(input: CaptureMemoryFunnelInput): number {
  if (Number.isFinite(input.nowMs)) return Number(input.nowMs);
  if (typeof input.observedAt === 'number' && Number.isFinite(input.observedAt)) return input.observedAt;
  if (typeof input.observedAt === 'string') {
    const parsed = Date.parse(input.observedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function isSystemInterface(appId: string, title: string, hasBody: boolean): boolean {
  return SYSTEM_APP.test(appId) || (!hasBody && SYSTEM_WINDOW.test(title.trim()));
}

export function isNavigationOnly(line: string): boolean {
  return NAVIGATION_ONLY.test(line.trim());
}

export function hasMeaningfulStateSeries(series: readonly unknown[] | undefined): boolean {
  if (!series || series.length < 2) return false;
  return new Set(series.map((entry) => JSON.stringify(entry)).filter(Boolean)).size > 1;
}

function isSensitiveText(text: string): string | undefined {
  if (VERIFICATION_ENTRY.test(text) || (VERIFICATION_CONTEXT.test(text) && /(?<!\d)\d{4,8}(?!\d)/.test(text))) {
    return 'sensitive_verification';
  }
  if (PASSWORD_ENTRY.test(text)) return 'sensitive_credentials';
  if (CARD_CONTEXT.test(text) && /(?<!\d)(?:\d[ -]?){12,19}(?!\d)/.test(text)) return 'sensitive_payment_card';
  if (ID_CONTEXT.test(text) && /(?<!\d)(?:\d{15}|\d{17}[\dXx])(?![\dXx])/.test(text)) return 'sensitive_identity';
  if (/\bcvv\b|\bcvc\b|安全码/i.test(text) && /(?<!\d)\d{3,4}(?!\d)/.test(text)) return 'sensitive_payment_card';
  if (FINANCIAL_BALANCE.test(text) && /(?:[¥￥$]|USD|CNY|人民币|\d)/i.test(text)) return 'sensitive_financial_account';
  return undefined;
}

export class CaptureMemoryFunnel {
  private readonly streams = new Map<string, StreamState>();
  private readonly reasons: Record<string, number> = {};
  private evaluated = 0;
  private admitted = 0;

  evaluate(input: CaptureMemoryFunnelInput): CaptureMemoryFunnelDecision {
    const decision = this.decide(input);
    this.evaluated++;
    if (decision.admit) this.admitted++;
    this.reasons[decision.reason] = (this.reasons[decision.reason] ?? 0) + 1;
    return decision;
  }

  stats(): CaptureMemoryFunnelStats {
    return {
      evaluated: this.evaluated,
      admitted: this.admitted,
      suppressed: this.evaluated - this.admitted,
      reasons: { ...this.reasons },
    };
  }

  private decide(input: CaptureMemoryFunnelInput): CaptureMemoryFunnelDecision {
    const source = input.source;
    const text = [input.title, input.text, input.ocrText].filter(Boolean).join('\n');
    const compact = effectiveText(text);
    const bodyCompact = effectiveText([input.text, input.ocrText].filter(Boolean).join('\n'));
    const appId = input.appId ?? '';

    if (isSystemInterface(appId, input.title ?? '', Boolean(bodyCompact)) ||
        ((source === 'ui_page' || source === 'screen') && input.isSystemMaintenance)) {
      return this.suppress('system_interface');
    }
    if (CREDENTIAL_APP.test(appId)) return this.suppress('sensitive_credential_app');
    const sensitive = isSensitiveText(text);
    if (sensitive) return this.suppress(sensitive);

    if (source === 'screen' && !effectiveText(input.ocrText) && !input.imageBase64?.trim() && !input.hasStoredImage) {
      return this.suppress('empty_screen');
    }

    if (source === 'note' || source === 'media' || source === 'device_event') {
      return { admit: true, reason: 'high_signal_source', signalTier: 'high' };
    }
    if (source === 'notification' && compact.length >= 8) {
      return { admit: true, reason: 'high_signal_notification', signalTier: 'high' };
    }
    if (source === 'activity') return this.activity(input, compact);
    if (source === 'ui_page') return this.uiPage(input, text, compact);
    return { admit: true, reason: 'default_admit', signalTier: 'medium' };
  }

  private activity(input: CaptureMemoryFunnelInput, compact: string): CaptureMemoryFunnelDecision {
    const duration = input.durationMs;
    const meaningfulSeries = hasMeaningfulStateSeries(input.stateSeries);
    if (duration !== undefined && duration <= 0 && !meaningfulSeries) return this.suppress('activity_zero_duration');
    if (duration !== undefined && duration < 2_000 && !meaningfulSeries && compact.length < 20) {
      return this.suppress('activity_short_fragment');
    }
    if (!compact && !meaningfulSeries) {
      const state = this.stream(input);
      const now = timestamp(input);
      // A manual range can visit the same burst newest first.
      if (state.lastActivityAt !== undefined && Math.abs(now - state.lastActivityAt) < ACTIVITY_THROTTLE_MS) {
        return this.suppress('activity_burst');
      }
      state.lastActivityAt = now;
    }
    return {
      admit: true,
      reason: meaningfulSeries ? 'activity_state_sequence' : 'activity_admit',
      signalTier: meaningfulSeries || compact.length >= 20 ? 'high' : 'medium',
    };
  }

  private uiPage(input: CaptureMemoryFunnelInput, text: string, compact: string): CaptureMemoryFunnelDecision {
    const meaningfulTitle = effectiveText(input.title).length >= 4 && !isNavigationOnly(input.title ?? '');
    const meaningfulObject = effectiveText(input.objectType).length >= 4;
    if (input.hasUserInteraction) return { admit: true, reason: 'ui_page_user_interaction', signalTier: 'high' };
    if (compact.length < 20 && !meaningfulTitle && !meaningfulObject) return this.suppress('ui_page_low_information');

    const normalized = normalizeSimilarityText(text);
    const state = this.stream(input);
    if (normalized.length >= 20) {
      const fingerprint = { normalized, bigrams: bigrams(normalized) };
      for (let index = state.pages.length - 1; index >= 0; index--) {
        const previous = state.pages[index];
        if (previous.normalized === normalized) return this.suppress('ui_page_exact_duplicate');
        const similarity = overlap(previous.bigrams, fingerprint.bigrams);
        if (normalized.length < previous.normalized.length && similarity.containment >= 0.9 && previous.normalized.length - normalized.length < 40) {
          return this.suppress('ui_page_scroll_subset');
        }
        if (similarity.jaccard >= 0.88) return this.suppress('ui_page_near_duplicate');
      }
      state.pages.push(fingerprint);
      if (state.pages.length > MAX_PAGES_PER_STREAM) state.pages.shift();
    }

    const duration = input.durationMs;
    const shallow = duration !== undefined && duration > 0 && duration < 3_000;
    if (shallow && compact.length < 120 && FEED_SHELL.test(text) && !meaningfulObject) {
      return this.suppress('shallow_feed_shell');
    }
    return { admit: true, reason: 'ui_page_content', signalTier: compact.length >= 80 ? 'high' : 'medium' };
  }

  private stream(input: CaptureMemoryFunnelInput): StreamState {
    const key = `${input.deviceId ?? ''}\u0000${input.appId ?? ''}`;
    const existing = this.streams.get(key);
    if (existing) {
      this.streams.delete(key);
      this.streams.set(key, existing);
      return existing;
    }
    const created: StreamState = { pages: [] };
    this.streams.set(key, created);
    if (this.streams.size > MAX_STREAMS) {
      const oldest = this.streams.keys().next().value;
      if (oldest !== undefined) this.streams.delete(oldest);
    }
    return created;
  }

  private suppress(reason: string): CaptureMemoryFunnelDecision {
    return { admit: false, reason, signalTier: 'suppressed' };
  }
}

export function createCaptureMemoryFunnel(): CaptureMemoryFunnel {
  return new CaptureMemoryFunnel();
}
