import {ArrowLeft} from 'lucide-react';
import {moteText} from '@mote/shared/i18n';
import {pageHash,pageRoutes} from '@mote/shared/web-shell';
import React,{useEffect,useState} from 'react';
import type {PageEntry,PageProps} from '../../features/types';

const loadPluginCenter=()=>import('./PluginCenter').then(module=>({default:module.PluginCenter}));
const loadSkillsPage=()=>import('./SkillsPage').then(module=>({default:module.SkillsPage}));
const PluginCenter=React.lazy(loadPluginCenter);
const SkillsPage=React.lazy(loadSkillsPage);

/** The skills surface owns the default page. Explicit tab deep links keep the
 * existing catalog and installed management surfaces reachable. */
function PluginCenterRoute({api,onPage}:Pick<PageProps,'api'|'onPage'>){
  const [hash,setHash]=useState(()=>window.location.hash);
  useEffect(()=>{
    const update=()=>setHash(window.location.hash);
    window.addEventListener('hashchange',update);
    return()=>window.removeEventListener('hashchange',update);
  },[]);
  const explicitTab=new URLSearchParams(hash.split('?')[1]??'').has('tab');
  return explicitTab
    ? <><button className="text-button" onClick={()=>{window.location.hash=pageHash('skills');}}><ArrowLeft size={14} aria-hidden="true" style={{verticalAlign:"middle",marginInlineEnd:"0.3em"}}/>{moteText('返回扩展')}</button><PluginCenter api={api} onPage={onPage}/></>
    : <SkillsPage api={api}/>;
}

export const pluginCenterPage:PageEntry={
  id:'extensions',route:pageRoutes.skills,aliases:['system/extensions'],navItem:'skills',label:moteText('扩展'),section:'system',order:3,featureId:'mote.features',
  preload:()=>{const loader=new URLSearchParams(window.location.hash.split('?')[1]??'').has('tab')?loadPluginCenter:loadSkillsPage;void loader().catch(()=>undefined);},
  render:({api,onPage})=><PluginCenterRoute api={api} onPage={onPage}/>,
};
export const pages:PageEntry[]=[pluginCenterPage];
