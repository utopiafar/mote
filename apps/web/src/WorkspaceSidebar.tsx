import {
  BookOpen, Brain, Calendar, ChartPie, ChevronDown, Clock, CloudSun, Footprints, Globe, Heart, LayoutGrid, Lightbulb, MessageCircle,
  Newspaper, Plug, Puzzle, Receipt, SlidersHorizontal, Sparkles, SquareCheck,
  type LucideIcon,
} from 'lucide-react';
import {useContext,useEffect,useRef} from 'react';
import {moteText} from '@mote/shared/i18n';
import {featureRequirementsAvailable,moteBrand,navigationFor,pluginNavIcon,type FeatureInventory,type PinnedNavPage,type PluginNavIcon} from '@mote/shared/web-shell';
import type {Api} from './api';
import {FEATURE_INVENTORY_POLL_MS} from './resource-cache';
import {useResource} from './useResource';
import {MoteMark} from './Loading';
import {primaryDestination} from './WorkspaceNavigation';
import {webFeatures} from './features/registry';
import {pinnedNavPages,usePinnedPageIds,usePluginPagePolicies} from './plugins/plugin-center/pinned-pages';
import {type Page, type WorkspaceNavItem, type workspaceNavigation} from './navigation';
import {NavStateContext} from './use-nav-state';

const icons:Record<string,LucideIcon>={
  'message-circle':MessageCircle,
  newspaper:Newspaper,
  lightbulb:Lightbulb,
  'square-check':SquareCheck,
  'layout-grid':LayoutGrid,
  brain:Brain,
  puzzle:Puzzle,
  plug:Plug,
  'sliders-horizontal':SlidersHorizontal,
};
/** Plugin pages may only pick from this closed set (see `pluginNavIcons`). */
const pluginIcons:Record<PluginNavIcon,LucideIcon>={
  puzzle:Puzzle,
  'cloud-sun':CloudSun,
  receipt:Receipt,
  clock:Clock,
  footprints:Footprints,
  'book-open':BookOpen,
  'chart-pie':ChartPie,
  calendar:Calendar,
  globe:Globe,
  heart:Heart,
  sparkles:Sparkles,
};

type PinnedSidebarItem=PinnedNavPage&{page:Page};
type NavigationProps={
  page:Page;
  onPage:(page:Page)=>void;
  groups:ReturnType<typeof workspaceNavigation>;
  api?:Api|null;
};

/** Pinned pages go to the end of the daily group. `navigationFor` applies the
 * same enabled-package and duplicate filters as official items. */
export function withPinnedPages(daily:readonly WorkspaceNavItem[],pinned:readonly PinnedNavPage[]):Array<WorkspaceNavItem|PinnedSidebarItem>{
  const known=new Set<string>(daily.map(item=>item.id));
  return [...daily,...pinned.filter(item=>!known.has(item.pageId)).map(item=>({...item,page:item.pageId}))];
}

function usePinnedNavigation(api?:Api|null):PinnedNavPage[]{
  const ids=usePinnedPageIds();
  const policies=usePluginPagePolicies(ids.length?api:null);
  const pages=webFeatures.pages();
  const hasRemoteDeps=pages.some(page=>ids.includes(page.id)&&page.requires?.some(dep=>typeof dep==='string'||dep.host==='server'));
  const capabilities=useResource<FeatureInventory>(api??null,api&&hasRemoteDeps?'/api/features':null,FEATURE_INVENTORY_POLL_MS);
  const availablePages=pages.filter(page=>{
    const remote=page.requires?.filter(dep=>typeof dep==='string'||dep.host==='server')??[];
    if(!remote.length||!api)return true;
    if(!capabilities.data||capabilities.data.schemaVersion!==1)return false;
    return featureRequirementsAvailable(remote,capabilities.data);
  });
  // A page entry keeps its declaring package ID; external packages are mounted
  // under instance IDs. A live page is itself proof of an enabled package.
  const enabledPackages=new Set([...webFeatures.registry.inventory().features.map(feature=>feature.id),...availablePages.map(page=>page.featureId)]);
  const pinned=pinnedNavPages(ids,availablePages,enabledPackages,policies);
  const {daily}=navigationFor({enabledPackages,registered:new Set(),pinned});
  return daily.filter((item):item is PinnedNavPage=>'pageId' in item);
}

/** `label` is the accessible full name; `short` is what the narrow rail shows.
 * Pinned plugin pages use their declared short name when present. */
