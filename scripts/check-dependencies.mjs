#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';

const ALLOWED_FTS_TRIGGER_PREFIXES = ['items_v2_fts_', 'memories_fts_'];

const RETIRED_V1_TABLES = [
  // U4-3
  'captures',
  'captures_fts',
  // U4-2 file_* (6)
  'file_heads',
  'file_versions',
  'file_artifacts',
  'file_chunks',
  'file_evidence_links',
  'file_jobs',
  // U4-1 source_* (3) + settings (1) + sub-queues (4)
  'source_connections',
  'source_heads',
  'source_versions',
  'settings',
  'import_jobs',
  'action_jobs',
  'assistant_change_work',
  'material_memory_requests',
  // U4-2 material_* (8)
  'material_heads',
  'material_revisions',
  'material_members',
  'material_blocks',
  'material_block_versions',
  'material_block_payloads',
  'material_evidence',
  'material_evidence_dependencies',
  // U3-2 (2)
  'item_artifacts',
  'ctx_artifact_edges',
  // U3-1 (10 dependency/edge tables)
  'memory_dependencies',
  'memory_batch_dependencies',
  'memory_job_dependencies',
  'memory_deletion_dependencies',
  'owner_question_dependencies',
  'assistant_card_evidence',
  'assistant_card_context',
  'assistant_commitment_evidence',
  'assistant_commitment_context',
  'task_evidence',
  // U1-2 (5 legacy declaration tables)
  'capture_import_declarations',
  'import_owner_declarations',
  'record_context_declarations',
  'source_context_declarations',
  'material_owner_declarations',
];

const AMBIENT_FORBIDDEN_TOKENS = [
  'AmbientContext',
  'ambientContext',
  'ambientContextSchema',
  'AmbientOwnerIdentity',
  'AmbientVoiceprintSpeaker',
  'ambient-context',
  'ownerIdentity',
  'voiceprintSpeakers',
  'callParticipantContext',
];

