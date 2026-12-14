import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {RuntimeToolDefinition, RuntimeToolPayload} from '../contracts.js';
import type {CliMcpTransport} from './contracts.js';
import {ContextToolError} from '../../tool-errors.js';

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export type EphemeralMcpToolDelivery = (payload: RuntimeToolPayload) => Promise<void>;

export type EphemeralMcpToolInvoker = (
  name: string,
  args: unknown,
  callId: string,
  send: EphemeralMcpToolDelivery,
) => Promise<void>;

export interface EphemeralMcpToolBridge {
  readonly serverName: string;
  readonly url: string;
  readonly token: string;
  readonly toolNames: readonly string[];
  writeMcpConfig(directory: string, filename?: string, transport?: CliMcpTransport): Promise<string>;
  close(): Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function authorized(header: string | undefined, expected: Buffer): boolean {
  if (typeof header !== 'string') return false;
  const supplied = Buffer.from(header);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(raw)});
  res.end(raw);
}

function sendJsonConfirmed(res: ServerResponse, status: number, body: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (res.destroyed || res.writableEnded) {
      reject(new Error('mcp_response_closed'));
      return;
    }
    const raw = JSON.stringify(body);
    let settled = false;
    const cleanup = () => {
      res.removeListener('finish', onFinish);
      res.removeListener('error', onError);
      res.removeListener('close', onClose);
    };
    const onFinish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (res.writableFinished) resolve();
      else reject(new Error('mcp_response_aborted'));
    };
    res.once('finish', onFinish);
    res.once('error', onError);
    res.once('close', onClose);
    try {
      res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(raw)});
      res.end(raw);
    } catch (error) {
      onError(error instanceof Error ? error : new Error('mcp_response_failed'));
    }
  });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_REQUEST_BYTES) throw new Error('payload_too_large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function mcpToolResult(payload: RuntimeToolPayload) {
  const content: Array<{type: 'text'; text: string} | {type: 'image'; data: string; mimeType: string}> = [
    {type: 'text', text: payload.text},
  ];
  for (const image of payload.images ?? []) {
    content.push({type: 'image', data: image.data, mimeType: image.mimeType});
  }
  return {content};
}

/** Per-run loopback MCP bridge bound strictly to one HostToolPort session.
 * Every tools/call flows through the caller's deliver callback (HostToolPort.deliver),
 * preserving evidence receipts, scope checks and instant teardown on close. */
export async function startEphemeralMcpToolBridge(options: {
  readonly serverName?: string;
  readonly definitions: readonly RuntimeToolDefinition[];
  readonly invoke: EphemeralMcpToolInvoker;
  readonly allowImages?: boolean;
}): Promise<EphemeralMcpToolBridge> {
  const serverName = options.serverName ?? 'mote';
  const token = randomBytes(32).toString('hex');
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  const allowedTools = new Map(options.definitions.map(tool => [tool.name, tool]));
  let closed = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closed) {
      res.writeHead(503);
      res.end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (!authorized(req.headers.authorization, expectedAuth)) {
      res.writeHead(401);
      res.end();
      return;
    }
    let bodyText: string;
    try {
      bodyText = await readBody(req);
    } catch {
      res.writeHead(413);
      res.end();
      return;
    }
    let rpc: JsonRpcRequest;
    try {
      rpc = JSON.parse(bodyText) as JsonRpcRequest;
    } catch {
      sendJson(res, 200, {jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Parse error'}});
      return;
    }
    const hasId = rpc && typeof rpc === 'object' && Object.hasOwn(rpc, 'id') && rpc.id !== undefined;
    const id = hasId ? rpc.id : null;
    const method = typeof rpc?.method === 'string' ? rpc.method : '';

    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || (!hasId && method.startsWith('notifications/'))) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === 'ping') {
      sendJson(res, 200, {jsonrpc: '2.0', id, result: {}});
      return;
    }
    if (method === 'initialize') {
      const requested = rpc.params && typeof rpc.params === 'object' && typeof (rpc.params as {protocolVersion?: unknown}).protocolVersion === 'string'
        ? (rpc.params as {protocolVersion: string}).protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested,
          capabilities: {tools: {listChanged: false}},
          serverInfo: {name: `mote-host-${serverName}`, version: '1.0.0'},
        },
      });
      return;
    }
    if (method === 'tools/list') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          tools: options.definitions.map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
          })),
        },
      });
      return;
    }
    if (method === 'tools/call') {
      const params = rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
        ? rpc.params as {name?: unknown; arguments?: unknown}
        : undefined;
      const toolName = typeof params?.name === 'string' ? params.name : '';
      if (!allowedTools.has(toolName)) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {isError: true, content: [{type: 'text', text: JSON.stringify({error: 'unknown_tool', message: `Tool is not available: ${toolName}`})}]},
        });
        return;
      }
      const args = params?.arguments === undefined ? {} : params.arguments;
      let responseSent = false;
      try {
        await options.invoke(toolName, args, `mcp_${randomUUID()}`, async payload => {
          if (closed) throw new Error('mcp_bridge_closed');
          if (options.allowImages === false && payload.images?.length) {
            throw new ContextToolError('images_unsupported', 'This CLI runtime does not support image delivery.', 'use_existing_evidence');
          }
          responseSent = true;
          await sendJsonConfirmed(res, 200, {jsonrpc: '2.0', id, result: mcpToolResult(payload)});
        });
        if (!responseSent && !res.headersSent && !res.destroyed) {
          sendJson(res, 200, {jsonrpc: '2.0', id, result: {content: [{type: 'text', text: ''}]}});
        }
      } catch (error) {
        if (responseSent || res.headersSent || res.destroyed) return;
        if (error instanceof ContextToolError && error.recovery !== 'stop') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {isError: true, content: [{type: 'text', text: JSON.stringify({error: error.code, message: error.message})}]},
          });
          return;
        }
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {isError: true, content: [{type: 'text', text: JSON.stringify({error: 'tool_execution_stopped', message: 'The host stopped this tool call.'})}]},
        });
      }
      return;
    }
    sendJson(res, 200, {jsonrpc: '2.0', id, error: {code: -32601, message: `Method not found: ${method}`}});
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral MCP tool bridge');
  }
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const relayPath = fileURLToPath(new URL('./mcp-stdio-relay.mjs', import.meta.url));
  let closing: Promise<void> | undefined;

  return Object.freeze({
    serverName,
    url,
    token,
    toolNames: Object.freeze(options.definitions.map(tool => tool.name)),
    async writeMcpConfig(directory: string, filename = 'mcp-config.json', transport: CliMcpTransport = 'stdio'): Promise<string> {
      const configPath = join(directory, filename);
      const serverEntry = transport === 'http'
        ? {
          type: 'http',
          url,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        }
        : {
          command: process.execPath,
          args: [relayPath],
          env: {
            MOTE_MCP_BRIDGE_URL: url,
            MOTE_MCP_BRIDGE_TOKEN: token,
          },
        };
      const document = {
        mcpServers: {
          [serverName]: serverEntry,
        },
      };
      await writeFile(configPath, JSON.stringify(document, null, 2), {mode: 0o600});
      return configPath;
    },
    close(): Promise<void> {
      return closing ??= new Promise<void>(resolve => {
        closed = true;
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  });
}