export function navItemIdentity(item:WorkspaceNavItem|PinnedSidebarItem){
  return 'pageId' in item
    ? {id:item.pageId,label:item.label,short:item.navLabel||item.label,Icon:pluginIcons[pluginNavIcon(item.icon)],page:item.page,badge:undefined}
    : {id:item.id,label:item.label,short:item.label,Icon:icons[item.icon]??Puzzle,page:item.page,badge:item.badge};
}

export function NavLinks({items,page,onPage}:{items:Array<WorkspaceNavItem|PinnedSidebarItem>} & Omit<NavigationProps,'groups'>){
  const badges=useContext(NavStateContext)?.badges;
  const active=primaryDestination(page);
  return items.map(item=>{
    const identity=navItemIdentity(item),Icon=identity.Icon;
    const label=moteText(identity.label),short=moteText(identity.short);
    const ideas=badges?.ideas??0;
    const count=identity.badge==='ideas'&&ideas>0?ideas:undefined;
    const needsAuthorization=identity.badge==='connections'&&badges?.connections===true;
    const name=count!==undefined?`${label} (${count})`:needsAuthorization?`${label} · ${moteText('需要重新授权')}`:label;
    return <button key={identity.id} type="button" data-nav-item={identity.id} title={name} aria-label={name}
      aria-current={active===identity.page?'page':undefined} onClick={()=>onPage(identity.page)}>
      <span className="workspace-nav-icon">
        <Icon size={20} strokeWidth={1.5} aria-hidden="true"/>
        {count!==undefined&&<span className="workspace-nav-badge" data-nav-badge="ideas" aria-hidden="true">{count}</span>}
        {needsAuthorization&&<span className="workspace-nav-badge" data-nav-badge="connections" aria-hidden="true"/>}
      </span>
      <span className="workspace-nav-label"><span className="workspace-nav-label-full">{label}</span><span className="workspace-nav-label-short" aria-hidden="true">{short}</span></span>
    </button>;
  });
}

export function WorkspaceSidebar({groups,page,onPage,api}:NavigationProps){
  const daily=withPinnedPages(groups.daily,usePinnedNavigation(api));
  return <>
    <style>{sidebarStyles}</style>
    <aside id="primary-navigation" className="sidebar workspace-sidebar">
      <div className="brand" role="img" aria-label={moteBrand.name}><MoteMark/></div>
      <nav aria-label={moteText('主导航')}>
        <div data-nav-group="daily"><NavLinks items={daily} page={page} onPage={onPage}/></div>
        <div data-nav-group="manage"><NavLinks items={groups.manage} page={page} onPage={onPage}/></div>
      </nav>
    </aside>
  </>;
}