const EVENT_LOOP_YIELD_HELPER = 'apps/server/src/event-loop-yield.ts';
const HOT_JSON_SCAN_TABLES = '(?:items|memories|evidence_links|jobs|owner_questions|conversation_turns)';
const HOT_JSON_SCAN_BASELINE = {
  'apps/server/src/action-input-scope.ts': 3,
  'apps/server/src/actions.ts': 4,
  'apps/server/src/activity.ts': 38,
  'apps/server/src/ambient-context.ts': 4,
  'apps/server/src/archived-files.ts': 4,
  'apps/server/src/asset-evidence-schema.ts': 8,
  'apps/server/src/assistant-card-storage.ts': 12,
  'apps/server/src/assistant-cards.ts': 13,
  'apps/server/src/assistant-change-feed.ts': 12,
  'apps/server/src/assistant-commitment-storage.ts': 1,
  'apps/server/src/assistant-commitments.ts': 1,
  'apps/server/src/assistant-followup.ts': 31,
  'apps/server/src/assistant-goals.ts': 1,
  'apps/server/src/assistant-ideas.ts': 3,
  'apps/server/src/assistant-task-acceptance.ts': 4,
  'apps/server/src/assistant-task-steering.ts': 2,
  'apps/server/src/assistant-tasks.ts': 3,
  'apps/server/src/assistant-understanding.ts': 2,
  'apps/server/src/background-model-authorization.ts': 6,
  'apps/server/src/background-worker-entry.ts': 5,
  'apps/server/src/batch-processing.ts': 3,
  'apps/server/src/capture-context.ts': 7,
  'apps/server/src/capture-raw-reader.ts': 7,
  'apps/server/src/capture-session-members.ts': 4,
  'apps/server/src/capture-timeline.ts': 7,
  'apps/server/src/coding-conversation.ts': 3,
  'apps/server/src/connectors/lark-state.ts': 2,
  'apps/server/src/connectors/recording-state.ts': 16,
  'apps/server/src/context-annotations.ts': 2,
  'apps/server/src/context-recall.ts': 8,
  'apps/server/src/conversation-lineage.ts': 4,
  'apps/server/src/conversation-queue.ts': 1,
  'apps/server/src/conversation-retention.ts': 8,
  'apps/server/src/conversations.ts': 27,
  'apps/server/src/cross-source-dedup.ts': 11,
  'apps/server/src/deletion-service.ts': 14,
  'apps/server/src/evidence-archive.ts': 17,
  'apps/server/src/evidence-dependencies.ts': 7,
  'apps/server/src/evidence-image.ts': 2,
  'apps/server/src/evidence-links.ts': 5,
  'apps/server/src/evidence-reader.ts': 24,
  'apps/server/src/evidence-scope-record.ts': 1,
  'apps/server/src/evidence-store.ts': 31,
  'apps/server/src/fact-stream.ts': 8,
  'apps/server/src/features/memory/runtime.ts': 3,
  'apps/server/src/file-access.ts': 7,
  'apps/server/src/file-attachments.ts': 6,
  'apps/server/src/file-observations.ts': 1,
  'apps/server/src/file-processing.ts': 5,
  'apps/server/src/files.ts': 10,
  'apps/server/src/first-device-data.ts': 6,
  'apps/server/src/host.ts': 3,
  'apps/server/src/hotwords.ts': 3,
  'apps/server/src/image-processing.ts': 6,
  'apps/server/src/import-memory-progress.ts': 2,
  'apps/server/src/imports.ts': 6,
  'apps/server/src/insight-snapshots.ts': 13,
  'apps/server/src/job-queue.ts': 9,
  'apps/server/src/material-derivation.ts': 1,
  'apps/server/src/material-note-deletion.ts': 1,
  'apps/server/src/material-organizers.ts': 27,
  'apps/server/src/material-portable.ts': 16,
  'apps/server/src/material-type-filter.ts': 4,
  'apps/server/src/materials.ts': 32,
  'apps/server/src/memory-evidence-revocation.ts': 11,
  'apps/server/src/memory-original-retention.ts': 1,
  'apps/server/src/memory-phase-outputs.ts': 11,
  'apps/server/src/memory-pipeline.ts': 33,
  'apps/server/src/memory-storage-schema.ts': 1,
  'apps/server/src/memory.ts': 28,
  'apps/server/src/model-authorization-host.ts': 9,
  'apps/server/src/nav-state.ts': 1,
  'apps/server/src/operation-projection.ts': 13,
  'apps/server/src/operations.ts': 8,
  'apps/server/src/owner-identity-reprocess.ts': 9,
  'apps/server/src/owner-identity.ts': 3,
  'apps/server/src/owner-library-browse.ts': 18,
  'apps/server/src/owner-questions-schema.ts': 11,
  'apps/server/src/owner-questions.ts': 4,
  'apps/server/src/plugins/insight-auto-analyzer.ts': 2,
  'apps/server/src/plugins/memory-deletions.ts': 5,
  'apps/server/src/plugins/plugin-context-service.ts': 14,
  'apps/server/src/processing-runtime.ts': 1,
  'apps/server/src/retirement-hooks.ts': 27,
  'apps/server/src/source-catalog.ts': 7,
  'apps/server/src/source-pipelines.ts': 2,
  'apps/server/src/sources.ts': 2,
  'apps/server/src/task-evidence.ts': 2,
  'apps/server/src/unified-storage.ts': 2,
  'apps/server/src/usage-statistics.ts': 14,
  'apps/server/src/working-memory.ts': 1,
};

function walkSourceFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (/\.(?:ts|mts|js|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out.sort();
}

/** Replace JS/TS line & block comments with spaces while preserving newlines for line numbers. */
function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  let templateDepth = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (templateDepth > 0) {
      if (ch === '\\' && i + 1 < source.length) {
        out += ch + next;
        i += 2;
        continue;
      }
      if (ch === '`') {
        templateDepth--;
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '`') {
      templateDepth++;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** Extract a balanced brace/paren block starting at the first open token after `anchorRegex`. */
function extractBlock(text, anchorRegex, openChar = '{', closeChar = '}') {
  const m = anchorRegex.exec(text);
  if (!m) return null;
  const openIdx = text.indexOf(openChar, m.index + m[0].length - 1);
  if (openIdx < 0) return null;
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === openChar) depth++;
    else if (text[i] === closeChar) {
      depth--;
      if (depth === 0) return { start: m.index, text: text.slice(m.index, i + 1) };
    }
  }
  return null;
}

function runArchitectureChecks(repoRoot) {
  const violations = [];
  const serverSrc = join(repoRoot, 'apps', 'server', 'src');
  if (!existsSync(serverSrc)) {
    violations.push(`[setup] Missing server source directory: ${serverSrc}`);
    return violations;
  }
  const files = walkSourceFiles(serverSrc);

  // Gate 1: Zero business triggers (only explicit allowlisted pure FTS5 sync triggers).
  const triggerRe = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[A-Za-z_]\w*\.)?["'`[]?([A-Za-z_]\w*)["'`\]]?/gi;

  // Gate 3: Single-track Clean v2 storage (forbid retired v1 tables in SQL table positions).
  const retiredAlt = RETIRED_V1_TABLES.join('|');
  const retiredSqlPatterns = [
    new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|REFERENCES)\\s+(?:main\\.)?["'\`\\[]?(${retiredAlt})\\b`, 'gi'),
    new RegExp(`\\b(?:CREATE\\s+(?:VIRTUAL\\s+|TEMP(?:ORARY)?\\s+)?TABLE|ALTER\\s+TABLE)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:main\\.)?["'\`\\[]?(${retiredAlt})\\b`, 'gi'),
    new RegExp(`\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:[A-Za-z_]\\w*\\.)?[A-Za-z_]\\w*\\s+ON\\s+(?:main\\.)?["'\`\\[]?(${retiredAlt})\\b`, 'gi'),
    new RegExp(`\\bPRAGMA\\s+table_info\\s*\\(\\s*["'\`\\[]?(${retiredAlt})["'\`\\]]?\\s*\\)`, 'gi'),
    new RegExp(`\\b(?:hasTable|tableExists|hasColumn)\\s*\\([^;\\n)]*['"\`](${retiredAlt})['"\`]`, 'g'),
    new RegExp(`\\bthis\\.has\\s*\\(\\s*['"\`](${retiredAlt})['"\`]\\s*\\)`, 'g'),
    new RegExp(`\\bsqlite_master\\b[^;\\n]*\\bname\\s*=\\s*['"\`](${retiredAlt})['"\`]`, 'gi'),
  ];

  // Strip `DROP TABLE/TRIGGER/INDEX/VIEW [IF EXISTS] ...` clauses so cleanup DDL is allowed.
  const dropStmtRe = /\bDROP\s+(?:TABLE|TRIGGER|INDEX|VIEW)\s+(?:IF\s+EXISTS\s+)?(?:main\.)?[A-Za-z_]\w*/gi;
  const rawSetImmediateRe = /(?<![A-Za-z0-9_$.])setImmediate\s*\(/g;
  const sqlLiteralRe = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs;
  const hotTableRe = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\\s+(?:main\\.)?["'\`\\[]?${HOT_JSON_SCAN_TABLES}\\b`, 'i');
  const hotJsonScanRe = /\bjson_(?:extract|each)\s*\(|\bCOALESCE\s*\(\s*context_end\s*,\s*context_at\s*,\s*occurred_at/gi;

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const code = stripComments(raw);
    const rel = relative(repoRoot, file).replaceAll('\\', '/');

    // Gate 4: Event-loop yielding is centralized so every call retains the burst budget.
    if (rel !== EVENT_LOOP_YIELD_HELPER) {
      rawSetImmediateRe.lastIndex = 0;
      let sm;
      while ((sm = rawSetImmediateRe.exec(code)) !== null) {
        violations.push(`[gate-4:no-raw-setImmediate] ${rel}:${lineNumberAt(raw, sm.index)} bare setImmediate call (use ${EVENT_LOOP_YIELD_HELPER})`);
      }
    }

    // Gate 5: Existing large-table JSON scans may only decrease, per file.
    let hotJsonScans = 0;
    let firstHotJsonScan = -1;
    for (const literal of code.matchAll(sqlLiteralRe)) {
      if (!hotTableRe.test(literal[0])) continue;
      for (const scan of literal[0].matchAll(hotJsonScanRe)) {
        if (firstHotJsonScan < 0) firstHotJsonScan = literal.index + scan.index;
        hotJsonScans++;
      }
    }
    const hotJsonBaseline = HOT_JSON_SCAN_BASELINE[rel] ?? 0;
    if (hotJsonScans > hotJsonBaseline) {
      violations.push(`[gate-5:no-new-hot-json-scan] ${rel}:${lineNumberAt(raw, firstHotJsonScan)} large-table JSON scans increased from ${hotJsonBaseline} to ${hotJsonScans} (per-file ratchet baseline)`);
    }

    // Gate 1
    triggerRe.lastIndex = 0;
    let tm;
    while ((tm = triggerRe.exec(code)) !== null) {
      const name = tm[1];
      const allowed = ALLOWED_FTS_TRIGGER_PREFIXES.some(prefix => name.startsWith(prefix));
      if (!allowed) {
        violations.push(`[gate-1:zero-business-triggers] ${rel}:${lineNumberAt(raw, tm.index)} disallowed trigger "${name}" (only ${ALLOWED_FTS_TRIGGER_PREFIXES.join('* / ')}* FTS5 sync triggers are allowed)`);
      }
    }

    // Gate 3
    const sanitizedForGate3 = code.replace(dropStmtRe, m => ' '.repeat(m.length));
    for (const re of retiredSqlPatterns) {
      re.lastIndex = 0;
      let rm;
      while ((rm = re.exec(sanitizedForGate3)) !== null) {
        // Guard against English prose inside `Error('... update settings ...')` or `moteText('...')`
        // by requiring `UPDATE <table> SET` when the matched keyword is `UPDATE`.
        const matched = rm[0];
        if (/^UPDATE\b/i.test(matched)) {
          const after = sanitizedForGate3.slice(rm.index + matched.length, rm.index + matched.length + 12);
          if (!/^\s+SET\b/i.test(after)) continue;
        }
        // Guard against `DELETE FROM ...` already handled; also skip English prose `from settings` inside `throw new Error` / `moteText` unless preceded by SQL keyword.
        if (/^(?:FROM|INTO|JOIN)\b/i.test(matched)) {
          const before = sanitizedForGate3.slice(Math.max(0, rm.index - 80), rm.index);
          if (!/(?:SELECT|DELETE|INSERT|REPLACE|UPDATE|JOIN|FROM|WHERE|AS\s+\w+|\*|[\w)]+|`|\$|\})[\s,]*$/i.test(before)) continue;
          // Exclude obvious UI/error strings like `'... from settings'` when no SQL verb is on the line/clause.
          if (/['"`][^'"`\n]*\s$/.test(before) && !/\b(?:SELECT|DELETE|INSERT|REPLACE|UPDATE|WITH|UNION|FROM|JOIN|EXISTS)\b/i.test(before)) continue;
        }
        const table = rm[1];
        violations.push(`[gate-3:single-track-v2] ${rel}:${lineNumberAt(raw, rm.index)} references retired v1 table "${table}" via "${matched.trim()}"`);
      }
    }
  }

  // Gate 2: Read-time ambient isolation.
  const ambientRe = new RegExp(`(?<![A-Za-z0-9_])(${AMBIENT_FORBIDDEN_TOKENS.join('|')})(?![A-Za-z0-9_])`, 'g');
  const fullFilesToCheck = [
    join(repoRoot, 'apps', 'server', 'src', 'context-annotations.ts'),
    join(repoRoot, 'apps', 'server', 'src', 'unified-storage.ts'),
  ];
  for (const file of fullFilesToCheck) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, 'utf8');
    const code = stripComments(raw);
    const rel = relative(repoRoot, file).replaceAll('\\', '/');
    ambientRe.lastIndex = 0;
    let am;
    while ((am = ambientRe.exec(code)) !== null) {
      violations.push(`[gate-2:ambient-isolation] ${rel}:${lineNumberAt(raw, am.index)} references read-time ambient symbol "${am[1]}"`);
    }
  }

  const scopedBlocks = [
    { file: join(repoRoot, 'packages', 'shared', 'src', 'material-context.ts'), label: 'AttributionContext', anchor: /export\s+const\s+attributionContextSchema\s*=/, open: '(', close: ')' },
    { file: join(repoRoot, 'packages', 'shared', 'src', 'fingerprints.ts'), label: 'ContentHashInput', anchor: /export\s+interface\s+ContentHashInput\b/, open: '{', close: '}' },
    { file: join(repoRoot, 'packages', 'shared', 'src', 'fingerprints.ts'), label: 'computeContentHash', anchor: /export\s+function\s+computeContentHash\b/, open: '{', close: '}' },
    { file: join(repoRoot, 'packages', 'shared', 'src', 'fingerprints.ts'), label: 'InputStampInput', anchor: /export\s+interface\s+InputStampInput\b/, open: '{', close: '}' },
    { file: join(repoRoot, 'packages', 'shared', 'src', 'fingerprints.ts'), label: 'computeInputStamp', anchor: /export\s+function\s+computeInputStamp\b/, open: '{', close: '}' },
  ];
  for (const spec of scopedBlocks) {
    if (!existsSync(spec.file)) continue;
    const raw = readFileSync(spec.file, 'utf8');
    const code = stripComments(raw);
    const block = extractBlock(code, spec.anchor, spec.open, spec.close);
    if (!block) continue;
    const rel = relative(repoRoot, spec.file).replaceAll('\\', '/');
    ambientRe.lastIndex = 0;
    let am;
    while ((am = ambientRe.exec(block.text)) !== null) {
      violations.push(`[gate-2:ambient-isolation] ${rel}:${lineNumberAt(raw, block.start + am.index)} (${spec.label}) references read-time ambient symbol "${am[1]}"`);
    }
  }

  return violations;
}

if (process.argv.includes('--architecture')) {
  const rootArg = process.argv.find(arg => arg.startsWith('--root='));
  const repoRoot = resolve(rootArg ? rootArg.slice('--root='.length) : process.cwd());
  const violations = runArchitectureChecks(repoRoot);
  if (violations.length) {
    console.error(`Mote: Architecture gate failed with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  - ${v}`);
    process.exitCode = 1;
  } else {
    console.log('check:architecture ok (gates: zero-business-triggers, ambient-isolation, single-track-v2, no-raw-setImmediate, no-new-hot-json-scan)');
  }
} else {
  // Check manifests without importing packages: workspace builds have not run yet,
  // and types-only packages or packages with restricted exports have no entry point.
  const manifestPath = resolve(process.argv[2] ?? 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const require = createRequire(manifestPath);
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const missing = Object.keys(dependencies).filter(name =>
    !require.resolve.paths(name)?.some(directory => existsSync(join(directory, name, 'package.json'))),
  );

  if (missing.length) {
    console.error(`Mote: Missing dependencies for ${manifest.name}: ${missing.join(', ')}.`);
    console.error('Run npm ci from the repository root, then retry the dev command. Pulling code and building workspace libraries do not install new dependencies.');
    process.exitCode = 1;
  }
}
