/** Typed JS <-> Native bridge contract exposed as `window.moteNative` when the
 * Central Web bundle runs inside the Android or iOS offline Web shell.
 * Falls back cleanly to `null` in ordinary desktop/mobile browsers. */

export type NativePlatform = 'android' | 'ios' | 'desktop' | 'web';
export type NativeHapticStyle = 'light' | 'medium' | 'heavy' | 'selection';

export interface NativeAuthConfig {
  readonly baseUrl?: string;
  readonly token: string;
  readonly serverExpiresAt?: number;
}

export interface NativeSharePayload {
  readonly title?: string;
  readonly text?: string;
  readonly url?: string;
}

export interface NativePickedFile {
  readonly name: string;
  readonly mimeType?: string;
  readonly size?: number;
  readonly dataBase64?: string;
}

export interface NativeCaptureStatus {
  readonly capturing: boolean;
  readonly paused: boolean;
  readonly pendingUploads: number;
  readonly policyRevision?: number;
}

export interface MoteNativeBridge {
  readonly platform: NativePlatform;
  readonly version?: string;
  getAuthConfig(): Promise<NativeAuthConfig | string | null> | NativeAuthConfig | string | null;
  goBack?(): Promise<boolean> | boolean | void;
  onThemeChange?(theme: 'light' | 'dark'): void;
  startRecording?(): Promise<boolean> | boolean | void;
  share?(payload: NativeSharePayload): Promise<boolean> | boolean | void;
  pickFile?(): Promise<readonly NativePickedFile[] | null> | readonly NativePickedFile[] | null;
  haptic?(style: NativeHapticStyle): void;
  captureStatus?(): Promise<NativeCaptureStatus | string | null> | NativeCaptureStatus | string | null;
}

declare global {
  interface Window {
    moteNative?: MoteNativeBridge;
    __moteHandleBack?: () => boolean;
  }
}

const VALID_PLATFORMS = new Set<string>(['android', 'ios', 'desktop', 'web']);

export function normalizeBaseUrl(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    return normalized || parsed.origin;
  } catch {
    return undefined;
  }
}

export function getNativeBridge(win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined): MoteNativeBridge | null {
  const candidate = win?.moteNative;
  if (!candidate || typeof candidate !== 'object') return null;
  if (typeof candidate.platform !== 'string' || !VALID_PLATFORMS.has(candidate.platform)) return null;
  if (typeof candidate.getAuthConfig !== 'function') return null;
  return candidate;
}

export function isEmbeddedShell(
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
  doc: Partial<Document> | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (getNativeBridge(win)) return true;
  const mode = doc?.documentElement?.dataset?.embed;
  return mode === 'mobile' || mode === 'shell';
}

function parseAuthPayload(raw: NativeAuthConfig | string | null | undefined): NativeAuthConfig | null {
  if (!raw) return null;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const record = obj as Record<string, unknown>;
  const token = typeof record.token === 'string' ? record.token.trim() : '';
  if (!token) return null;
  const baseUrl = record.baseUrl !== undefined ? normalizeBaseUrl(String(record.baseUrl)) : undefined;
  if (record.baseUrl !== undefined && record.baseUrl !== '' && !baseUrl) return null;
  const serverExpiresAt = typeof record.serverExpiresAt === 'number' && Number.isFinite(record.serverExpiresAt) && record.serverExpiresAt > 0
    ? record.serverExpiresAt
    : undefined;
  return { token, ...(baseUrl ? { baseUrl } : {}), ...(serverExpiresAt ? { serverExpiresAt } : {}) };
}

export async function readNativeAuth(
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): Promise<NativeAuthConfig | null> {
  const bridge = getNativeBridge(win);
  if (!bridge) return null;
  try {
    const raw = await bridge.getAuthConfig();
    return parseAuthPayload(raw);
  } catch {
    return null;
  }
}

export async function readNativeCaptureStatus(
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): Promise<NativeCaptureStatus | null> {
  const bridge = getNativeBridge(win);
  if (!bridge?.captureStatus) return null;
  try {
    const raw = await bridge.captureStatus();
    if (!raw) return null;
    const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== 'object') return null;
    const r = obj as Record<string, unknown>;
    if (typeof r.capturing !== 'boolean' || typeof r.paused !== 'boolean' || typeof r.pendingUploads !== 'number') return null;
    return {
      capturing: r.capturing,
      paused: r.paused,
      pendingUploads: Math.max(0, Math.floor(r.pendingUploads)),
      ...(typeof r.policyRevision === 'number' ? { policyRevision: r.policyRevision } : {}),
    };
  } catch {
    return null;
  }
}

export function notifyNativeTheme(
  theme: 'light' | 'dark',
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  try {
    getNativeBridge(win)?.onThemeChange?.(theme);
  } catch {
    // Ignore native host failures so theme updates never break Web rendering.
  }
}

export function triggerNativeHaptic(
  style: NativeHapticStyle,
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  try {
    getNativeBridge(win)?.haptic?.(style);
  } catch {
    // Optional native enhancement.
  }
}

const pageBackHandlers = new WeakMap<object, Array<() => boolean>>();

/** Exposes a single deterministic back-navigation callback that Android
 * `OnBackPressedDispatcher` or iOS edge-back can invoke before closing the shell. */
export function registerNativeBackHandler(
  handler: () => boolean,
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!win) return () => {};
  win.__moteHandleBack = handler;
  return () => {
    if (win.__moteHandleBack === handler) delete win.__moteHandleBack;
  };
}

/** Registers a page-level native-back handler invoked only after top-level shell overlays. */
export function registerPageNativeBackHandler(
  handler: () => boolean,
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!win) return () => {};
  let list = pageBackHandlers.get(win);
  if (!list) {
    list = [];
    pageBackHandlers.set(win, list);
  }
  list.push(handler);
  return () => {
    const current = pageBackHandlers.get(win);
    if (!current) return;
    const index = current.lastIndexOf(handler);
    if (index >= 0) current.splice(index, 1);
    if (!current.length) pageBackHandlers.delete(win);
  };
}

/** Runs registered page-level native-back handlers from innermost to outermost. */
export function invokePageNativeBackHandler(
  win: Partial<Window> | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  if (!win) return false;
  const current = pageBackHandlers.get(win);
  if (!current?.length) return false;
  const snapshot = current.slice();
  for (let i = snapshot.length - 1; i >= 0; i--) {
    if (snapshot[i]?.()) return true;
  }
  return false;
}
