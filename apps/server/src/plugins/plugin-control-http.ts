import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {PluginCenter} from '../plugin-center.js';
import type {MemoryBindings} from '../memory-bindings.js';
import type {MemoryAutomation} from '../memory-automation.js';
import {PluginHostError} from '@mote/plugin-host';
import {StoreError} from '../evidence-store.js';
import {PLUGIN_PAGE_CSP} from './presentation-plugin-loader.js';
import {sendConditionalJson} from '../http-etag.js';

export interface PluginControlHttpDeps {
  plugins: PluginCenter;
  bindings: Pick<MemoryBindings,'view'|'prepare'|'action'>;
  automation: Pick<MemoryAutomation,'command'>;
  owner: (request: FastifyRequest) => void;
}

/** Owner-only control plane. Query-agent tools never register these methods.
 * Routes keep their existing paths, while package and trusted build responses
 * project the same durable build/instance records; installation is never
 * treated as enabled. */
export function registerPluginControlHttp(app: FastifyInstance, {plugins, bindings, automation, owner}: PluginControlHttpDeps) {
  const id = (request: FastifyRequest) => z.object({id: z.string().min(1)}).parse(request.params).id;
  app.get('/api/plugins', async (request, reply) => { owner(request); return sendConditionalJson(request, reply, plugins.view()); });
  app.get('/api/plugins/host-capabilities', async request => { owner(request); return plugins.hostCapabilities(); });
  app.get('/api/plugins/presentation', async (request, reply) => { owner(request); return sendConditionalJson(request, reply, plugins.presentationInventory()); });
  app.post('/api/plugin-instances/:id/pages/:pageId/invoke',async request=>{
    owner(request);const {pageId}=z.object({pageId:z.string().min(1)}).passthrough().parse(request.params);
    return plugins.invokePresentation(id(request),pageId,request.body);
  });
  app.get('/plugin-pages/:id/:activationId/:pageId',async(request,reply)=>{
    const {id,activationId,pageId}=z.object({id:z.string().min(1),activationId:z.string().uuid(),pageId:z.string().min(1)}).parse(request.params);
    return reply.header('Content-Security-Policy',PLUGIN_PAGE_CSP).header('Cache-Control','no-store').header('Referrer-Policy','no-referrer').type('text/html; charset=utf-8').send(plugins.presentationDocument(id,activationId,pageId));
  });
  app.post('/api/plugins/resolve', async request => { owner(request); return plugins.resolve(request.body); });
  app.post('/api/plugins/install', async request => { owner(request); return plugins.install(request.body); });
  app.post('/api/plugins/:id/uninstall', async request => { owner(request); return plugins.uninstall(id(request), request.body); });
  app.post('/api/plugin-instances', async request => { owner(request); return plugins.configure(undefined, request.body); });
  app.patch('/api/plugin-instances/:id', async request => { owner(request); return plugins.configure(id(request), request.body); });
  for (const action of ['check', 'enable', 'disable'] as const)
    app.post('/api/plugin-instances/:id/' + action, async request => { owner(request); return plugins.action(id(request), action, request.body); });
  // Owner-only outbound export status and explicit retry. Query agents, MCP
  // tokens and collector credentials never register or reach these routes.
  app.get('/api/plugin-instances/:id/outbound-export', async request => { owner(request); return plugins.outboundStatus(id(request)); });
  app.post('/api/plugin-instances/:id/outbound-export/sync', async request => { owner(request); return plugins.outboundSync(id(request), request.body); });

  // Trusted build views are separate from package/instance views: no
  // restartPlan/blockedActions fields are invented here.
  app.get('/api/plugin-builds', async (request, reply) => { owner(request); return sendConditionalJson(request, reply, plugins.buildViews()); });
  app.get('/api/plugin-builds/:id', async request => { owner(request); return plugins.buildView(id(request)); });
  app.patch('/api/plugin-builds/:id', async request => {
    owner(request);
    try{return await plugins.selectBuild(id(request),request.body);}
    catch(error){
      if(error instanceof PluginHostError&&['stale_scope','revoked','cancelled'].includes(error.code))throw new StoreError('Plugin host operation is unavailable',503);
      throw error;
    }
  });
  app.post('/api/plugin-builds/:id/retire', async request => { owner(request); return plugins.retireBuild(id(request), request.body); });

  app.get('/api/memory-spaces/default/binding', async (request, reply) => { owner(request); return sendConditionalJson(request, reply, bindings.view()); });
  for (const action of ['pause', 'resume', 'stop'] as const)
    app.post('/api/memory-spaces/default/binding/' + action, async request => { owner(request); automation.command(action, request.body); return bindings.view(); });
  app.post('/api/memory-spaces/default/binding/prepare', async request => { owner(request); return bindings.prepare(request.body); });
  for (const action of ['activate', 'retry', 'cancel'] as const)
    app.post('/api/memory-spaces/default/binding/' + action, async request => { owner(request); return bindings.action(action, request.body); });
}
