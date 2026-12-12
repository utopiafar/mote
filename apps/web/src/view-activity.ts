import {createContext,useContext} from 'react';

/** True while a view is actively presented; false when kept mounted under `hidden`
 * (e.g. LibraryBrowseLayout master list while detail is open). Components suspend
 * polling and abort in-flight media/preview fetches while inactive. */
export const ViewActivityContext=createContext(true);

export function useViewActive():boolean{
  return useContext(ViewActivityContext);
}
