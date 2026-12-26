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

// Domain consumers never receive a driver or the storage-specific host root.
// Check package JavaScript too. TypeScript alone cannot see unhandled calls
// made after a dynamically loaded connector crosses the Cordis boundary.
function checkDomainConsumers(root,violations){
  const ts=createRequire(import.meta.url)('typescript');
  const consumers=['action-input-scope','actions','assistant-actions','managed-calendar','owner-calendar-instructions','external-calendar-actions','batch-processing','assistant-followup','usage','plugins/observability-platform','assistant-workbench','source-pipelines','configuration','connection-services','features/connections','library-source-view',
    'owner-library-browse','plugin-center','plugins/archive-export','plugins/vault-storage-routes','model-evidence-authority',
    'plugins/insight-auto-analyzer','plugins/auxiliary-asr','plugins/action-capabilities','plugins/outbound-export-host','plugins/import-services','features/memory/runtime','plugins/query-preparation','plugins/query-runs','plugins/query-runtime',
    'conversation-queue','conversation-steering','connectors/google','connectors/gmail','connectors/lark','connectors/lark-documents','connectors/recordings',
    'plugins/plugin-context-service','plugins/plugin-card-context','plugins/climate-map/index','plugins/climate-map/store','plugins/spending-ledger/index',
    'plugins/browsing-footprint/index','plugins/time-allocation/index','connectors/registry','plugins/connector-host-adapter','plugins/service-plugin-loader','plugins/agent-view-routes']
      .map(file=>join(root,'apps/server/src',file+'.ts'));
  const journeys=['feishu-session-connector','feishu-sync','notion-connector','slack-connector','slack-sync']
    .map(name=>join(root,'apps/server/test','plugin-official-'+name+'.test.ts'));
  for(const name of ['import-backup','plugin-memory-backup','usage-scope','local-image-materials','conversation-queue','foreground-capacity-wait','agent-run-accounting','lark-documents','recording-binding-lifecycle'])journeys.push(join(root,'apps/server/test',name+'.test.ts'));
  for(const name of ['official-connector-flow','connections-page','source-catalog-production','vault-roundtrip','experience-journeys',
    'activity-memory-results','assistant-matters-contract','assistant-task-contract','chat-light-entry','discovery-history',
    'local-image-settings','material-processing-settings','operation-feed-contract','recording-export-view','work-progress-host'])
    journeys.push(join(root,'apps/web/test/'+name+'.test.ts'));
  journeys.push(join(root,'apps/web/test/experience-fixtures.tsx'));
  consumers.push(...journeys);
  // The small synthetic gate fixtures need no manifest. A repository check
  // must still reject missing consumers even if their typecheck was removed.
  if(existsSync(join(root,'package.json'))) {
    if(!existsSync(join(root,'tsconfig.central-fixtures.json')))violations.push('[gate-4:domain-boundary] missing tsconfig.central-fixtures.json');
    consumers.push(...['apps/ios/test-fixtures/central-swift-contract.ts','apps/android/test-fixtures/central-kotlin-contract.ts',
      'apps/desktop/test/plugin-work-history-workspace.test.ts','apps/desktop/test/source-file-identity.test.ts','apps/desktop/test/content-search-contract.mts',
      'apps/desktop/test/source-context-contract.mts'].map(file=>join(root,file)));
    for(const file of consumers)if(!existsSync(file))violations.push('[gate-4:domain-boundary] missing '+relative(root,file));
  }
  const official=walkSourceFiles(join(root,'official-plugins'));
  for(const file of [...consumers.filter(file=>existsSync(file)),...official]){
    const rel=relative(root,file),raw=readFileSync(file,'utf8');
    const tree=ts.createSourceFile(file,raw,ts.ScriptTarget.Latest,true);
    const reject=(node,reason)=>violations.push('[gate-4:domain-boundary] '+rel+':'+(tree.getLineAndCharacterOfPosition(node.getStart()).line+1)+' '+reason);
    const rawAccess=new Set(['db','sqlitePath','pgdata','poolConfig']);
    const asyncPorts=new Set(['sources','state']);
    const asyncMethods=new Set();
    const memberName=node=>ts.isPropertyAccessExpression(node)?node.name.text:
      ts.isElementAccessExpression(node)&&ts.isStringLiteral(node.argumentExpression)?node.argumentExpression.text:undefined;
    const isPort=node=>ts.isIdentifier(node)?asyncPorts.has(node.text):
      node.expression?.getText(tree)==='ctx'&&['sources','state'].includes(memberName(node));
    function visit(node){
      if(ts.isVariableDeclaration(node)&&node.initializer){
        const value=node.initializer;
        if(ts.isIdentifier(node.name)){
          if(isPort(value))asyncPorts.add(node.name.text);
          if(memberName(value)&&isPort(value.expression))asyncMethods.add(node.name.text);
        }
        if(ts.isObjectBindingPattern(node.name))for(const part of node.name.elements){
          if(isPort(value))asyncMethods.add(part.name.getText(tree));
          if(value.getText(tree)==='ctx'&&['sources','state'].includes((part.propertyName??part.name).text))
            asyncPorts.add(part.name.getText(tree));
        }
      }
      if(ts.isPropertyAccessExpression(node)&&rawAccess.has(node.name.text)||
         ts.isElementAccessExpression(node)&&ts.isStringLiteral(node.argumentExpression)&&rawAccess.has(node.argumentExpression.text)||
         ts.isBindingElement(node)&&rawAccess.has((node.propertyName??node.name).getText(tree)))
        reject(node,'raw storage access');
      if(ts.isStringLiteralLike(node)||ts.isTemplateHead(node)||ts.isTemplateMiddle(node)||ts.isTemplateTail(node)){
        if(/^(?:pg|pg-native|node:sqlite|better-sqlite3)$|(?:^|\/)pg-(?:database|runtime|schema|evidence)\b|\b(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+\w+\s+SET)\b/is.test(node.text))
          reject(node,'storage import or SQL');
      }
      if(official.includes(file)&&ts.isCallExpression(node)){
        const call=node.expression;
        const member=ts.isPropertyAccessExpression(call)||ts.isElementAccessExpression(call);
        const receiver=member?call.expression.getText(tree):'',method=ts.isPropertyAccessExpression(call)?call.name.text:call.argumentExpression?.text;
        if((member&&isPort(call.expression))||asyncMethods.has(call.getText(tree))||
          (receiver==='binding'&&!['captureRead','onReadInvalidated'].includes(method))||
          (/(?:^|\.)pin$/.test(receiver)&&method==='current')){
          const parent=node.parent;
          if(!ts.isAwaitExpression(parent)&&!ts.isReturnStatement(parent)&&!(ts.isArrowFunction(parent)&&parent.body===node))
            reject(node,'await or return '+call.getText(tree));
        }
      }
      ts.forEachChild(node,visit);
    }
    visit(tree);
  }
}

