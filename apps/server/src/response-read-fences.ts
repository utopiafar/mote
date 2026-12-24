import type {FastifyRequest} from 'fastify';

/** Compression yields to the event loop after route authorization. Check
 * the revision again before sending compressed owner content. */
export const responseReadFences=new WeakMap<FastifyRequest,()=>Promise<boolean>>();
