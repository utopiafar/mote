import { featureRequirementsAvailable, formatEvidenceRef, parseEvidenceRef } from '@mote/shared';
import { moteText } from '@mote/shared/i18n';
import { Clock3 } from "lucide-react";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { duration, type Activity, type Api, type Device, type Range } from "../../api";
import { CollectionContent } from '../../features/runtime';
import { webFeatures } from '../../features/registry';
import { LibraryBrowseLayout } from './LibraryBrowse';
import { LibraryTimeline } from './LibraryTimeline';
import { ImportPanel } from '../intake/ImportPanel';
import { modelSetupHref } from '../models-processing/ModelStartGuide';
import { RecordingSourcesSheet } from './DeviceSheet';
import { Empty } from '../../shell-components';
import { Loading } from '../../Loading';
import { confirmNavigation } from '../../unsaved';
import { registerPageNativeBackHandler } from '../../native-bridge';
import { DiscoveryLink, DiscoveryProvider, useDiscoveryState } from '../../DiscoveryLink';
import { pageLabels, sections } from '../../navigation';
export type ArchiveTab = string;
export function ActivitySummary({ activity }: {
    activity: Activity;
}) { return <section className="panel activity-panel special-activity"><div className="section-heading"><h2>{moteText("应用活动概况")}</h2></div><div className="special-measure"><strong>{Number.isFinite(activity.totalDurationMs)&&activity.totalDurationMs>=0?duration(activity.totalDurationMs):moteText('待确认')}</strong><span>{moteText('前台应用采样时长')}</span></div>{activity.apps.length ? <><div className="app-list">{activity.apps.map(app=>{const valid=Number.isFinite(app.durationMs)&&app.durationMs>=0,share=valid&&Number.isFinite(activity.totalDurationMs)&&activity.totalDurationMs>0?Math.max(0,Math.min(100,Math.round(app.durationMs/activity.totalDurationMs*100))):undefined;return <div className="special-activity-row" key={app.appId||app.appName}><strong>{app.appName}</strong><span>{valid?duration(app.durationMs):moteText('待确认')}</span><div className="special-duration-track" aria-label={share===undefined?moteText('待确认'):share+'%'}><i style={{width:share===undefined?'0%':share+'%'}}/></div></div>;})}</div><p className="measurement-note">{moteText("设备分别计时，采样间隙留空。媒体播放单独统计。")}</p></> : <Empty icon={Clock3} title={moteText("这段时间还没有活动采样")}><p>{moteText("设备完成同步后，可以在这里查看应用时间分布。")}</p></Empty>}</section>; }

