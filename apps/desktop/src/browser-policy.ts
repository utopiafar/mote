import type { Rectangle } from './contracts';

export const KNOWN_BROWSER_BUNDLE_IDS: ReadonlySet<string> = new Set([
  'com.apple.Safari',
  'com.google.Chrome',
  'com.microsoft.edgemac',
  'com.brave.Browser',
  'company.thebrowser.Browser',
  'com.vivaldi.Vivaldi',
  'org.mozilla.firefox',
]);

export function isBrowserAppId(appId: string | undefined): boolean {
  return Boolean(appId && KNOWN_BROWSER_BUNDLE_IDS.has(appId));
}

/** Normalize domain/host exclusions (exact host or subdomain suffix, e.g. "bank.example.com"). */
export function normalizeExcludedBrowserHosts(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200) {
    throw new Error('Expected at most 200 excluded browser hosts');
  }
  const normalized: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw new Error('Invalid excluded browser host');
    let host = raw.trim().toLowerCase();
    if (host.startsWith('*.')) host = host.slice(2);
    if (host.startsWith('.')) host = host.slice(1);
    host = host.replace(/\.+$/, '');
    if (!host || host.length > 253 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host)) {
      throw new Error('Invalid excluded browser host');
    }
    try {
      const canonical = new URL(`https://${host}`).hostname.toLowerCase().replace(/\.+$/, '');
      if (!canonical) throw new Error('Invalid excluded browser host');
      normalized.push(canonical);
    } catch {
      throw new Error('Invalid excluded browser host');
    }
  }
  return [...new Set(normalized)];
}

export function matchesExcludedBrowserHost(url: string | undefined, excludedHosts: readonly string[] | undefined): boolean {
  if (!excludedHosts || excludedHosts.length === 0) return false;
  // Fail closed: when host exclusions are configured, an unavailable or unparseable browser URL cannot bypass them.
  if (!url || !url.trim()) return true;
  let hostname: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return true;
  }
  if (!hostname) return true;
  return excludedHosts.some(rule => {
    const cleanRule = rule.trim().toLowerCase().replace(/\.+$/, '');
    return Boolean(cleanRule) && (hostname === cleanRule || hostname.endsWith(`.${cleanRule}`));
  });
}

/** Merge fixed owner masks with AX rejected-input pixel masks, reporting overflow rather than silently dropping masks. */
export function mergeNormalizedMasks(
  ownerMasks: readonly Rectangle[],
  rejectedMasks: readonly Rectangle[],
  maxMasks = 100,
): { masks: Rectangle[]; overflowed: boolean } {
  const result: Rectangle[] = [];
  let overflowed = false;
  const pushValid = (rect: Rectangle, trackOverflow: boolean) => {
    if (
      ![rect.x, rect.y, rect.width, rect.height].every(n => typeof n === 'number' && Number.isFinite(n)) ||
      rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 ||
      rect.x + rect.width > 1 || rect.y + rect.height > 1
    ) {
      if (trackOverflow) overflowed = true;
      return;
    }
    if (result.some(existing =>
      Math.abs(existing.x - rect.x) < 1e-4 &&
      Math.abs(existing.y - rect.y) < 1e-4 &&
      Math.abs(existing.width - rect.width) < 1e-4 &&
      Math.abs(existing.height - rect.height) < 1e-4
    )) {
      return;
    }
    if (result.length >= maxMasks) {
      if (trackOverflow) overflowed = true;
      return;
    }
    result.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  };
  for (const m of ownerMasks) pushValid(m, false);
  for (const m of rejectedMasks) pushValid(m, true);
  return { masks: result, overflowed };
}

export type CaptureTextSource = 'ax' | 'ocr' | 'ax_and_ocr' | 'none';

/** Combine AX text and optional local Vision OCR text without duplicating identical lines. */
export function combineAxAndVisionText(
  axText: string,
  visionText: string,
  maxChars = 100_000,
): { text: string; textSource: CaptureTextSource } {
  const cleanAx = axText.trim();
  const cleanVision = visionText.trim();
  if (!cleanAx && !cleanVision) return { text: '', textSource: 'none' };
  if (cleanAx && !cleanVision) return { text: cleanAx.slice(0, maxChars), textSource: 'ax' };
  if (!cleanAx && cleanVision) return { text: cleanVision.slice(0, maxChars), textSource: 'ocr' };

  const seen = new Set(cleanAx.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  const extraLines: string[] = [];
  for (const rawLine of cleanVision.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    extraLines.push(trimmed);
  }
  if (extraLines.length === 0) return { text: cleanAx.slice(0, maxChars), textSource: 'ax' };
  const combined = `${cleanAx}\n${extraLines.join('\n')}`;
  return { text: combined.slice(0, maxChars), textSource: 'ax_and_ocr' };
}
