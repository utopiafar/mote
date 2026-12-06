import { moteText } from '@mote/shared/i18n';

export const KNOWN_MEETING_APP_IDS: Readonly<Record<string, string>> = {
  'us.zoom.xos': 'Zoom',
  'com.tencent.meeting': 'Tencent Meeting',
  'com.electron.lark': 'Lark',
  'com.bytedance.feishu': 'Feishu',
  'com.alibaba.DingTalkMac': 'DingTalk',
  'com.microsoft.teams2': 'Microsoft Teams',
  'com.microsoft.teams': 'Microsoft Teams',
  'com.tinyspeck.slackmacgap': 'Slack',
  'com.cisco.webexmeetingsapp': 'Webex',
  'com.apple.FaceTime': 'FaceTime',
};

const MEETING_URL_HOSTS: readonly { host: string; pathPrefix?: string; label: string }[] = [
  { host: 'meet.google.com', label: 'Google Meet' },
  { host: 'zoom.us', pathPrefix: '/j/', label: 'Zoom' },
  { host: 'teams.microsoft.com', label: 'Microsoft Teams' },
  { host: 'meeting.tencent.com', label: 'Tencent Meeting' },
  { host: 'vc.feishu.cn', label: 'Feishu' },
  { host: 'vc.larksuite.com', label: 'Lark' },
];

export interface MeetingSignalInput {
  readonly micActive: boolean;
  readonly meetingApps: readonly { readonly appId: string; readonly appName: string }[];
  readonly foregroundAppId?: string;
  readonly foregroundExcluded?: boolean;
  readonly browserUrl?: string;
  readonly recordingActive: boolean;
  readonly nowMs: number;
}

export interface MeetingPromptSuggestion {
  readonly key: string;
  readonly appName: string;
  readonly title: string;
  readonly body: string;
}

export function matchMeetingBrowserUrl(url: string | undefined): { key: string; label: string } | undefined {
  if (!url) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  for (const rule of MEETING_URL_HOSTS) {
    if (host === rule.host || host.endsWith(`.${rule.host}`)) {
      if (rule.pathPrefix && !parsed.pathname.startsWith(rule.pathPrefix)) continue;
      return { key: `web:${rule.host}`, label: rule.label };
    }
  }
  return undefined;
}

/**
 * Passive meeting-activity detector that ONLY produces user confirmation prompts.
 * Privacy invariant: NEVER auto-starts recording or opens the microphone.
 * Requires sustained mic activity + meeting app/URL (>= sustainMs) and enforces
 * per-target cooldown (30 min) so notifications never spam.
 */
export class MeetingDetector {
  private candidate?: { key: string; label: string; firstSeenMs: number };
  private readonly cooldownUntil = new Map<string, number>();

  constructor(
    private readonly sustainMs = 10_000,
    private readonly cooldownMs = 30 * 60_000,
  ) {}

  evaluate(input: MeetingSignalInput): MeetingPromptSuggestion | undefined {
    // Suppress detection when recording is already active, mic is idle, or the foreground app
    // is excluded by user privacy policy (never attribute global mic activity to a background app).
    if (input.recordingActive || !input.micActive || input.foregroundExcluded) {
      this.candidate = undefined;
      return undefined;
    }

    const match = this.resolveTarget(input);
    if (!match) {
      this.candidate = undefined;
      return undefined;
    }

    const blockedUntil = this.cooldownUntil.get(match.key) ?? 0;
    if (input.nowMs < blockedUntil) {
      this.candidate = undefined;
      return undefined;
    }

    if (!this.candidate || this.candidate.key !== match.key) {
      this.candidate = { key: match.key, label: match.label, firstSeenMs: input.nowMs };
      if (this.sustainMs > 0) return undefined;
    }

    if (input.nowMs - this.candidate.firstSeenMs < this.sustainMs) {
      return undefined;
    }

    this.cooldownUntil.set(match.key, input.nowMs + this.cooldownMs);
    this.candidate = undefined;
    return {
      key: match.key,
      appName: match.label,
      title: moteText('检测到可能正在进行会议（{0}）', match.label),
      body: moteText('点击打开 Mote 会议录音页面并手动确认开始。未确认前不会录音。'),
    };
  }

  dismiss(key: string, nowMs: number): void {
    this.cooldownUntil.set(key, nowMs + this.cooldownMs);
    if (this.candidate?.key === key) this.candidate = undefined;
  }

  reset(): void {
    this.candidate = undefined;
  }

  private resolveTarget(input: MeetingSignalInput): { key: string; label: string } | undefined {
    const urlMatch = matchMeetingBrowserUrl(input.browserUrl);
    if (urlMatch) return urlMatch;
    if (input.foregroundAppId && KNOWN_MEETING_APP_IDS[input.foregroundAppId]) {
      const running = input.meetingApps.find(a => a.appId === input.foregroundAppId);
      return { key: `app:${input.foregroundAppId}`, label: running?.appName || KNOWN_MEETING_APP_IDS[input.foregroundAppId]! };
    }
    const firstMeetingApp = input.meetingApps.find(a => Boolean(KNOWN_MEETING_APP_IDS[a.appId]));
    if (firstMeetingApp) {
      return { key: `app:${firstMeetingApp.appId}`, label: firstMeetingApp.appName || KNOWN_MEETING_APP_IDS[firstMeetingApp.appId]! };
    }
    return undefined;
  }
}
