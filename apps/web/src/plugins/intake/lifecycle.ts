import type {Api} from '../../api';
import {ImportQueue,importQueue} from './import-queue';

/** Plugin-owned lifecycle: activation creates (or resumes) the upload queue,
 * deactivation pauses every in-flight upload while retaining the selected
 * files and their operation identities, and disposal ends the owner session. */
export function createIntakePlugin(options:{api:Api}){
 let queue:ImportQueue|undefined,active=false;
 return {
  id:'mote.imports' as const,
  get queue():ImportQueue|undefined{return queue;},
  activate():ImportQueue{queue??=importQueue(options.api);if(!active){active=true;queue.start();}return queue;},
  deactivate():void{if(!active)return;active=false;queue?.suspend();},
  dispose():void{active=false;queue?.close();queue=undefined;},
 };
}

export type IntakePlugin=ReturnType<typeof createIntakePlugin>;

const plugins=new WeakMap<Api,IntakePlugin>();
/** One plugin instance per owner connection; the page and the application
 * lifecycle share its queue, so page unmount cannot interrupt an upload. */
export function intakePlugin(api:Api){let plugin=plugins.get(api);if(!plugin){plugin=createIntakePlugin({api});plugins.set(api,plugin);}return plugin;}
