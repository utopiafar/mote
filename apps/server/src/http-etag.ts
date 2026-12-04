import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { etagMatches } from './file-thumbnails.js';

/** Emit a no-store JSON response with a content-derived ETag so authenticated
 * clients can revalidate unchanged projections with bodyless 304 responses
 * without ever storing owner data in shared or browser HTTP caches. */
export function sendConditionalJson(request: FastifyRequest, reply: FastifyReply, value: unknown) {
  const body = JSON.stringify(value) ?? 'null';
  const etag = `"${createHash('sha256').update(body).digest('base64url')}"`;
  reply.header('Cache-Control', 'no-store').header('ETag', etag);
  if (etagMatches(request.headers['if-none-match'], etag)) return reply.code(304).send();
  return reply.type('application/json; charset=utf-8').send(body);
}
