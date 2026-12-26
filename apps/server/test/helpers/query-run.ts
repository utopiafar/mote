import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pollDelay } from 'node:timers/promises';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import type { QueryResult } from '@mote/shared';
import type { QueryRun } from '../../src/query-run-types.js';

type AppLike = Pick<FastifyInstance, 'inject'>;
type Headers = InjectOptions['headers'];

export interface QueryRunAnswer extends QueryResult {
  conversationId: string;
  turnId: string;
  operationUsage?: QueryRun['operationUsage'];
}

export interface SettledQueryRun {
  readonly id: string;
  readonly admitted: LightMyRequestResponse;
  readonly run?: QueryRun;
  readonly result?: QueryRunAnswer;
  readonly headers: LightMyRequestResponse['headers'];
  readonly statusCode: number;
}

/** Admit a standalone query run via the official POST /api/query-runs contract. */
export async function admitQueryRun(
  app: AppLike,
  headers: Headers,
  input: Record<string, unknown>,
  id: string = randomUUID(),
): Promise<{ id: string; response: LightMyRequestResponse }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/query-runs',
    headers,
    payload: { id, input },
  });
  return { id, response };
}

/** Poll GET /api/query-runs/:id until the run settles. Uses timers/promises + performance.now so mocked setTimeout/Date cannot stall it. */
export async function waitQueryRun(
  app: AppLike,
  headers: Headers,
  id: string,
  timeoutMs = 30_000,
): Promise<QueryRun> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const response = await app.inject({ url: `/api/query-runs/${id}`, headers });
    assert.equal(response.statusCode, 200, response.body);
    const run = response.json() as QueryRun;
    if (run.status !== 'running') return run;
    if (performance.now() >= deadline) throw Error(`Query run ${id} did not settle within ${timeoutMs}ms`);
    await pollDelay(10);
  }
}

/** Read the exact committed turn result written by a completed QueryRun. */
export async function readQueryTurn(
  app: AppLike,
  headers: Headers,
  run: QueryRun,
): Promise<QueryRunAnswer> {
  assert.equal(run.status, 'completed', JSON.stringify(run));
  assert.ok(run.conversationId && run.turnId, JSON.stringify(run));
  const page = await app.inject({
    url: `/api/conversations/${run.conversationId}?anchor=${run.turnId}`,
    headers,
  });
  assert.equal(page.statusCode, 200, page.body);
  const conversation = page.json() as { turns: Array<{ id: string; result?: QueryResult }> };
  const turn = conversation.turns.find(item => item.id === run.turnId);
  assert.ok(turn?.result, `Missing committed turn ${run.turnId} in conversation ${run.conversationId}`);
  return {
    ...turn.result,
    conversationId: run.conversationId,
    turnId: run.turnId,
    ...(run.operationUsage ? { operationUsage: run.operationUsage } : {}),
  };
}

/** Run a standalone Ask through POST /api/query-runs -> GET /api/query-runs/:id -> GET /api/conversations/:id. */
export async function runQuery(
  app: AppLike,
  headers: Headers,
  input: Record<string, unknown>,
  options: { id?: string; timeoutMs?: number } = {},
): Promise<SettledQueryRun> {
  const { id, response: admitted } = await admitQueryRun(app, headers, input, options.id);
  if (admitted.statusCode !== 202) {
    return { id, admitted, headers: admitted.headers, statusCode: admitted.statusCode };
  }
  const run = await waitQueryRun(app, headers, id, options.timeoutMs);
  if (run.status !== 'completed') {
    return { id, admitted, run, headers: admitted.headers, statusCode: admitted.statusCode };
  }
  const result = await readQueryTurn(app, headers, run);
  return { id, admitted, run, result, headers: admitted.headers, statusCode: admitted.statusCode };
}

/** Run a standalone Ask and assert completion, returning the committed turn result. */
export async function askQuery(
  app: AppLike,
  headers: Headers,
  input: Record<string, unknown>,
  options: { id?: string; timeoutMs?: number } = {},
): Promise<QueryRunAnswer & { run: QueryRun; admitted: LightMyRequestResponse }> {
  const settled = await runQuery(app, headers, input, options);
  assert.equal(settled.admitted.statusCode, 202, settled.admitted.body);
  assert.equal(settled.run?.status, 'completed', JSON.stringify(settled.run));
  return { ...settled.result!, run: settled.run!, admitted: settled.admitted };
}

/** Admit an interactive conversation message via POST /api/conversations/messages and wait for settlement. */
export async function runConversationMessage(
  app: AppLike,
  headers: Headers,
  payload: Record<string, unknown>,
  timeoutMs = 30_000,
) {
  const admitted = await app.inject({
    method: 'POST',
    url: '/api/conversations/messages',
    headers,
    payload: { clientRequestId: randomUUID(), scope: { kind: 'all' }, ...payload },
  });
  if (admitted.statusCode !== 202) return { admitted, message: undefined as any, turn: undefined as any };
  const created = admitted.json() as { id: string; conversationId: string };
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const read = await app.inject({
      url: `/api/conversations/${created.conversationId}/messages/${created.id}`,
      headers,
    });
    assert.equal(read.statusCode, 200, read.body);
    const message = read.json() as { id: string; conversationId: string; status: string; runId?: string };
    if (!['accepted', 'queued', 'running'].includes(message.status)) {
      let turn: any;
      const page = await app.inject({
        url: `/api/conversations/${created.conversationId}?anchor=${created.id}`,
        headers,
      });
      if (page.statusCode === 200) {
        turn = (page.json() as { turns: Array<{ id: string }> }).turns.find(t => t.id === created.id);
      }
      return { admitted, message, turn };
    }
    if (performance.now() >= deadline) throw Error(`Conversation message ${created.id} did not settle within ${timeoutMs}ms`);
    await pollDelay(10);
  }
}
