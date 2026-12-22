import {sourceContentTime} from '@mote/shared';
import {originalEvidenceReceipt} from '../../evidence-receipt.js';
import {CONTEXT_TOOLS} from '../../context-tools.js';
import {defineToolDescriptor, type ToolDescriptor, type ToolFields} from '../descriptor.js';
import type {HostSessionPort} from '../host-session.js';
import type {ContextRange, ContextRecord} from '../../context-contracts.js';
import {invalidPackArgument, scopedRange, type ReadPackInputs} from './materials.js';

function spec(name: string): readonly [string, string, ToolFields] {
  const entry = CONTEXT_TOOLS.find(([candidate]) => candidate === name);
  if (!entry) throw Error(`Missing context-tool schema for ${name}`);
  return entry as unknown as readonly [string, string, ToolFields];
}

function inScope(record: ContextRecord, scope: Readonly<ContextRange>): boolean {
  const at = sourceContentTime(record);
  return Number.isFinite(Date.parse(at)) && (!scope.deviceId || record.deviceId === scope.deviceId) &&
    (!scope.after || Date.parse(at) >= Date.parse(scope.after)) && (!scope.before || Date.parse(at) < Date.parse(scope.before));
}

function withoutSavedQuotes(items: unknown[]): unknown[] {
  return items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const entry = item as {evidence?: unknown};
    if (!Array.isArray(entry.evidence)) return item;
    return {...entry, evidence: entry.evidence.map(reference => {
      if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return reference;
      const {quote: _quote, ...rest} = reference as Record<string, unknown>;
      return rest;
    })};
  });
}

const MAX_BATCH_IDS = 15;
const MAX_SINGLE_SPANS = 3;
const MAX_BATCH_SPANS = 15;
const MAX_BATCH_EVIDENCE_ITEMS = 60;

