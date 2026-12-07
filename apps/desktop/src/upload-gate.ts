import type { UploadGateConfig } from './contracts/settings';
export type { UploadGateConfig } from './contracts/settings';
/** Explicit owner privacy rules and deterministic secret redaction only; never infer intent or content value. */

export type GateDecision = 'allow' | 'drop' | 'hold';
export const defaultUploadGate: UploadGateConfig = { enabled: true, blockedText: [], failureAction: 'hold' };
export const REDACTED_SECRET = '[REDACTED_SECRET]';

export type SecretKind =
  | 'pem_private_key'
  | 'aws_access_key'
  | 'github_token'
  | 'api_secret_key'
  | 'jwt_token'
  | 'credential_url';

interface SecretPattern {
  readonly kind: SecretKind;
  readonly regex: () => RegExp;
  readonly replace?: (match: string) => string;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'pem_private_key',
    regex: () => /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  {
    kind: 'aws_access_key',
    regex: () => /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'github_token',
    regex: () => /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  },
  {
    kind: 'api_secret_key',
    regex: () => /\b(?:sk-(?:proj-|live-|test-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g,
  },
  {
    kind: 'jwt_token',
    regex: () => /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    kind: 'credential_url',
    regex: () => /\b(https?:\/\/)[^/\s:@]{1,128}:[^/\s@]{3,256}@([^\s/]+)/gi,
    replace: (match: string) => match.replace(/^(https?:\/\/)[^/\s:@]+:[^/\s@]+@/i, `$1${REDACTED_SECRET}@`),
  },
];

export function redactSecrets(input: string): { text: string; redacted: boolean; kinds: SecretKind[] } {
  if (!input) return { text: input, redacted: false, kinds: [] };
  let text = input;
  const kinds: SecretKind[] = [];
  for (const pattern of SECRET_PATTERNS) {
    const re = pattern.regex();
    let matched = false;
    text = text.replace(re, match => {
      matched = true;
      return pattern.replace ? pattern.replace(match) : REDACTED_SECRET;
    });
    if (matched) kinds.push(pattern.kind);
  }
  return { text, redacted: kinds.length > 0, kinds };
}

export function containsSecrets(input: string): boolean {
  if (!input) return false;
  return SECRET_PATTERNS.some(pattern => pattern.regex().test(input));
}

export function uploadGateConfig(value: unknown): UploadGateConfig {
  if (value === undefined) return structuredClone(defaultUploadGate);
  const v = value as UploadGateConfig;
  if (!v || typeof v.enabled !== 'boolean' || !['drop','hold','allow'].includes(v.failureAction) || !Array.isArray(v.blockedText) || v.blockedText.length > 100 || v.blockedText.some(t => typeof t !== 'string' || !t.trim() || t.length > 256)) throw Error('Invalid upload review settings');
  return {enabled:v.enabled, failureAction:v.failureAction, blockedText:[...new Set(v.blockedText)]};
}

export async function reviewUpload(config: UploadGateConfig, recognize: () => Promise<string>): Promise<GateDecision> {
  if (!config.enabled || !config.blockedText.length) return 'allow';
  try { const text = await recognize(); return config.blockedText.some(rule => text.includes(rule)) ? 'drop' : 'allow'; }
  catch { return config.failureAction; }
}

export interface ContentUploadReviewResult {
  readonly decision: GateDecision;
  readonly text: string;
  readonly windowTitle: string;
  readonly browserUrl?: string;
  readonly redacted: boolean;
  readonly secretDetected: boolean;
  readonly dropImage: boolean;
  readonly secretKinds: readonly SecretKind[];
}

/**
 * Unified deterministic content review combining owner blockedText rules with
 * deterministic secret detection/redaction.
 * Privacy invariant: if a secret is detected on an observation carrying a screenshot
 * without pixel bounding boxes, raw screenshot pixels are NEVER allowed to upload
 * (`dropImage: true`, and if no redacted text remains, decision is 'drop' or 'hold').
 */
export async function reviewContentUpload(
  config: UploadGateConfig,
  input: {
    readonly text: string;
    readonly extraTexts?: readonly string[];
    readonly windowTitle?: string;
    readonly browserUrl?: string;
    readonly hasImage: boolean;
    readonly imageOcrFailed?: boolean;
    readonly recognizeImageText?: () => Promise<string>;
  },
): Promise<ContentUploadReviewResult> {
  const scannedText = input.text;
  const extraTexts = input.extraTexts ?? [];
  const checkBlocked = (value: string) =>
    config.enabled && config.blockedText.length > 0 && config.blockedText.some(rule => value.includes(rule));

  const titleRaw = input.windowTitle ?? '';
  const urlRaw = input.browserUrl ?? '';

  if (checkBlocked(scannedText) || checkBlocked(titleRaw) || checkBlocked(urlRaw) || extraTexts.some(checkBlocked)) {
    return {
      decision: 'drop',
      text: '',
      windowTitle: '',
      browserUrl: undefined,
      redacted: true,
      secretDetected: false,
      dropImage: true,
      secretKinds: [],
    };
  }

  let imageOcrText = '';
  let ocrFailed = Boolean(input.imageOcrFailed);
  if (input.hasImage && input.recognizeImageText) {
    try {
      imageOcrText = await input.recognizeImageText();
    } catch {
      ocrFailed = true;
    }
  }

  if (imageOcrText && checkBlocked(imageOcrText)) {
    return {
      decision: 'drop',
      text: '',
      windowTitle: '',
      browserUrl: undefined,
      redacted: true,
      secretDetected: false,
      dropImage: true,
      secretKinds: [],
    };
  }

  const textRedacted = redactSecrets(scannedText);
  const titleRedacted = redactSecrets(titleRaw);
  const urlRedacted = input.browserUrl ? redactSecrets(input.browserUrl) : undefined;
  const imageTextRedacted = imageOcrText ? redactSecrets(imageOcrText) : undefined;
  const extraKinds = extraTexts.flatMap(t => (t ? redactSecrets(t).kinds : []));

  const kinds = [...new Set<SecretKind>([
    ...textRedacted.kinds,
    ...titleRedacted.kinds,
    ...(urlRedacted?.kinds ?? []),
    ...(imageTextRedacted?.kinds ?? []),
    ...extraKinds,
  ])];
  const secretDetected = kinds.length > 0;

  // Fail closed for screenshot pixel inspection independently of custom blockedText rules:
  // uninspected screenshot pixels must never upload when local OCR fails.
  if (ocrFailed && input.hasImage) {
    const decision: GateDecision = config.failureAction === 'drop' ? 'drop' : 'hold';
    return {
      decision,
      text: textRedacted.text,
      windowTitle: titleRedacted.text,
      browserUrl: urlRedacted?.text,
      redacted: secretDetected,
      secretDetected,
      dropImage: true,
      secretKinds: kinds,
    };
  }

  if (secretDetected && input.hasImage) {
    // Never allow raw screenshot pixels containing an unmasked secret to upload.
    const decision: GateDecision = config.failureAction === 'drop' ? 'drop' : 'hold';
    return {
      decision,
      text: textRedacted.text,
      windowTitle: titleRedacted.text,
      browserUrl: urlRedacted?.text,
      redacted: true,
      secretDetected: true,
      dropImage: true,
      secretKinds: kinds,
    };
  }

  return {
    decision: 'allow',
    text: textRedacted.text,
    windowTitle: titleRedacted.text,
    browserUrl: urlRedacted?.text,
    redacted: secretDetected,
    secretDetected,
    dropImage: false,
    secretKinds: kinds,
  };
}
