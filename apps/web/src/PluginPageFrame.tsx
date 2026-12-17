/** Standardized mount container for server-served plugin UI pages.
 * Shares theme CSS tokens, attaches a cache-busting plugin version query
 * parameter, and performs explicit postMessage token handshakes without ever
 * leaking credentials into the iframe URL query string. */
import React, { useEffect, useMemo, useRef } from 'react';
import { getLocale } from '@mote/shared/i18n';
import { normalizeBaseUrl } from './native-bridge';

export const SHARED_THEME_TOKEN_NAMES = [
  '--mote-background',
  '--mote-surface',
  '--mote-surface-raised',
  '--mote-ink',
  '--mote-muted',
  '--mote-accent',
  '--mote-hair',
  '--mote-tint',
  '--mote-font',
] as const;

export function collectSharedThemeTokens(
  doc: Partial<Document> | undefined = typeof document !== 'undefined' ? document : undefined,
): Record<string, string> {
  if (!doc?.documentElement || typeof getComputedStyle !== 'function') return {};
  const computed = getComputedStyle(doc.documentElement);
  const tokens: Record<string, string> = {};
  for (const name of SHARED_THEME_TOKEN_NAMES) {
    const value = computed.getPropertyValue(name).trim();
    if (value) tokens[name] = value;
  }
  return tokens;
}

export function buildPluginPageUrl(options: {
  entryPath: string;
  version?: string;
  scheme?: 'light' | 'dark';
  locale?: string;
  baseUrl?: string;
}): string {
  const { entryPath, version, scheme, locale, baseUrl } = options;
  if (!entryPath.startsWith('/') || entryPath.startsWith('//') || entryPath.includes('\\') || /[\r\n\t]/.test(entryPath)) {
    throw new Error('Plugin page entry path must be a single-origin absolute path');
  }
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const [pathname, existingQuery] = entryPath.split('?');
  const params = new URLSearchParams(existingQuery ?? '');
  if (version) params.set('v', version);
  if (scheme) params.set('theme', scheme);
  if (locale) params.set('lang', locale);
  const qs = params.toString();
  const suffix = qs ? `${pathname}?${qs}` : pathname!;
  return normalizedBase ? `${normalizedBase}${suffix}` : suffix;
}

export interface PluginPageFrameProps {
  title: string;
  entryPath: string;
  version?: string;
  scheme?: 'light' | 'dark';
  baseUrl?: string;
  token?: string;
  className?: string;
}

export function PluginPageFrame({
  title,
  entryPath,
  version,
  scheme = 'light',
  baseUrl,
  token,
  className = 'plugin-page-frame',
}: PluginPageFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const locale = getLocale();
  const src = useMemo(
    () => buildPluginPageUrl({ entryPath, version, scheme, locale, baseUrl }),
    [entryPath, version, scheme, locale, baseUrl],
  );
  const targetOrigin = useMemo(() => {
    const normalized = normalizeBaseUrl(baseUrl);
    if (normalized) return new URL(normalized).origin;
    if (typeof window !== 'undefined' && /^https?:$/.test(window.location.protocol)) return window.location.origin;
    return null;
  }, [baseUrl]);

  useEffect(() => {
    const postTheme = () => {
      const win = frameRef.current?.contentWindow;
      if (!win || !targetOrigin) return;
      win.postMessage({ type: 'mote:theme', scheme, tokens: collectSharedThemeTokens() }, targetOrigin);
    };
    const onMessage = (event: MessageEvent) => {
      if (!targetOrigin || event.origin !== targetOrigin) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type === 'mote:ready') {
        postTheme();
      } else if (data?.type === 'mote:auth-request' && token) {
        frameRef.current?.contentWindow?.postMessage(
          { type: 'mote:auth', headers: { Authorization: `Bearer ${token}` } },
          targetOrigin,
        );
      }
    };
    postTheme();
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [scheme, targetOrigin, token]);

  return (
    <iframe
      ref={frameRef}
      className={className}
      title={title}
      src={src}
      sandbox="allow-scripts allow-same-origin allow-forms"
      referrerPolicy="no-referrer"
      onLoad={() => {
        if (!targetOrigin) return;
        frameRef.current?.contentWindow?.postMessage(
          { type: 'mote:theme', scheme, tokens: collectSharedThemeTokens() },
          targetOrigin,
        );
      }}
    />
  );
}
