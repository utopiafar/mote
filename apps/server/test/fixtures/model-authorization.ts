import assert from 'node:assert/strict';
import {TOPIC_CLASSIFICATION_INSTRUCTION} from '../../src/automatic-topics.js';
import {randomUUID} from 'node:crypto';
import type {buildApp} from '../../src/app.js';
import type {ModelConnection} from '../../src/background-model-authorization.js';

type Node=Pick<Awaited<ReturnType<typeof buildApp>>,'app'|'featureServices'|'configurationBootstrap'|'modelAuthorizationHost'>;
const ownerHeaders=(node:Node)=>({authorization:'Bearer '+node.configurationBootstrap.owner.token});
/** Set the generated owner's background-processing choice through the production route. */
export async function setFixtureModelProcessing(node:Node,action:'on'|'off'){
 const headers=ownerHeaders(node);
 const view=(await node.app.inject({url:'/api/model-authorization',headers})).json();
 const command=await node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers,payload:{revision:view.authorization.revision,operationId:randomUUID(),action}});
 assert.equal(command.statusCode,200,command.body);
 return command.json();
}
export async function authorizeFixtureModels(node:Node,options:{excludedSourceIds?:string[]}={}){
 const current=await setFixtureModelProcessing(node,'on');
 if(options.excludedSourceIds===undefined)return current;
 const headers=ownerHeaders(node);
 const exclude=await node.app.inject({method:'POST',url:'/api/model-authorization/commands',headers,payload:{revision:current.revision,operationId:randomUUID(),action:'exclude',excludedSourceIds:options.excludedSourceIds}});
 assert.equal(exclude.statusCode,200,exclude.body);return exclude.json();
}
/** For a fixture that deliberately calls an internal foreground operation
 * instead of its HTTP owner route. Wrap only that explicit operation, including
 * its enqueue when applicable. Never wrap background ticks or all fixture work. */
export function withFixtureOwnerModelWork<T>(node:Node,task:()=>Promise<T>,options:{connections?:ModelConnection[];identities?:readonly string[]}={}){
 return node.modelAuthorizationHost.manual('fixture-owner:'+randomUUID(),options.connections??node.featureServices.availableModelConnections(),task,undefined,'manual',options.identities??[]);
}

/** Opt-in generated response for suites testing extraction/review rather than
 * topic quality. Check this before business-phase counters; never suppress the
 * production classifier, its admission, transport fence or persisted outcome. */
export function fixtureTopicResult(input:import('@mote/agent').QueryInput):import('@mote/shared').QueryResult|undefined{
 if(!input.question.startsWith(TOPIC_CLASSIFICATION_INSTRUCTION+'\n'))return;
 return {answer:'{"trees":[]}',citations:[],trace:[],runId:randomUUID()};
}
