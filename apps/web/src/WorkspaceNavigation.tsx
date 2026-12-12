import { moteText } from '@mote/shared/i18n';
import { ArrowLeft } from 'lucide-react';
import { webFeatures } from './features/registry';
import { pageLabels, sectionFor, sections, type Page } from './navigation';
import {assistantEntrypoints} from './assistant-entrypoints';
const assistantPage=(page:Page)=>assistantEntrypoints.some(entry=>entry.pageId===page);
export function primaryDestination(page:Page):Page|undefined {
  const entry=webFeatures.page(page);
  if(entry?.navItem||entry?.standalone)return page;
  if(page==='search'||assistantPage(page))return 'ask';
  if(page==='coding'||page==='insights'||sectionFor(page)==='library')return 'archive';
  if(sectionFor(page)==='connections')return 'sources';
  if(page==='processing')return 'activity';
  if(['activity','actions','unavailable','ask'].includes(page))return;
  return 'about';
}

export function isSettingsContext(page:Page) {
  return primaryDestination(page)==='about'||['extensions','lark','recordings'].includes(page);
}

export function parentDestination(page:Page):Page|undefined {
  if(page==='settings'||page==='connections')return;
  const parent=primaryDestination(page);
  return parent&&parent!==page?parent:undefined;
}
/** Section tools are visible links, not a form control, so the current tool reads as navigation. */
function ToolLinks({ label, tools, page, onPage }: { label: string; tools: string[]; page: Page; onPage: (page: Page) => void }) {
    return <nav className="workspace-tool-links" aria-label={label}>{tools.map(id => <button key={id} type="button" className="text-button" aria-current={page === id ? 'page' : undefined} onClick={() => onPage(id)}>{pageLabels[id]}</button>)}</nav>;
}
export function WorkspaceNavigation({ page, onPage }: {
    page: Page;
    onPage: (page: Page) => void;
}) {
    const section = sectionFor(page);
    if (section === 'library') {
        if(page==='archive')return null; // The library owns its view links and secondary tools.
        const tools = sections.library.filter(id => id !== 'archive');
        return <div className="workspace-context">
      {page !== 'archive' && <button className="back-link" aria-label={moteText('返回{0}', pageLabels.archive)} onClick={() => onPage('archive')}><ArrowLeft size={16}/>{moteText('返回上级')}</button>}
      <ToolLinks label={moteText('资料库工具')} tools={tools} page={page} onPage={onPage}/>
    </div>;
    }
    if (section === 'connections' && page !== 'connections') {
        const tools = sections.connections.filter(id => id !== 'sources' && id !== 'connections');
        return <div className="workspace-context">
      {page !== 'sources' && <button className="back-link" aria-label={moteText('返回{0}', pageLabels.sources)} onClick={() => onPage('sources')}><ArrowLeft size={16}/>{moteText('返回上级')}</button>}
      <ToolLinks label={moteText('来源与连接')} tools={tools} page={page} onPage={onPage}/>
    </div>;
    }
    // The models page owns its nested categories and their single parent control.
    if (page === 'settings')
        return null;
    const parent=parentDestination(page);
    return parent?<button className="back-link workspace-back" aria-label={moteText('返回{0}',pageLabels[parent])} onClick={()=>onPage(parent)}><ArrowLeft size={16}/>{moteText('返回上级')}</button>:null;
}
