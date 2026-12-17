import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { codingConversationEvidence, codingEvidenceSchema } from '@mote/shared';
import {
  codingDriverRegistry,
  codingRoot,
  discoverCodingAgents,
  registerCodingDriver,
  scanCodingAgent,
  type CodingProviderDriver,
} from '../src/coding-agents';
import { DEFAULT_SOURCE_OPTIONS } from '../src/source-types';

const line = (v: unknown) => JSON.stringify(v) + '\n';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'mote-coding-drivers-')); });
afterEach(async () => {
  codingDriverRegistry.unregister('custom-eighth');
  await rm(root, { recursive: true, force: true });
});

describe('coding provider driver registry (7 built-ins + extensible 8th)', () => {
  it('registers all 7 built-in providers and discovers them in an isolated home', async () => {
    const initial = await discoverCodingAgents(root, {});
    expect(initial.map(d => d.provider)).toEqual([
      'claude', 'codex', 'kimi', 'opencode', 'antigravity', 'qoder', 'hermes',
    ]);
    expect(initial.every(d => d.available === false)).toBe(true);

    // Populate all 7 roots
    await mkdir(join(root, '.claude', 'projects'), { recursive: true });
    await mkdir(join(root, '.codex', 'sessions'), { recursive: true });
    await writeFile(join(root, '.codex', 'thread_history_1.sqlite'), '');
    await mkdir(join(root, '.kimi-code', 'sessions'), { recursive: true });
    await mkdir(join(root, '.local', 'share', 'opencode'), { recursive: true });
    await writeFile(join(root, '.local', 'share', 'opencode', 'opencode.db'), '');
    await mkdir(join(root, '.gemini', 'antigravity', 'brain'), { recursive: true });
    await mkdir(join(root, '.qoder', 'projects'), { recursive: true });
    await mkdir(join(root, '.hermes'), { recursive: true });
    await writeFile(join(root, '.hermes', 'state.db'), '');

    const found = await discoverCodingAgents(root, {});
    expect(found.every(d => d.available === true)).toBe(true);
    // Codex prefers .codex root when thread_history_*.sqlite is present
    expect(codingRoot('codex', root, {})).toBe(join(root, '.codex'));

    // Registering an 8th driver requires only a single driver registration (no shared or core changes)
    const customDriver: CodingProviderDriver = {
      id: 'custom-eighth',
      name: 'Custom Eighth',
      storage: 'directory',
      resolveRoot: (home) => join(home, '.custom-eighth'),
      decodeEvent(row, _ctx, add) {
        if (row.role === 'user' || row.role === 'assistant') {
          add(row.role, String(row.text ?? ''), undefined, row.role === 'assistant' ? 'final' : undefined);
        }
      },
    };
    registerCodingDriver(customDriver);
    const customDir = join(root, '.custom-eighth');
    await mkdir(customDir, { recursive: true });
    await writeFile(join(customDir, 'sess.jsonl'), line({ role: 'user', text: 'Hello eighth' }) + line({ role: 'assistant', text: 'Hi back' }));
    const discoveredWith8 = await discoverCodingAgents(root, {});
    expect(discoveredWith8.find(d => d.provider === 'custom-eighth')?.available).toBe(true);
    const scan = await scanCodingAgent(customDir, 'custom-eighth', DEFAULT_SOURCE_OPTIONS);
    expect(scan.items.map(i => i.text)).toEqual(['Hello eighth', 'Hi back']);
    for (const item of scan.items) {
      expect(codingEvidenceSchema.safeParse(item.document?.coding).success).toBe(true);
    }
  });

  it('scans modern Codex SQLite (thread_history_*.sqlite + state_*.sqlite) incrementally and isolates tools/host wrappers', async () => {
    const codexDir = join(root, '.codex');
    await mkdir(codexDir, { recursive: true });
    const historyPath = join(codexDir, 'thread_history_1.sqlite');
    const statePath = join(codexDir, 'state_5.sqlite');

    const sdb = new DatabaseSync(statePath);
    sdb.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, git_branch TEXT, git_origin_url TEXT, attached_thread_parent_id TEXT, thread_source TEXT);`);
    sdb.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run('thr-1', '/generated/repo', 'desktop', 'main', 'https://github.com/example/repo.git', null, null);
    sdb.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run('thr-sub', '/generated/repo', 'subagent', 'main', null, 'thr-1', 'agent_created_thread');
    sdb.close();

    const hdb = new DatabaseSync(historyPath);
    hdb.exec(`
      CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, final_agent_item_id TEXT, PRIMARY KEY (thread_id, turn_id));
      CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_type TEXT NOT NULL, item_json TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id, item_id));
    `);
    const ins = hdb.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)');
    const t0 = Date.parse('2026-10-01T08:00:00Z');
    ins.run('thr-1', 'turn-1', 'u1', 1, t0, 'userMessage', JSON.stringify({ id: 'u1', content: [{ type: 'input_text', text: '<environment_context>ctx</environment_context>\nFix the bug' }] }));
    ins.run('thr-1', 'turn-1', 'r1', 2, t0 + 100, 'reasoning', JSON.stringify({ id: 'r1', summary: ['secret thought'] }));
    ins.run('thr-1', 'turn-1', 'c1', 3, t0 + 200, 'commandExecution', JSON.stringify({ id: 'c1', command: 'npm test', aggregatedOutput: 'ok' }));
    ins.run('thr-1', 'turn-1', 'a1', 4, t0 + 300, 'agentMessage', JSON.stringify({ id: 'a1', text: 'Done fixing.', phase: 'final_answer' }));
    ins.run('thr-1', 'turn-1', 'u-host', 5, t0 + 400, 'userMessage', JSON.stringify({ id: 'u-host', content: [{ type: 'input_text', text: '<environment_context>only host</environment_context>' }] }));
    ins.run('thr-sub', 'turn-s', 'us1', 1, t0, 'userMessage', JSON.stringify({ id: 'us1', content: [{ type: 'input_text', text: 'Delegated' }] }));
    hdb.prepare('INSERT INTO thread_turns VALUES (?,?,?)').run('thr-1', 'turn-1', 'a1');
    hdb.close();

    const first = await scanCodingAgent(codexDir, 'codex', DEFAULT_SOURCE_OPTIONS);
    expect(first.complete).toBe(true);
    const dialogue = first.items.filter(i => codingConversationEvidence(i.document!.coding!)).map(i => i.text);
    expect(dialogue).toEqual(['Fix the bug', 'Done fixing.']);
    expect(first.items.some(i => i.text.includes('secret thought') || i.text.includes('Delegated'))).toBe(false);
    expect(first.items[0]!.document!.coding!.cwd).toBe('/generated/repo');
    expect(first.items[0]!.document!.coding!.branch).toBe('main');
    expect(first.items.some(i => i.document!.coding!.role === 'tool_call')).toBe(true);

    // Incremental append picks up only new ordinal
    const hdb2 = new DatabaseSync(historyPath);
    hdb2.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)').run('thr-1', 'turn-2', 'a2', 6, t0 + 1000, 'agentMessage', JSON.stringify({ id: 'a2', text: 'Follow-up answer', phase: null }));
    hdb2.prepare('INSERT INTO thread_turns VALUES (?,?,?)').run('thr-1', 'turn-2', 'a2');
    hdb2.close();
    const second = await scanCodingAgent(codexDir, 'codex', DEFAULT_SOURCE_OPTIONS, first.checkpoint as any);
    expect(second.items.map(i => [i.text, i.document!.coding!.channel])).toEqual([['Follow-up answer', 'final']]);
  });

  it('scans Antigravity transcripts (prefers transcript_full.jsonl, strips host wrappers, isolates thinking/tools, incremental)', async () => {
    const brain = join(root, 'brain');
    const logs = join(brain, 'conv-abc-123', '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    const at = '2026-10-02T09:00:00Z';
    await writeFile(join(logs, 'transcript.jsonl'), line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at, content: 'Truncated copy' }));
    const fullPath = join(logs, 'transcript_full.jsonl');
    await writeFile(
      fullPath,
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at, content: '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\n<USER_REQUEST>Build the driver</USER_REQUEST>' }) +
      line({ step_index: 1, source: 'SYSTEM', type: 'USER_INPUT', created_at: at, content: 'System wakeup' }) +
      line({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at, thinking: 'private chain', content: 'Running tool', tool_calls: [{ id: 'tc1', name: 'read_file', arguments: { path: 'a.ts' } }] }) +
      line({ step_index: 3, source: 'MODEL', type: 'GENERIC', created_at: at, tool_call_id: 'tc1', content: 'file body' }) +
      line({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at, content: 'All done' }) +
      line({ step_index: 5, source: 'SYSTEM', type: 'CHECKPOINT', created_at: at, content: 'ckpt' }),
    );

    const first = await scanCodingAgent(brain, 'antigravity', DEFAULT_SOURCE_OPTIONS);
    expect(first.complete).toBe(true);
    const dialogue = first.items.filter(i => codingConversationEvidence(i.document!.coding!)).map(i => [i.text, i.document!.coding!.role, i.document!.coding!.channel]);
    expect(dialogue).toEqual([
      ['Build the driver', 'user', undefined],
      ['Running tool', 'assistant', 'commentary'],
      ['All done', 'assistant', 'final'],
    ]);
    expect(first.items.every(i => i.document!.coding!.sessionId === 'conv-abc-123')).toBe(true);
    expect(first.items.some(i => i.text.includes('private chain') || i.text.includes('Truncated copy'))).toBe(false);

    // Incremental append
    await appendFile(fullPath, line({ step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at, content: 'Next step' }));
    const second = await scanCodingAgent(brain, 'antigravity', DEFAULT_SOURCE_OPTIONS, first.checkpoint as any);
    expect(second.items.map(i => i.text)).toEqual(['Next step']);
  });

  it('scans Qoder project JSONL transcripts, skips sidechains and system origins, isolates tools', async () => {
    const projects = join(root, '.qoder', 'projects', 'proj-1');
    await mkdir(join(projects, 'subagents'), { recursive: true });
    const file = join(projects, 'q-sess-1.jsonl');
    const at = '2026-10-03T10:00:00Z';
    await writeFile(join(projects, 'subagents', 'sub.jsonl'), line({ type: 'user', uuid: 's1', timestamp: at, message: { role: 'user', content: 'Subagent msg' } }));
    await writeFile(
      file,
      line({ type: 'workspace-directories', sessionId: 'q-sess-1', directories: ['/generated/qoder-ws'] }) +
      line({ type: 'user', uuid: 'u1', timestamp: at, gitBranch: 'dev', origin: { kind: 'user' }, message: { role: 'user', content: 'Refactor module' } }) +
      line({ type: 'user', uuid: 'u2', timestamp: at, origin: { kind: 'system' }, message: { role: 'user', content: 'Injected hook' } }) +
      line({ type: 'user', uuid: 'u3', timestamp: at, isSidechain: true, message: { role: 'user', content: 'Sidechain copy' } }) +
      line({ type: 'assistant', uuid: 'a1', timestamp: at, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Refactored.' }, { type: 'tool_use', id: 'tu1', name: 'edit', input: {} }] } }),
    );
    const first = await scanCodingAgent(join(root, '.qoder', 'projects'), 'qoder', DEFAULT_SOURCE_OPTIONS);
    const dialogue = first.items.filter(i => codingConversationEvidence(i.document!.coding!)).map(i => i.text);
    expect(dialogue).toEqual(['Refactor module', 'Refactored.']);
    expect(first.items[0]!.document!.coding!.cwd).toBe('/generated/qoder-ws');
    expect(first.items.some(i => i.text.includes('Subagent msg') || i.text.includes('Sidechain copy'))).toBe(false);
    expect(first.items.some(i => i.document!.coding!.role === 'tool_call')).toBe(true);
  });

  it('scans Hermes SQLite state.db incrementally, skips child/hidden sessions and compressed summaries', async () => {
    const dbPath = join(root, 'state.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, source TEXT NOT NULL, cwd TEXT, git_branch TEXT, git_repo_root TEXT, started_at REAL NOT NULL, last_activity_at REAL, hidden INTEGER DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, timestamp REAL NOT NULL, finish_reason TEXT, reasoning TEXT, _compressed_summary INTEGER DEFAULT 0, active INTEGER DEFAULT 1, message_uid TEXT);
    `);
    const ts = 1791000000;
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)').run('h1', null, 'cli', '/generated/hermes', 'main', '/generated/hermes', ts, ts + 10, 0);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)').run('h-child', 'h1', 'subagent', '/generated/hermes', 'main', null, ts, ts + 5, 0);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)').run('h-hidden', null, 'cli', '/generated/hermes', 'main', null, ts, ts + 5, 1);
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, timestamp, finish_reason, reasoning, _compressed_summary, active, message_uid) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    ins.run('h1', 'user', 'Check metrics', null, null, ts, null, null, 0, 1, 'm1');
    ins.run('h1', 'user', 'Compressed summary', null, null, ts + 1, null, null, 1, 1, 'm2');
    ins.run('h1', 'assistant', 'Querying now', null, JSON.stringify([{ id: 'c1', function: { name: 'sql', arguments: '{}' } }]), ts + 2, 'tool_calls', 'internal reasoning', 0, 1, 'm3');
    ins.run('h1', 'tool', '42 rows', 'c1', null, ts + 3, null, null, 0, 1, 'm4');
    ins.run('h1', 'assistant', 'Found 42 rows.', null, null, ts + 4, 'stop', null, 0, 1, 'm5');
    ins.run('h1', 'assistant', 'Inactive deleted', null, null, ts + 5, 'stop', null, 0, 0, 'm6');
    ins.run('h-child', 'user', 'Child prompt', null, null, ts, null, null, 0, 1, 'mc1');
    ins.run('h-hidden', 'user', 'Hidden prompt', null, null, ts, null, null, 0, 1, 'mh1');
    db.close();

    const first = await scanCodingAgent(dbPath, 'hermes', DEFAULT_SOURCE_OPTIONS);
    expect(first.complete).toBe(true);
    const dialogue = first.items.filter(i => codingConversationEvidence(i.document!.coding!)).map(i => [i.text, i.document!.coding!.channel]);
    expect(dialogue).toEqual([
      ['Check metrics', undefined],
      ['Querying now', 'commentary'],
      ['Found 42 rows.', 'final'],
    ]);
    expect(first.items.some(i => /internal reasoning|Inactive deleted|Child prompt|Hidden prompt/.test(i.text))).toBe(false);

    // Rejects symlinked DB
    const link = join(root, 'link.db');
    await symlink(dbPath, link);
    await expect(scanCodingAgent(link, 'hermes', DEFAULT_SOURCE_OPTIONS)).rejects.toThrow(/symbolic link/);

    // Incremental append
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO messages (session_id, role, content, timestamp, finish_reason, message_uid) VALUES (?,?,?,?,?,?)').run('h1', 'user', 'Thanks!', ts + 20, null, 'm7');
    db2.close();
    const second = await scanCodingAgent(dbPath, 'hermes', DEFAULT_SOURCE_OPTIONS, first.checkpoint as any);
    expect(second.items.map(i => i.text)).toEqual(['Thanks!']);
  });

  it('skips Mote transient qodercli run workspaces and subagents in qoder driver', () => {
    const qoder = codingDriverRegistry.get('qoder');
    expect(qoder?.shouldSkipRelativePath?.('proj/subagents/s1.jsonl')).toBe(true);
    expect(qoder?.shouldSkipRelativePath?.('-Users-demo-Library-Application-Support-MoteCentral-profiles-local-tmp-mote-cli-run-abc123-workspace/sess.jsonl')).toBe(true);
    expect(qoder?.shouldSkipRelativePath?.('-Users-demo-Documents-Projects-mote/sess.jsonl')).toBe(false);
  });
});
