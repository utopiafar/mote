import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {Context} from '@deepseek-ai/cordis';
import {AGENT_VIEW_BUILD_ID} from '@mote/shared/agent-view';
import type {PluginBuildView} from '@mote/shared';
import {FeatureScope} from '../../src/features/index.js';
import {MotePluginPagesService,MotePluginRoutesService} from '../../src/plugins/cordis-services.js';
import {createAgentViewHostPlugin,type AgentViewRouteDependencies} from '../../src/plugins/agent-view-routes.js';

export async function setAgentView(app:FastifyInstance,headers:{authorization:string},enabled=true){
  const url='/api/plugin-builds/'+encodeURIComponent(AGENT_VIEW_BUILD_ID);
  const current=await app.inject({url,headers});
  assert.equal(current.statusCode,200,current.body);
  const build=current.json<PluginBuildView>();
  const selection=enabled?{packageId:build.packageId,version:build.version,configurationRevision:0}:null;
  const response=await app.inject({url,headers,method:'PATCH',payload:{selection,operationId:randomUUID(),expectedRevision:build.revision}});
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().observed,enabled?'active':'stopped');
}

/** Standalone reader fixtures use the same Cordis activation and disposal as the host. */
export async function mountAgentView(app:FastifyInstance,dependencies:AgentViewRouteDependencies){
  const root=new Context(),scope=new FeatureScope();
  new MotePluginPagesService(root);
  const routes=new MotePluginRoutesService(root,{ownerGuard(){}});
  const plugin=createAgentViewHostPlugin(dependencies);
  plugin.routeFor(routes).mount(app,scope);
  let fiber: {dispose():Promise<void>};
  async function start(){
    const active=root.plugin(plugin.build.cordisPlugin!,{configuration:{},onReconfigure(){}});
    await active;
    fiber=active;
  }
  await start();
  const stop=()=>fiber.dispose();
  app.addHook('onClose',async()=>{await stop();await scope.close();});
  return {start,stop};
}