export function WorkspaceMenu({groups,page,pageLabel,onPage,api}:Omit<NavigationProps,'onPage'> & {
  pageLabel:string;
  onPage:(page:Page)=>boolean;
}){
  const daily=withPinnedPages(groups.daily,usePinnedNavigation(api));
  const menu=useRef<HTMLDetailsElement>(null);
  const trigger=useRef<HTMLElement>(null);
  useEffect(()=>{
    const dismiss=(event:PointerEvent)=>{
      const details=menu.current;
      if(details?.open&&!details.contains(event.target as Node))details.open=false;
    };
    document.addEventListener('pointerdown',dismiss);
    return ()=>document.removeEventListener('pointerdown',dismiss);
  },[]);
  function close() {
    if(menu.current)menu.current.open=false;
    trigger.current?.focus({preventScroll:true});
  }
  return <details ref={menu} className="shell-menu shell-mobile-menu" onKeyDown={event=>{
    if(event.key!=='Escape'||!menu.current?.open)return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }} onBlur={event=>{
    if(event.relatedTarget&&!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false;
  }}>
    <summary ref={trigger} aria-label={moteText('主导航')}>{pageLabel}<ChevronDown size={14} aria-hidden="true"/></summary>
    <div>
      <NavLinks items={[...daily,...groups.manage]} page={page} onPage={next=>{if(onPage(next))close();}}/>
    </div>
  </details>;
}

const sidebarStyles=`
.workspace-nav-label-short { display: none; }
.workspace-nav-icon {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
.workspace-nav-badge {
  position: absolute;
  top: -3px;
  left: calc(100% - 5px);
  border-radius: 999px;
  pointer-events: none;
}
.workspace-nav-badge[data-nav-badge=ideas] {
  min-width: 15px;
  padding-inline: 3px;
  background: var(--mote-accent);
  color: var(--mote-background);
  font: 600 10px/15px var(--mote-font);
  text-align: center;
}
.workspace-nav-badge[data-nav-badge=connections] {
  width: 7px;
  height: 7px;
  background: var(--mote-warning);
}
.app-shell[data-navigation] .workspace-sidebar .brand {
  justify-content: center;
  margin: 0;
  padding: 0;
}
.app-shell[data-navigation] .workspace-sidebar .brand .mote-mark {
  width: 30px;
  height: 30px;
}
.workspace-sidebar [data-nav-group] {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.shell-mobile-menu button[data-nav-item] {
  display: flex;
  align-items: center;
  gap: var(--mote-space-inline);
}
.shell-mobile-menu button[data-nav-item][aria-current=page] {
  color: var(--mote-accent);
  background: var(--mote-tint);
}
.shell-mobile-menu > summary > svg { flex:none; transition:transform var(--mote-motion-feedback) var(--mote-motion-settle); }
.shell-mobile-menu[open] > summary > svg { transform:rotate(180deg); }
@media (min-width: 761px) {
  html:has(.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar) {
    --workspace-rail-width: 72px;
  }
  :root[data-embed="shell"]:has(.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar) {
    --workspace-rail-width: calc(72px + env(safe-area-inset-left));
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar {
    width: var(--workspace-rail-width);
    max-height: 100dvh;
    padding: 16px 6px;
    gap: 16px;
    overflow: hidden;
  }
  :root[data-embed="shell"] .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar {
    padding: max(16px, env(safe-area-inset-top)) 6px max(16px, env(safe-area-inset-bottom)) calc(6px + env(safe-area-inset-left));
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > .brand {
    flex: none;
  }
  .app-shell[data-navigation]:not([data-navigation=top]):has(> .workspace-sidebar) > .main {
    width: calc(100% - var(--workspace-rail-width));
    margin-left: var(--workspace-rail-width);
  }
  html:has(.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar) .evidence-reader-backdrop {
    left: var(--workspace-rail-width);
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > nav {
    flex: 1 1 0;
    min-height: 0;
    gap: 16px;
    width: 100%;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior-y: contain;
    scrollbar-width: thin;
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > nav > [data-nav-group] {
    flex: none;
  }
  .app-shell[data-navigation=top] > .workspace-sidebar > nav {
    flex: 1;
    gap: 16px;
    overflow: visible;
  }
  .workspace-sidebar [data-nav-group=manage] {
    margin-top: auto;
  }
  .app-shell[data-navigation] .workspace-sidebar nav button[data-nav-item] {
    flex: none;
    flex-direction: column;
    justify-content: center;
    min-height: 54px;
    gap: 4px;
    padding: 6px 1px;
    color: var(--mote-sidebar-muted);
    font-size: var(--mote-font-meta);
    line-height: 1.2;
    text-align: center;
  }
  .app-shell[data-navigation] .workspace-sidebar nav button[data-nav-item]:focus-visible {
    outline-offset: -3px;
  }
  .app-shell[data-navigation] .workspace-sidebar button[data-nav-item][aria-current=page] {
    background: var(--mote-sidebar-tint);
    color: var(--mote-sidebar-ink);
  }
  .workspace-sidebar .workspace-nav-label {
    max-width: 100%;
  }
  /* The rail shows the short name; names that still do not fit wrap to two
   * lines (e.g. 2×2 CJK) instead of being cut off. The full name stays in
   * title/aria-label. */
  .workspace-sidebar .workspace-nav-label-full { display: none; }
  .workspace-sidebar .workspace-nav-label-short {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    overflow: hidden;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .workspace-sidebar .workspace-nav-label:is(:lang(zh),:lang(ja)) .workspace-nav-label-short {
    max-width: min(100%, 3.5em);
    margin-inline: auto;
  }
  .app-shell[data-navigation=top] .workspace-sidebar [data-nav-group] {
    flex-direction: row;
    margin: 0;
  }
}
@media (min-width: 761px) and (max-height: 600px) {
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar {
    padding: 8px 6px;
    gap: 8px;
  }
  :root[data-embed="shell"] .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar {
    padding: max(8px, env(safe-area-inset-top)) 6px max(8px, env(safe-area-inset-bottom)) calc(6px + env(safe-area-inset-left));
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar .brand .mote-mark {
    width: 24px;
    height: 24px;
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > nav {
    gap: 8px;
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar [data-nav-group] {
    gap: 2px;
  }
  .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar nav button[data-nav-item] {
    min-height: 48px;
    gap: 2px;
    padding: 4px 1px;
  }
}
`;