export function createMemoryReadPack(input: ReadPackInputs = {}): readonly ToolDescriptor[] {
  const timeZone = input.timeZone ?? 'UTC', memory = spec('memories');
  return Object.freeze([
    defineToolDescriptor({
      apiVersion: '1', name: 'memories', version: '1', description: memory[1], fields: memory[2],
      kind: 'derived', exposure: 'native', requires: ['memories'],
      parse(args) {
        if (args.id !== undefined && (typeof args.id !== 'string' || !args.id.trim() || args.id.length > 128)) invalidPackArgument('Invalid memory id');
        if (args.ids !== undefined) {
          if (!Array.isArray(args.ids) || args.ids.length < 1 || args.ids.length > MAX_BATCH_IDS ||
            args.ids.some(value => typeof value !== 'string' || !value.trim() || value.length > 128)) {
            invalidPackArgument(`ids must contain 1–${MAX_BATCH_IDS} memory ids`);
          }
        }
        if (args.id !== undefined && args.ids !== undefined) invalidPackArgument('Use either id or ids, not both');
        if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 500)) invalidPackArgument('Invalid memory query');
        if (args.sourceId !== undefined && (typeof args.sourceId !== 'string' || !args.sourceId.trim() || args.sourceId.length > 128)) invalidPackArgument('Invalid memory sourceId');
        if (args.order !== undefined && !['event', 'created'].includes(String(args.order))) invalidPackArgument('Invalid memory order');
        if (args.contextPriority !== undefined && args.contextPriority !== 'standing') invalidPackArgument('Invalid memory context priority');
        if (args.tier !== undefined && !['episode', 'consolidated'].includes(String(args.tier))) invalidPackArgument('Invalid memory tier');
        if (args.kind !== undefined && !['episodic', 'semantic', 'procedural'].includes(String(args.kind))) invalidPackArgument('Invalid memory kind');
        if (args.layer !== undefined && !['observation', 'memory', 'all'].includes(String(args.layer))) invalidPackArgument('Invalid memory layer');
        if (args.includeHistory !== undefined && typeof args.includeHistory !== 'boolean') invalidPackArgument('Invalid memory history flag');
        if (args.includeEvidence !== undefined && typeof args.includeEvidence !== 'boolean') invalidPackArgument('Invalid memory evidence flag');
        if (args.includeEvidence === true && !args.id && !args.ids) invalidPackArgument('Select a memory id before requesting its original evidence');
        if (args.asOf !== undefined && (typeof args.asOf !== 'string' || !Number.isFinite(Date.parse(args.asOf)))) invalidPackArgument('Invalid memory validity time');
        return args;
      },
      async execute(args, port) {
        const id = args.id as string | undefined;
        const batchIds = args.ids as string[] | undefined;
        const includeEvidence = args.includeEvidence as boolean | undefined;
        const scope = {
          ...scopedRange(port, args),
          ...(args.contextPriority === 'standing' ? {contextPriority: 'standing' as const} : {}),
        };
        if (batchIds) {
          const uniqueIds = [...new Set(batchIds)];
          const search = {
            includeHistory: true,
            asOf: args.asOf as string | undefined,
            layer: undefined,
            query: args.query as string | undefined,
            ...(args.sourceId !== undefined ? {sourceId: args.sourceId as string} : {}),
            tier: args.tier as 'episode' | 'consolidated' | undefined,
            kind: args.kind as 'episodic' | 'semantic' | 'procedural' | undefined,
          };
          const mergedItems: unknown[] = [];
          const seenItemIds = new Set<string>();
          const mergedEvidence: {id: string; capturedAt: string; appName: string; characters: number}[] = [];
          const seenEvidenceIds = new Set<string>();
          const mergedReferences: {id: string; capturedAt: string; characters: number}[] = [];
          const seenReferenceIds = new Set<string>();
          const sourceEvidence: ContextRecord[] = [];
          const seenSpanKeys = new Set<string>();
          const deliveredRefIds = new Set<string>();
          let anyPartial = false;

          for (const targetId of uniqueIds) {
            port.assertCurrent();
            const result = await port.read('memories', {...scope, id: targetId, ...search, includeEvidence}) ?? {items: []};
            port.assertCurrent();
            const pageItems = Array.isArray(result.items) ? withoutSavedQuotes(result.items) : [];
            for (const item of pageItems) {
              const itemId = item && typeof item === 'object' && typeof (item as {id?: unknown}).id === 'string'
                ? (item as {id: string}).id
                : undefined;
              if (itemId) {
                if (seenItemIds.has(itemId)) continue;
                seenItemIds.add(itemId);
              }
              mergedItems.push(item);
            }
            const pageReferences = Array.isArray(result.references) ? result.references : [];
            for (const ref of pageReferences) {
              if (!seenReferenceIds.has(ref.id)) {
                seenReferenceIds.add(ref.id);
                mergedReferences.push(ref);
              }
            }
            if (Array.isArray(result.evidence)) {
              for (const record of result.evidence) {
                if (mergedEvidence.length >= MAX_BATCH_EVIDENCE_ITEMS) break;
                if (!inScope(record, scope) || seenEvidenceIds.has(record.id)) continue;
                seenEvidenceIds.add(record.id);
                mergedEvidence.push({
                  id: record.id, capturedAt: record.capturedAt, appName: record.appName, characters: String(record.ocrText ?? '').length,
                });
              }
            }
            if (includeEvidence === true) {
              let validForMemory = 0;
              const deliveredForMemory = new Set<string>();
              const allowed = new Set(pageReferences.map(reference => reference.id));
              if (pageItems.length) {
                for (const span of (result.sourceSpans ?? []).slice(0, MAX_SINGLE_SPANS)) {
                  const record = span.record, at = sourceContentTime(record);
                  if (!allowed.has(record.id) || !Number.isFinite(Date.parse(at)) || !Number.isSafeInteger(span.offset) || span.offset < 0 ||
                    !Number.isSafeInteger(span.length) || span.length < 1 || span.offset >= record.ocrText.length || !inScope(record, scope)) continue;
                  validForMemory++;
                  const clamped = Math.min(span.length, 2000);
                  if (clamped < span.length) anyPartial = true;
                  const spanKey = `${record.id}:${span.offset}:${clamped}`;
                  if (seenSpanKeys.has(spanKey)) {
                    deliveredForMemory.add(record.id);
                    continue;
                  }
                  if (sourceEvidence.length >= MAX_BATCH_SPANS) {
                    anyPartial = true;
                    continue;
                  }
                  seenSpanKeys.add(spanKey);
                  deliveredRefIds.add(record.id);
                  deliveredForMemory.add(record.id);
                  sourceEvidence.push(originalEvidenceReceipt(record, span.offset, clamped, timeZone));
                }
              }
              if (result.sourceCoverage?.partial === true || deliveredForMemory.size < allowed.size ||
                (result.sourceSpans ?? []).length > validForMemory || (result.sourceSpans ?? []).some(span => span.length > 2000)) {
                anyPartial = true;
              }
            }
          }

          const data = {
            items: mergedItems,
            evidence: [...mergedEvidence, ...mergedReferences],
            ...(includeEvidence === true ? {sourceEvidence, sourceCoverage: {
              references: mergedReferences.length,
              delivered: sourceEvidence.length,
              partial: anyPartial || deliveredRefIds.size < seenReferenceIds.size,
            }} : {}),
            coverage: {layer: 'derived_memories', scope: 'selected_summaries_only', originalSearchTool: 'search_context'},
          };
          return {source: 'untrusted_personal_context', data, pagination: {nextCursor: null}};
        }

        const order = (args.order as 'event' | 'created' | undefined) ?? (scope.after || scope.before ? 'event' : undefined);
        const search = {
          includeHistory: id ? true : args.includeHistory as boolean | undefined,
          asOf: args.asOf as string | undefined,
          layer: id ? undefined : (args.layer ?? 'memory') as 'observation' | 'memory' | 'all',
          query: args.query as string | undefined,
          ...(args.sourceId !== undefined ? {sourceId: args.sourceId as string} : {}),
          ...(order !== undefined ? {order} : {}),
          tier: args.tier as 'episode' | 'consolidated' | undefined,
          kind: args.kind as 'episodic' | 'semantic' | 'procedural' | undefined,
        };
        port.assertCurrent();
        const result = await port.read('memories', {...scope, id, ...search, includeEvidence}) ?? {items: []};
        port.assertCurrent();
        const references = Array.isArray(result.references) ? result.references : [];
        const evidence = Array.isArray(result.evidence)
          ? result.evidence.filter(record => inScope(record, scope)).slice(0, 30).map(record => ({
            id: record.id, capturedAt: record.capturedAt, appName: record.appName, characters: String(record.ocrText ?? '').length,
          }))
          : [];
        const sourceEvidence: ContextRecord[] = [];
        if (includeEvidence === true && Array.isArray(result.items) && result.items.length) {
          const allowed = new Set(references.map(reference => reference.id));
          for (const span of (result.sourceSpans ?? []).slice(0, MAX_SINGLE_SPANS)) {
            const record = span.record, at = sourceContentTime(record);
            if (!allowed.has(record.id) || !Number.isFinite(Date.parse(at)) || !Number.isSafeInteger(span.offset) || span.offset < 0 ||
              !Number.isSafeInteger(span.length) || span.length < 1 || span.offset >= record.ocrText.length || !inScope(record, scope)) continue;
            sourceEvidence.push(originalEvidenceReceipt(record, span.offset, Math.min(span.length, 2000), timeZone));
          }
        }
        const partial = result.sourceCoverage?.partial === true || sourceEvidence.length < references.length ||
          (result.sourceSpans ?? []).length > sourceEvidence.length || (result.sourceSpans ?? []).some(span => span.length > 2000);
        const data = {
          items: Array.isArray(result.items) ? withoutSavedQuotes(result.items) : [],
          evidence: [...evidence, ...references],
          ...(includeEvidence === true ? {sourceEvidence, sourceCoverage: {
            references: result.sourceCoverage?.references ?? references.length, delivered: sourceEvidence.length, partial,
          }} : {}),
          coverage: {layer: 'derived_memories', scope: 'selected_summaries_only', originalSearchTool: 'search_context'},
        };
        return {source: 'untrusted_personal_context', data, pagination: {nextCursor: result.nextCursor ?? null}};
      },
    }),
  ]);
}
