import {
  extractUiPages,
  horizontalAlignmentSide,
  namedPage,
  snapshotViewportBounds,
  uiPageV3Schema,
  uiSnapshotSchema,
  type UiPageV3,
  type UiRule,
  type UiSnapshot,
} from '@mote/shared';
import type { NativeAxSnapshotNode } from './native-daemon';

const SEMANTIC_ADAPTER_ID = 'mote.semantic-tree';
const SEMANTIC_ADAPTER_VERSION = '1';
const SEMANTIC_KIND = 'page_outline';
const MAX_SEMANTIC_LINES = 256;
const MAX_OUTLINE_UTF8_BYTES = 16_384;

function simplifyMacRole(role: string, resourceId: string): string {
  if (resourceId === 'browser_url') return 'url';
  switch (role) {
    case 'AXHeading':
      return 'heading';
    case 'AXLink':
      return 'link';
    case 'AXButton':
    case 'AXMenuItem':
    case 'AXMenuButton':
      return 'button';
    case 'AXTabButton':
      return 'tab';
    case 'AXCheckBox':
    case 'AXRadioButton':
      return 'toggle';
    case 'AXImage':
      return 'image';
    case 'AXStaticText':
    case 'AXCell':
    case 'AXTextArea':
    default:
      return 'text';
  }
}

function clipUtf8(value: string, maxBytes: number): { text: string; clipped: boolean } {
  const buf = Buffer.from(value, 'utf8');
  if (buf.byteLength <= maxBytes) return { text: value, clipped: false };
  let out = '';
  let used = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) return { text: out, clipped: true };
    out += ch;
    used += size;
  }
  return { text: out, clipped: false };
}

export interface MacStructuredExtractionInput {
  readonly appId: string;
  readonly appVersion?: string;
  readonly windowTitle: string;
  readonly browserUrl?: string;
  readonly observedAt: string;
  readonly truncated: boolean;
  readonly nodes: readonly NativeAxSnapshotNode[];
  readonly rules: readonly UiRule[];
}

export interface MacStructuredExtractionResult {
  readonly layer: 'l1' | 'l2';
  readonly pages: UiPageV3[];
}

/**
 * Dual-layer macOS structured page extractor (isomorphic with Android Route S3):
 * - Layer 1: declarative v3 `uiPageRules` (local + Central starter/synced rule packs)
 * - Layer 2: universal `mote.semantic-tree` `page_outline` with simplified roles,
 *   deterministic `[left]`/`[right]` horizontal alignment tags, and browser URL.
 */
export function extractMacStructuredPages(input: MacStructuredExtractionInput): MacStructuredExtractionResult | undefined {
  if (!input.appId || !input.nodes.length) return undefined;

  const validIds = new Set<string>();
  const sanitizedNodes: UiSnapshot['nodes'] = [];
  let textBudget = 32_000;
  let clippedBySnapshot = input.truncated;
  for (const node of input.nodes.slice(0, 1200)) {
    if (validIds.has(node.id)) continue;
    if (node.parentId && !validIds.has(node.parentId)) continue;
    const text = node.text.length > textBudget ? node.text.slice(0, Math.max(0, textBudget)) : node.text;
    if (text.length < node.text.length) clippedBySnapshot = true;
    textBudget -= text.length;
    validIds.add(node.id);
    sanitizedNodes.push({
      id: node.id,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(node.childIndex !== undefined ? { childIndex: node.childIndex } : {}),
      resourceId: node.resourceId,
      role: node.role,
      bounds: { ...node.bounds },
      text,
    });
  }
  if (!sanitizedNodes.length) return undefined;

  const snapshot = uiSnapshotSchema.parse({
    appId: input.appId,
    appVersion: input.appVersion ?? '0',
    activity: input.windowTitle.slice(0, 300),
    observedAt: input.observedAt,
    nodes: sanitizedNodes,
    truncated: clippedBySnapshot,
  });

  // Layer 1: declarative rule packs
  const l1Pages = input.rules.length
    ? extractUiPages(snapshot, [...input.rules], 'macos', input.observedAt)
    : [];
  if (l1Pages.length > 0) {
    return { layer: 'l1', pages: l1Pages };
  }

  // Layer 2: isomorphic semantic outline with deterministic [left]/[right] layout alignment
  const container = snapshotViewportBounds(sanitizedNodes);
  const lines: string[] = [];
  let usedBytes = 0;
  let truncated = clippedBySnapshot;

  const pushLine = (rawLine: string): boolean => {
    if (lines.length >= MAX_SEMANTIC_LINES) {
      truncated = true;
      return false;
    }
    const sep = lines.length === 0 ? 0 : 1;
    const remaining = MAX_OUTLINE_UTF8_BYTES - usedBytes - sep;
    if (remaining <= 0) {
      truncated = true;
      return false;
    }
    const { text: fitted, clipped } = clipUtf8(rawLine, remaining);
    if (clipped) truncated = true;
    if (!fitted.trim()) {
      truncated = true;
      return false;
    }
    lines.push(fitted);
    usedBytes += sep + Buffer.byteLength(fitted, 'utf8');
    return !clipped;
  };

  if (input.windowTitle.trim()) {
    pushLine(`- [window] ${input.windowTitle.replace(/\s+/g, ' ').trim()}`);
  }
  if (input.browserUrl && !sanitizedNodes.some(n => n.resourceId === 'browser_url')) {
    pushLine(`- [url] ${input.browserUrl}`);
  }

  for (const node of sanitizedNodes) {
    const clean = node.text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const role = simplifyMacRole(node.role, node.resourceId);
    const side = role === 'text' && container
      ? horizontalAlignmentSide(node.bounds, container)
      : undefined;
    const sidePrefix = side === 'left' || side === 'right' ? `[${side}] ` : '';
    if (!pushLine(`- [${role}] ${sidePrefix}${clean}`)) break;
  }

  const outline = lines.join('\n').trim();
  if (!outline) return undefined;

  const page = uiPageV3Schema.parse(namedPage(
    snapshot,
    { id: SEMANTIC_ADAPTER_ID, version: SEMANTIC_ADAPTER_VERSION, kind: SEMANTIC_KIND },
    [{ name: 'outline', values: [{ text: outline, source: 'text' }] }],
    input.observedAt,
    truncated,
  ));
  return { layer: 'l2', pages: [page] };
}