function runArchitectureChecks(repoRoot) {
  const violations = [];
  const serverSrc = join(repoRoot, 'apps', 'server', 'src');
  if (!existsSync(serverSrc)) {
    violations.push(`[setup] Missing server source directory: ${serverSrc}`);
    return violations;
  }
  const files = walkSourceFiles(serverSrc);
  checkDomainConsumers(repoRoot,violations);

  // Portable business recovery has one owner. Only the runtime contract
  // test can exercise native database replacement directly.
  for(const file of [...files,...walkSourceFiles(join(repoRoot,'apps/server/test'))]){
    const rel=relative(repoRoot,file).replaceAll('\\','/');
    if(rel==='apps/server/src/pg-backup.ts'||rel==='apps/server/test/pg-foundation.test.ts')continue;
    const code=stripComments(readFileSync(file,'utf8'));
    if(file.startsWith(serverSrc)&&rel!=='apps/server/src/job-queue.ts'&&/\bSELECT\s+fence\s+FROM\s+jobs\b/i.test(code))
      violations.push(`[gate-6:authority] ${rel} use the worker's executionFence instead of reading a replacement lease`);
    if(/\.\s*restoreDatabase\s*\(/.test(code))
      violations.push(`[gate-5:vault] ${rel} use portable recovery instead of restoreDatabase`);
    if(file.startsWith(serverSrc)&&rel!=='apps/server/src/assets.ts'&&/\bDELETE\s+FROM\s+assets\b/i.test(code))
      violations.push(`[gate-5:vault] ${rel} DELETE FROM assets bypasses shared GC`);
  }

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

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const code = stripComments(raw);
    const rel = relative(repoRoot, file).replaceAll('\\', '/');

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
    console.log('check:architecture ok (gates: zero-business-triggers, ambient-isolation, single-track-v2, domain-boundary, vault, authority)');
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
