import type { ClimateDayRecord } from '@mote/shared/climate-map';
import type { Api } from '../../api';

type Submission = { date: string; timeZone: string; ownerNote: string };
export type NoteState = {
  pending: Map<string, Submission>;
  rejected: Map<string, { ownerNote: string; message: string }>;
};
type NoteScope = NoteState & {
  owner?: { signal: AbortSignal; current: () => boolean };
  page?: {
    timeZone: string;
    sync: (saved?: ClimateDayRecord) => void;
    refresh: (record: ClimateDayRecord, signal: AbortSignal) => Promise<ClimateDayRecord>;
  };
};

const scopes = new WeakMap<Api, NoteScope>();

export function climateNotes(api: Api): NoteScope {
  let notes = scopes.get(api);
  if (!notes) {
    notes = { pending: new Map(), rejected: new Map() };
    scopes.set(api, notes);
  }
  return notes;
}

// The shell owns submitted notes across route changes. A page without a shell
// can only authorize work for the lifetime of that page.
export function bindClimateNoteOwner(api: Api, current: () => boolean) {
  const notes = climateNotes(api);
  const scope = new AbortController();
  notes.owner = { signal: scope.signal, current };
  return () => {
    // Leave this API fenced by its aborted signal even for a late callback.
    scope.abort();
    notes.pending.clear();
    notes.rejected.clear();
  };
}
