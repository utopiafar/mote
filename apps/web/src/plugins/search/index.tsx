import {moteText} from '@mote/shared/i18n';
import type {Api} from '../../api';
import type {PageEntry,PageProps} from '../../features/types';
import type {BuiltinWebPlugin} from '../types';
import {SearchController} from './controller';
import {SearchWorkspace} from './SearchWorkspace';

export {GlobalRetrieval} from './GlobalRetrieval';
export {SearchWorkspace} from './SearchWorkspace';
export {SearchCache,SearchController,clearSearchCache,emptySearchSnapshot,emptySearchState,searchCache} from './controller';
export type {SearchControllerOptions,SearchDevicePage,SearchMemoryPage,SearchSnapshot,SearchSnapshot as SearchResultSnapshot,SearchState,SearchState as SearchQueryState} from './controller';

const searchStyles=new URL('../../library.css?no-inline',import.meta.url).href;
function SearchStyles(){return <link rel="stylesheet" href={searchStyles} precedence="default"/>;}

export const pages:PageEntry[]=[
  {id:'search',route:'search',label:moteText('搜索资料'),featureId:'mote.search',render:({api,onOpen}:PageProps)=><><SearchStyles/><SearchWorkspace api={api} onOpen={onOpen}/></>},
];

/** The search package owns the topbar entry, the search page query/filter/
 * pagination state and the owner-scoped result cache. */
export const search:BuiltinWebPlugin={id:'mote.search',pages};

/** Plugin factory: activate creates the controller (query state, owner cache,
 * hash/visibility subscriptions) and returns it; dispose releases the same
 * instance and clears its cache. */
export function createSearchPlugin(options:{api:Api}) {
  let controller:SearchController|undefined;
  return {
    id:'mote.search' as const,
    get controller():SearchController|undefined{return controller;},
    activate():SearchController{controller??=new SearchController({api:options.api});controller.start();return controller;},
    deactivate():void{controller?.stop();},
    dispose():void{controller?.dispose();controller=undefined;},
  };
}

export type SearchPlugin=ReturnType<typeof createSearchPlugin>;
