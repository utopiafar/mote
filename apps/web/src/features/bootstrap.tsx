import { loadDefaultWebPlugins, pluginContributions } from '../plugins/default-inventory';
import { webFeatures } from './registry';

// Only the application entrypoint installs builtins. View and registry consumers
// can be imported without starting feature installation.
export const featuresReady=(async()=>{
  const builtinPlugins=await loadDefaultWebPlugins();
  for(const plugin of builtinPlugins){
    try{
      await webFeatures.install({id:plugin.id,version:'1',components:[]},pluginContributions(plugin));
    }catch(cause){
      // The plugin center is itself replaceable. A failed mount must not prevent
      // the shell from starting; the host-owned rescue route stays reachable.
      if(plugin.id==='mote.features')continue;
      throw Object.assign(new Error(`Feature ${plugin.id} failed to mount`,{cause}),{pluginId:plugin.id});
    }
  }
})();

export const featuresTeardown=async():Promise<{errors:unknown[]}>=>{
  const errors:unknown[]=[];
  try{await webFeatures.close();}catch(error){errors.push(error);}
  return {errors};
};