export function Archive({ api, devices, range, rangeSelectionKey, activity, revision, onOpen, onPage, tab, setTab, onChanged }: {
    onChanged?: () => void;
    api: Api;
    devices: Device[];
    range: Range;
    rangeSelectionKey?: string;
    activity: Activity;
    revision: number;
    onOpen: (id: string) => void;
    onPage: (page: string) => void;
    tab: ArchiveTab;
    setTab: (tab: ArchiveTab) => void;
}) {
    useSyncExternalStore(webFeatures.registry.subscribe, webFeatures.registry.getRevision, webFeatures.registry.getRevision);
    const entries = webFeatures.collections(), entry = entries.find(item => item.id === tab);
    const availability = useDiscoveryState(api);
    const [importPanel,setImportPanel]=useState<{opener:HTMLElement}|null>(null);
    const [recordingPanel,setRecordingPanel]=useState<string|undefined>(()=>new URLSearchParams(window.location.hash.split('?')[1]??'').get('recordings')??undefined);
    useEffect(()=>{const sync=()=>setRecordingPanel(new URLSearchParams(window.location.hash.split('?')[1]??'').get('recordings')??undefined);window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync);},[]);
    const closeRecordingPanel=()=>{setRecordingPanel(undefined);const [route,text]=window.location.hash.split('?'),query=new URLSearchParams(text);query.delete('recordings');window.history.replaceState(window.history.state,'',route+(query.size?'?'+query:''));window.dispatchEvent(new window.Event('mote:workspace-state'));};
    const [browseOwner,setBrowseOwner]=useState(api);
    useEffect(()=>{if(browseOwner===api)return;const [route,text]=window.location.hash.split('?'),query=new URLSearchParams(text);for(const key of ['origin','sourceId','deviceId','kind','type','after','before','cursor','selected'])query.delete(key);window.history.replaceState(null,'',route+(query.size?'?'+query:''));window.dispatchEvent(new window.Event('mote:workspace-state'));setBrowseOwner(api);},[api,browseOwner]);
    const [selection, setSelection] = useState<{
        owner: Api;
        view: string;
        reference: string;
    }|undefined>(()=>{const reference=new URLSearchParams(window.location.hash.split('?')[1]??'').get('selected');return reference?{owner:api,view:tab,reference}:undefined;});
    const archiveRoot = useRef<HTMLDivElement>(null);
    const listHeading = useRef<HTMLDivElement>(null);
    const returnPosition=useRef<{owner:Api;view:string;scroll:number;opener:HTMLElement|null}|undefined>(selection?{owner:api,view:tab,scroll:0,opener:null}:undefined);
    const selected = selection?.owner === api && selection.view === entry?.id ? selection.reference : undefined;
    useEffect(() => { setSelection(previous=>previous?.owner===api&&previous.view===entry?.id?previous:undefined); }, [api, entry?.id]);
    useEffect(()=>{const changed=()=>{const query=new URLSearchParams(window.location.hash.split('?')[1]??'');if(query.get('view')&&query.get('view')!==entry?.id)return;const reference=query.get('selected');setSelection(reference?{owner:api,view:entry?.id??tab,reference}:undefined);};window.addEventListener('hashchange',changed);return()=>window.removeEventListener('hashchange',changed);},[api,entry?.id,tab]);
    useLayoutEffect(() => {
        const position=returnPosition.current;if(selected||!position)return;
        returnPosition.current=undefined;
        if(position.owner!==api||position.view!==entry?.id)return;
        (position.opener?.isConnected?position.opener:listHeading.current)?.focus({preventScroll:true});
        if(window.scrollY!==position.scroll)window.scrollTo({top:position.scroll});
    }, [api,entry?.id,selected]);
    const rememberSelection = useCallback((reference?:string)=>{const [route,queryText]=window.location.hash.split('?'),query=new URLSearchParams(queryText);if(reference)query.set('selected',reference);else query.delete('selected');window.history.replaceState(window.history.state,'',route+(query.size?'?'+query:''));window.dispatchEvent(new window.Event('mote:workspace-state'));},[]);
    const clearSelection = useCallback(() => { setSelection(undefined); rememberSelection(); }, [rememberSelection]);
    useEffect(() => {
        if (!selected || importPanel || recordingPanel !== undefined) return;
        return registerPageNativeBackHandler(() => {
            const root = archiveRoot.current;
            if (!root) return false;
            const master = root.querySelector<HTMLElement>('.library-browser.has-selection > .library-master');
            if (!master) return false;
            const masterObscured = master.hidden || (typeof window !== 'undefined' && window.getComputedStyle(master).display === 'none');
            if (!masterObscured) return false;
            const detailBack = root.querySelector('.library-browser.has-selection > .library-detail button.evidence-back, .library-browser.has-selection > .library-detail button.library-back');
            if (!detailBack) return false;
            clearSelection();
            return true;
        });
    }, [selected, importPanel, recordingPanel, clearSelection]);
    const select = useCallback((ref: string) => { if(!confirmNavigation())return;returnPosition.current={owner:api,view:entry?.id??tab,scroll:window.scrollY,opener:document.activeElement as HTMLElement|null}; const parsed = parseEvidenceRef(ref),reference=parsed ? formatEvidenceRef(parsed.kind, parsed.id) : ref; setSelection({ owner: api, view: entry?.id ?? tab, reference });rememberSelection(reference);if(window.scrollY)window.scrollTo({top:0}); }, [api, entry?.id, tab,rememberSelection]);
    const visit=(id:string)=>{clearSelection();setTab(id);};
    const collectionLink=(id:string,label:string)=> <DiscoveryLink key={id} className={'library-view-link'+(tab===id?' active':'')} target={{pageId:'archive',href:'#/library?view='+id,collectionId:id}} onNavigate={()=>visit(id)}><span data-collection-id={id} aria-current={tab===id?'page':undefined}>{label}</span></DiscoveryLink>;
    const viewNavigation=<nav className="library-view-tabs" aria-label={moteText('资料视图')}>{collectionLink('materials',moteText('资料'))}{collectionLink('records',moteText('时间回看'))}</nav>;
    const contextual=['segments','activity','media','coding-status','records'];
    const otherCollections=entries.filter(item=>!['materials',...contextual].includes(item.id));
    const otherPages=sections.library.filter(id=>id!=='archive'&&id!=='imports');
    const browseNavigation=<nav className="library-context-links" aria-label={moteText('更多上下文视图')}>
      {contextual.filter(id=>entries.some(item=>item.id===id)).map(id=>collectionLink(id,id==='segments'?moteText('片段与应用相册'):id==='coding-status'?moteText('Coding 同步状态'):id==='records'?moteText('时间回看'):entries.find(item=>item.id===id)!.label))}
      {(otherCollections.length>0||otherPages.length>0)&&<details className="library-secondary-views"><summary>{moteText('更多')}</summary><div className="library-type-filters">{otherCollections.map(item=>collectionLink(item.id,item.label))}{otherPages.map(id=><DiscoveryLink key={id} target={{pageId:id,href:'#/'+(webFeatures.page(id)?.route??id)}}>{pageLabels[id]}</DiscoveryLink>)}</div></details>}
    </nav>;
    const supports=(path:string)=>availability.inventoryError===undefined&&featureRequirementsAvailable(['http:GET:'+path],availability.inventory);
    const props = { api, devices, range, rangeSelectionKey, activity, revision, onOpen: entry?.layout === 'standalone' ? onOpen : select, onChanged, selectedReference: selected, onBrowseChanged: clearSelection,viewNavigation:tab==='materials'?undefined:viewNavigation,browseNavigation,materialPreview:{read:supports('/api/materials/:id/read'),image:supports('/api/materials/:id/members')&&supports('/api/files/:id')&&supports('/api/files/:id/thumbnail')},sourceBar:true,onImport:(opener:HTMLElement)=>setImportPanel({opener}) };
    if(browseOwner!==api)return <Loading/>;
    const content = <LibraryCollectionBoundary key={entry?.id}>{entry ? <CollectionContent entry={entry} props={props}/> : <p role="status">{moteText('此分类不可用。返回资料库选择。')}</p>}</LibraryCollectionBoundary>;
    return <DiscoveryProvider state={availability}><div ref={archiveRoot} className={'archive-page library-archive' + (selected ? ' has-selection' : '')}>
   <div ref={listHeading} tabIndex={-1} className="page-heading library-heading" hidden={Boolean(selected)}><h1>{moteText('资料库')}</h1><button type="button" className="button" onClick={event=>setImportPanel({opener:event.currentTarget})}>{moteText('导入')}</button></div>
   {tab!=='materials'&&tab!=='records'&&<div hidden={Boolean(selected)} className="library-view-navigation">{viewNavigation}{browseNavigation}</div>}
   <div className="library-workspace central-library-workspace"><div className="library-content">{entry?.layout === 'standalone' ? content : <LibraryBrowseLayout reference={selected} api={api} onClose={clearSelection} onOpen={onOpen} supporting={entry?.layout !== 'browser'}>{content}</LibraryBrowseLayout>}</div></div>
   {importPanel&&<ImportPanel api={api} refreshVersion={revision} opener={importPanel.opener} onClose={()=>setImportPanel(null)} onOpen={(ref)=>{setImportPanel(null);onOpen(ref);}} onChanged={onChanged??(()=>{})}
     onMemories={()=>{setImportPanel(null);onPage('assistantMemory');}}
     onSettings={()=>{setImportPanel(null);window.location.hash=modelSetupHref('providers',window.location.hash);}}/>}
   {recordingPanel!==undefined&&<RecordingSourcesSheet api={api} initialProvider={recordingPanel&&recordingPanel!=='1'?recordingPanel:undefined}
     opener={null} fallbackFocus={listHeading.current} onClose={closeRecordingPanel} onOpen={onOpen}/>}
 </div></DiscoveryProvider>;
}
class LibraryCollectionBoundary extends React.Component<{
    children: React.ReactNode;
}, {
    failed: boolean;
}> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() { return this.state.failed ? <p role="status">{moteText('专用视图暂不可用，查看资料库或重试。')}</p> : this.props.children; }
}
type RecordTimelineProps={api:Api;devices:Device[];onOpen:(ref:string)=>void;revision:number;library?:boolean;selectedReference?:string;onBrowseChanged?:()=>void;viewNavigation?:React.ReactNode;browseNavigation?:React.ReactNode};
export function RecordTimeline(props:RecordTimelineProps){return <LibraryTimeline {...props}/>;}
