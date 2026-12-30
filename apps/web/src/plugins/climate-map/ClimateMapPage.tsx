import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, MessageCircle, Settings2, Sparkles } from 'lucide-react';
import { getLocale, moteText } from '@mote/shared/i18n';
import { pageHash } from '@mote/shared/web-shell';
import {
  CLIMATE_WEATHERS,
  type ClimateActivityCategory,
  type ClimateAnalyzeResponse,
  type ClimateDayPatch,
  type ClimateDayRecord,
  type ClimateMapSettings,
  type ClimateMonthEnsureResponse,
  type ClimateMonthResponse,
  type ClimateWeather,
  type ClimateYearResponse,
} from '@mote/shared/climate-map';
import { errorMessage, isAbortError, type Api } from '../../api';
import { containDialogFocus } from '../../dialog-focus';
import type { Page } from '../../navigation';
import { Loading, LoadingText } from '../../Loading';
import { resources } from '../../resource-cache';
import { useEventsStream } from '../../lib/events-stream';
import { useOverlayBack } from '../../useOverlayBack';
import { useResource } from '../../useResource';
import { climateNotes, type NoteState } from './note-scope';
import {
  activityCategoryLabel,
  downloadPostcardPng,
  evidenceKindLabel,
  weatherDescription,
  WeatherGlyph,
  weatherMood,
  weatherName,
} from './weather';

type Tab = 'month' | 'year' | 'widgets' | 'settings';
type Lens = 'weather' | 'pressure' | 'activity';
type YearMode = 'barcode' | 'heatmap' | 'seasons';

const ACTIVE_WEATHERS: readonly ClimateWeather[] = ['flow', 'bright', 'calm', 'steady', 'tense', 'drained'];
const CAT_ORDER: readonly ClimateActivityCategory[] = ['create', 'collab', 'life', 'chores'];
const DAY_CACHE_MAX = 120;
const PENDING_POLL_DELAYS_MS = [8_000, 10_000, 12_000, 15_000] as const;

const climateDayCaches = new WeakMap<Api, Map<string, ClimateDayRecord>>();

function getDayCache(api: Api): Map<string, ClimateDayRecord> {
  let cache = climateDayCaches.get(api);
  if (!cache) {
    cache = new Map();
    climateDayCaches.set(api, cache);
  }
  return cache;
}

function writeDayCache(api: Api, key: string, record: ClimateDayRecord): void {
  const cache = getDayCache(api);
  cache.delete(key);
  cache.set(key, record);
  while (cache.size > DAY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function dayCacheKey(tz: string, date: string): string {
  return `${tz}\u0000${date}`;
}

// Supplying a lifecycle signal replaces the API client's default deadline.
function requestSignal(scope: AbortSignal): AbortSignal {
  return AbortSignal.any([scope, AbortSignal.timeout(180_000)]);
}

function invalidatePeriods(api: Api) {
  resources(api).invalidate(key => key.startsWith('/api/climate-map/month') || key.startsWith('/api/climate-map/year'));
}

async function writeDay(api: Api, tz: string, date: string, change: ClimateDayPatch | 'confirm',
  signal: AbortSignal, current?: () => boolean) {
  const path = `/api/climate-map/day/${encodeURIComponent(date)}`;
  const request = requestSignal(signal);
  const updated = change === 'confirm'
    ? await api.request<ClimateDayRecord>(`${path}/confirm?tz=${encodeURIComponent(tz)}`, { method: 'POST', body: '{}', signal: request })
    : await api.request<ClimateDayRecord>(path, { method: 'PUT', body: JSON.stringify({ ...change, timeZone: tz }), signal: request });
  if (signal.aborted || (current && !current())) return;
  getDayCache(api).delete(dayCacheKey(tz, date));
  // A fast return may have already read the old day into a new drawer.
  const page = climateNotes(api).page;
  if (page?.timeZone === tz) return page.refresh(updated, signal);
  invalidatePeriods(api);
  return updated;
}

function climateMonthPath(year: number, month: number, tz: string): string {
  return `/api/climate-map/month?year=${year}&month=${month}&tz=${encodeURIComponent(tz)}`;
}

function climateYearPath(year: number, tz: string): string {
  return `/api/climate-map/year?year=${year}&tz=${encodeURIComponent(tz)}`;
}

function isCachedDayStale(cached: ClimateDayRecord, summary: ClimateDayRecord): boolean {
  if (cached.analysisState !== summary.analysisState) return true;
  if (cached.weather !== summary.weather) return true;
  if (cached.evidenceCount !== summary.evidenceCount) return true;
  if (summary.updatedAt && cached.updatedAt !== summary.updatedAt) return true;
  return false;
}

function optimisticDayFromSummary(
  date: string,
  monthData: ClimateMonthResponse | undefined,
  yearData: ClimateYearResponse | undefined,
): ClimateDayRecord | null {
  const monthDay = monthData?.days.find(d => d.date === date);
  if (monthDay) return monthDay;
  const yearDay = yearData?.days.find(d => d.date === date);
  if (!yearDay) return null;
  return {
    date: yearDay.date,
    weather: yearDay.weather,
    keyword: yearDay.keyword,
    energy: yearDay.energy,
    pressure: yearDay.pressure,
    summary: yearDay.summary,
    highlight: yearDay.highlight,
    ownerNote: '',
    source: yearDay.source,
    activityMix: { create: 0, collab: 0, life: 0, chores: 0 },
    activities: [],
    evidence: [],
    evidenceCount: yearDay.evidenceCount,
    analyzedAt: null,
    updatedAt: '',
    analysisState: yearDay.weather !== 'blank' ? 'analyzed' : yearDay.evidenceCount > 0 ? 'unscanned' : 'quiet',
  };
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function weekdayIndexOf(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const jsDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return jsDay === 0 ? 6 : jsDay - 1;
}

// The calendar can change height above the same focused field even when the
// drawer stays stacked. WKWebView doesn't anchor the field through that reflow.
function watchNoteInput(input: HTMLInputElement | null) {
  if (!input || typeof window.requestAnimationFrame !== 'function') return;
  const row = input.parentElement!;
  const drawer = input.closest<HTMLElement>('.cm-drawer')!;
  const split = drawer.parentElement!;
  const viewport = window.visualViewport;
  const lifetime = new window.AbortController();
  const { signal } = lifetime;
  let frame: number | undefined;
  let resizeRecheck: number | undefined;
  let interrupted = false;
  const canReveal = () => !interrupted && document.activeElement === input;

  const reveal = () => {
    frame = undefined;
    if (signal.aborted || !input.isConnected) return;
    const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
    if (layoutHeight <= 0) return;
    // During a fold WKWebView can report a negative height and a stale pan
    // offset even after the layout viewport has resized above the keyboard.
    const visualHeight = viewport?.height ?? 0;
    const visualTop = viewport?.offsetTop ?? 0;
    const useVisual = Number.isFinite(visualHeight) && visualHeight > 0 && visualTop >= 0 && visualTop < layoutHeight;
    const height = useVisual ? visualHeight : layoutHeight;
    const offset = useVisual ? visualTop : 0;

    // Keep any extra scroll range through blur so a tap on Save isn't moved
    // between pointer down and click. Release it when the keyboard closes.
    if (height >= layoutHeight - 1 && split.style.marginBottom) split.style.removeProperty('margin-bottom');
    if (!canReveal()) return;

    const margins = window.getComputedStyle(row);
    const top = Math.max(offset, parseFloat(margins.scrollMarginTop) || 0);
    const bottom = Math.min(offset + height, layoutHeight - (parseFloat(margins.scrollMarginBottom) || 0));
    const room = bottom - top;
    if (room <= 0) return;

    // In phone landscape the safe portion of the visual viewport can be
    // shorter than the usual touch target, even when 100dvh is unchanged.
    if (room < parseFloat(margins.getPropertyValue('--mote-control-height-mobile'))) {
      input.style.setProperty('--cm-note-space', `${Math.max(0, Math.floor(room) - 2)}px`);
    } else if (input.style.getPropertyValue('--cm-note-space')) {
      input.style.removeProperty('--cm-note-space');
    }
    const rect = row.getBoundingClientRect();
    if (!rect.height || room < rect.height || (rect.top >= top && rect.bottom <= bottom)) return;

    // Only move a clipped row. Allow for fractional scroll positions and the
    // focus outline, even when there is very little space above the keyboard.
    const gap = Math.min(2, (room - rect.height) / 2);
    let delta = rect.top < top ? rect.top - top - gap : rect.bottom - bottom + gap;

    // In the split layout a sticky drawer can stay pinned while the calendar
    // scrolls. Include that distance if the row needs to pass the sticky edge.
    const stickyTop = parseFloat(window.getComputedStyle(drawer).top);
    if (Number.isFinite(stickyTop)) {
      const panel = drawer.getBoundingClientRect();
      const bounds = split.getBoundingClientRect();
      if (delta > 0 && panel.top - delta < stickyTop) delta += bounds.bottom - panel.bottom;
      if (delta < 0 && panel.top - delta > stickyTop) delta += bounds.top - panel.top;
    }
    // Some keyboards only shrink the visual viewport. A short day may not
    // have enough content below the note for the document to scroll that far.
    const covered = layoutHeight - offset - height;
    if (delta > 0 && covered > 1 && window.scrollY + delta > document.documentElement.scrollHeight - layoutHeight) {
      split.style.marginBottom = `${Math.ceil(covered)}px`;
    }
    window.scrollBy({ top: delta < 0 ? Math.floor(delta) : Math.ceil(delta), behavior: 'instant' });
  };

  const schedule = () => {
    if (!signal.aborted && frame === undefined && (canReveal() || split.style.marginBottom)) {
      frame = window.requestAnimationFrame(reveal);
    }
  };
  const interrupt = () => {
    interrupted = true;
    window.clearTimeout(resizeRecheck);
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
  };
  const resume = (event: Event) => {
    interrupted = false;
    schedule();
    // WKWebView can keep scrolling the document as the split keyboard settles
    // without another visual viewport event. Recheck once after the last resize.
    if (event.type === 'resize' && canReveal()) {
      window.clearTimeout(resizeRecheck);
      resizeRecheck = window.setTimeout(schedule, 500);
    }
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined;
  const content = split.closest('.content');
  if (content) observer?.observe(content, { box: 'border-box' });
  observer?.observe(split);
  observer?.observe(drawer);
  observer?.observe(row);
  input.addEventListener('focus', resume, { signal });
  input.addEventListener('blur', interrupt, { signal });
  const gesture = { capture: true, passive: true, signal };
  window.addEventListener('pointerdown', interrupt, gesture);
  window.addEventListener('touchmove', interrupt, gesture);
  window.addEventListener('wheel', interrupt, gesture);
  window.addEventListener('keydown', event => {
    if (event.key === 'PageUp' || event.key === 'PageDown') interrupt();
  }, gesture);
  window.addEventListener('resize', resume, { signal });
  window.addEventListener('orientationchange', resume, { signal });
  viewport?.addEventListener('resize', resume, { signal });
  viewport?.addEventListener('scroll', schedule, { signal });
  return () => {
    lifetime.abort();
    interrupt();
    observer?.disconnect();
    input.style.removeProperty('--cm-note-space');
    split.style.removeProperty('margin-bottom');
  };
}

function MixBar({ mix, tall = false }: { mix: ClimateDayRecord['activityMix']; tall?: boolean }) {
  const total = mix.create + mix.collab + mix.life + mix.chores;
  if (total <= 0) return <div className="cm-mix-empty" />;
  return (
    <div className={`cm-mix${tall ? ' tall' : ''}`}>
      {CAT_ORDER.map(cat => {
        const val = mix[cat];
        if (!val) return null;
        return (
          <span
            key={cat}
            style={{ width: `${(val / total) * 100}%`, background: `var(--cm-c-${cat})` }}
            title={`${activityCategoryLabel(cat)} ${val}%`}
          />
        );
      })}
    </div>
  );
}

export function ClimateMapPage({
  api,
  onOpen,
  onPage,
}: {
  api: Api;
  onOpen: (ref: string) => void;
  onPage: (page: Page) => void;
}) {
  const tz = useMemo(() => browserTimeZone(), []);
  const now = useMemo(() => new Date(), []);
  const [tab, setTab] = useState<Tab>('month');
  const [year, setYear] = useState(() => now.getFullYear());
  const [month, setMonth] = useState(() => now.getMonth() + 1);
  const [lens, setLens] = useState<Lens>('weather');
  const [weatherFilter, setWeatherFilter] = useState<ClimateWeather | null>(null);
  const [yearMode, setYearMode] = useState<YearMode>('barcode');
  const [yearFilter, setYearFilter] = useState<ClimateWeather | null>(null);

  const monthPath = useMemo(() => climateMonthPath(year, month, tz), [year, month, tz]);
  const yearPath = tab === 'year' || tab === 'widgets' ? climateYearPath(year, tz) : null;
  const settingsPath = tab === 'settings' ? '/api/climate-map/settings' : null;

  const monthResource = useResource<ClimateMonthResponse>(api, monthPath);
  const yearResource = useResource<ClimateYearResponse>(api, yearPath);
  const settingsResource = useResource<ClimateMapSettings>(api, settingsPath);

  const monthData = monthResource.data ?? null;
  const yearData = yearResource.data ?? null;
  const settings = settingsResource.data ?? null;

  const [selectedDate, setSelectedDate] = useState<string>('');
  const [dayDetail, setDayDetail] = useState<{ api: Api; tz: string; date: string; record: ClimateDayRecord } | null>(null);
  const [dayLoadState, setDayLoadState] = useState<{ api: Api; tz: string; date: string; status: 'loading' | 'loaded' | 'error' } | null>(null);

  const [analyzing, setAnalyzing] = useState(false);
  const [savingOther, setSavingOther] = useState(false);
  const noteScope = climateNotes(api);
  const [noteSnapshot, setNoteSnapshot] = useState<NoteState & { api: Api }>();
  const submittedNotes = noteSnapshot?.api === api ? noteSnapshot : noteScope;
  const saving = savingOther || submittedNotes.pending.size > 0;
  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState<string | { date: string; ownerNote: string }>('');

  const [stampOpen, setStampOpen] = useState(false);
  const [stampWeather, setStampWeather] = useState<ClimateWeather>('flow');
  const [stampNote, setStampNote] = useState('');
  const [drafts, setDrafts] = useState<{ api: Api; notes: Record<string, string> }>({ api, notes: {} });
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [postcardOpen, setPostcardOpen] = useState(false);
  const postcard = useRef<HTMLDivElement>(null);
  const showingPostcard = postcardOpen && !!yearData;
  useOverlayBack(() => setPostcardOpen(false), showingPostcard);
  useLayoutEffect(() => {
    if (showingPostcard && postcard.current) {
      return containDialogFocus(postcard.current, document.activeElement as HTMLElement | null);
    }
  }, [showingPostcard]);

  const weekdays = useMemo(
    () => [moteText('周一'), moteText('周二'), moteText('周三'), moteText('周四'), moteText('周五'), moteText('周六'), moteText('周日')],
    [],
  );

  const dayReqRef = useRef(0);
  const drawer = useRef<HTMLElement>(null);
  const revealOnSelection = useRef(false);
  const activeDate = useRef(selectedDate);
  const saveScope = useRef<AbortController | null>(null);
  const analyzeControllerRef = useRef<AbortController | null>(null);
  const ensuredMonthsRef = useRef(new Set<string>());
  useLayoutEffect(() => {
    const scope = new AbortController();
    saveScope.current = scope;
    setSavingOther(false);
    setAnalyzing(false);
    setStatusNote('');
    setStampOpen(false);
    setStampNote('');
    return () => {
      scope.abort();
      analyzeControllerRef.current?.abort();
      dayReqRef.current++;
    };
  }, [api]);

  const loading = monthResource.loading && !monthData;
  const resourceError = monthResource.error ?? yearResource.error ?? settingsResource.error;

  useEffect(() => {
    setError('');
  }, [api, monthPath]);

  const loadDay = useCallback(async (date: string, options?: { signal?: AbortSignal; force?: boolean }) => {
    const signal = options?.signal;
    const key = dayCacheKey(tz, date);
    const cache = getDayCache(api);
    if (!options?.force) {
      const cached = cache.get(key);
      if (cached) {
        dayReqRef.current++;
        setDayDetail({ api, tz, date, record: cached });
        setDayLoadState({ api, tz, date, status: 'loaded' });
        return cached;
      }
    }
    const reqId = ++dayReqRef.current;
    setDayLoadState({ api, tz, date, status: 'loading' });
    const res = await api.request<ClimateDayRecord>(`/api/climate-map/day/${encodeURIComponent(date)}?tz=${encodeURIComponent(tz)}`, signal ? { signal } : {});
    if (signal?.aborted || reqId !== dayReqRef.current) return null;
    writeDayCache(api, key, res);
    setDayDetail({ api, tz, date, record: res });
    setDayLoadState({ api, tz, date, status: 'loaded' });
    return res;
  }, [api, tz]);

  useEffect(() => {
    if (!monthData) return;
    const pick = monthData.days.find(d => d.date === monthData.today)?.date
      ?? monthData.days.find(d => d.weather !== 'blank')?.date
      ?? monthData.days[0]?.date
      ?? '';
    setSelectedDate(prev => (prev && monthData.days.some(d => d.date === prev) ? prev : pick));
  }, [monthData]);

  // Precisely invalidate cached day details when refreshed month summary reports state changes.
  useEffect(() => {
    if (!monthData) return;
    const cache = getDayCache(api);
    let selectedInvalidated = false;
    for (const summary of monthData.days) {
      const key = dayCacheKey(tz, summary.date);
      const cached = cache.get(key);
      if (cached && isCachedDayStale(cached, summary)) {
        cache.delete(key);
        if (summary.date === selectedDate) selectedInvalidated = true;
      }
    }
    if (selectedInvalidated && selectedDate) {
      const controller = new AbortController();
      void loadDay(selectedDate, { signal: controller.signal, force: true }).catch(err => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setDayLoadState({ api, tz, date: selectedDate, status: 'error' });
        }
      });
      return () => { controller.abort(); };
    }
  }, [api, tz, monthData, selectedDate, loadDay]);

  useEffect(() => {
    if (!monthData || !monthData.days.some(day => day.analysisState === 'unscanned')) return;
    const key = `${monthData.year}-${String(monthData.month).padStart(2, '0')}`;
    if (ensuredMonthsRef.current.has(key)) return;
    ensuredMonthsRef.current.add(key);
    let active = true;
    void api.request<ClimateMonthEnsureResponse>('/api/climate-map/month/ensure', {
      method: 'POST',
      body: JSON.stringify({ year: monthData.year, month: monthData.month }),
    }).then(result => {
      if (active && (result.queuedDates.length > 0 || result.pendingDates.length > 0)) {
        resources(api).get<ClimateMonthResponse>(climateMonthPath(monthData.year, monthData.month, tz)).refresh();
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [api, tz, monthData]);

  const online = useEventsStream(api) === 'online';
  const hasPending = Boolean(monthData?.days.some(day => day.analysisState === 'pending'));
  useEffect(() => {
    if (!hasPending || online) return;
    let active = true;
    let inFlight = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopWait: (() => void) | undefined;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const isHidden = () => typeof document !== 'undefined' && document.hidden;
    const schedule = () => {
      clearTimer();
      if (!active || isHidden()) return;
      const delay = PENDING_POLL_DELAYS_MS[Math.min(attempt, PENDING_POLL_DELAYS_MS.length - 1)]!;
      attempt++;
      timer = setTimeout(() => {
        timer = undefined;
        if (!active || isHidden() || inFlight) return;
        trigger();
      }, delay);
    };
    const trigger = () => {
      if (!active || isHidden() || inFlight) return;
      inFlight = true;
      const res = resources(api).get<ClimateMonthResponse>(monthPath);
      res.refresh();
      stopWait?.();
      const finish = () => {
        stopWait?.();
        stopWait = undefined;
        inFlight = false;
        schedule();
      };
      stopWait = res.subscribe(() => {
        if (!res.getSnapshot().loading) finish();
      });
      if (!res.getSnapshot().loading) finish();
    };
    const onVisibility = () => {
      if (isHidden()) {
        clearTimer();
        return;
      }
      attempt = 0;
      if (!inFlight) trigger();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    schedule();
    return () => {
      active = false;
      clearTimer();
      stopWait?.();
      stopWait = undefined;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [api, online, hasPending, monthPath]);

  const cachedSelectedDay = selectedDate ? getDayCache(api).get(dayCacheKey(tz, selectedDate)) : undefined;
  const optimisticSelectedDay = useMemo(
    () => (selectedDate ? optimisticDayFromSummary(selectedDate, monthData ?? undefined, yearData ?? undefined) : null),
    [selectedDate, monthData, yearData],
  );
  const selectedDay = dayDetail?.api === api && dayDetail.tz === tz && dayDetail.date === selectedDate
    ? dayDetail.record
    : (cachedSelectedDay ?? optimisticSelectedDay);

  const notes: Record<string, string> = drafts.api === api ? drafts.notes : {};
  const noteKey = dayCacheKey(tz, selectedDate);
  const pendingNote = submittedNotes.pending.get(noteKey);
  const rejectedNote = submittedNotes.rejected.get(noteKey);
  const noteDraft = notes[selectedDate] ?? pendingNote?.ownerNote ?? rejectedNote?.ownerNote ?? selectedDay?.ownerNote ?? '';
  const noteError = rejectedNote && rejectedNote.ownerNote === noteDraft ? rejectedNote.message : '';
  const displayError = noteError || error || (resourceError !== undefined && !isAbortError(resourceError) ? errorMessage(resourceError) : '');
  const statusMessage = typeof statusNote === 'string' ? statusNote
    : !pendingNote && !rejectedNote && statusNote.date === selectedDate &&
      notes[selectedDate] === undefined && statusNote.ownerNote === selectedDay?.ownerNote
      ? moteText('手记已保存') : '';

  // Only an explicit calendar action should jump to the drawer header.
  const revealDrawer = () => {
    const node = drawer.current;
    if (node && node.ownerDocument.defaultView?.getComputedStyle(node).position === 'static') {
      node.scrollIntoView?.({ block: 'start', inline: 'nearest' });
    }
  };
  useLayoutEffect(() => {
    activeDate.current = selectedDate;
    setStatusNote(current => typeof current === 'string' ? current : '');
    if (revealOnSelection.current) {
      revealOnSelection.current = false;
      revealDrawer();
    }
  }, [selectedDate]);

  const selectDate = (date: string, reveal = true) => {
    if (date === selectedDate) {
      if (reveal) revealDrawer();
      return;
    }
    revealOnSelection.current = reveal;
    setEvidenceOpen(false);
    setSelectedDate(date);
  };

  useEffect(() => {
    if (!selectedDate) return;
    const cached = getDayCache(api).get(dayCacheKey(tz, selectedDate));
    if (cached) {
      dayReqRef.current++;
      setDayDetail({ api, tz, date: selectedDate, record: cached });
      setDayLoadState({ api, tz, date: selectedDate, status: 'loaded' });
      return;
    }
    const controller = new AbortController();
    setEvidenceOpen(false);
    loadDay(selectedDate, { signal: controller.signal }).catch(err => {
      if (!controller.signal.aborted && !isAbortError(err)) {
        setDayLoadState({ api, tz, date: selectedDate, status: 'error' });
      }
    });
    return () => { controller.abort(); };
  }, [api, tz, selectedDate, loadDay]);

  const refreshViews = useCallback(async (targetDate: string | undefined, signal: AbortSignal) => {
    invalidatePeriods(api);
    if (targetDate && targetDate === activeDate.current) {
      return loadDay(targetDate, { force: true, signal: requestSignal(signal) }).catch(() => null);
    }
  }, [api, loadDay]);

  useLayoutEffect(() => {
    const page = {
      timeZone: tz,
      sync(saved?: ClimateDayRecord) {
        setNoteSnapshot({ api, pending: new Map(noteScope.pending), rejected: new Map(noteScope.rejected) });
        if (saved && saved.date === activeDate.current) setStatusNote({ date: saved.date, ownerNote: saved.ownerNote });
      },
      async refresh(record: ClimateDayRecord, signal: AbortSignal) {
        if (record.date === activeDate.current) {
          dayReqRef.current++;
          setDayDetail({ api, tz, date: record.date, record });
        }
        return (await refreshViews(record.date, signal)) ?? record;
      },
    };
    noteScope.page = page;
    page.sync();
    return () => {
      if (noteScope.page !== page) return;
      noteScope.page = undefined;
      if (!noteScope.owner) noteScope.pending.clear();
    };
  }, [api, tz, noteScope, refreshViews]);

  const patchDay = useCallback(async (date: string, change: ClimateDayPatch | 'confirm', feedback?: string): Promise<boolean> => {
    const { signal } = saveScope.current!;
    const selection = activeDate.current;
    setSavingOther(true);
    setError('');
    setStatusNote('');
    try {
      await writeDay(api, tz, date, change, signal);
      if (signal.aborted) return false;
      if (feedback && selection === activeDate.current) setStatusNote(feedback);
      return true;
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
      return false;
    } finally {
      if (!signal.aborted) setSavingOther(false);
    }
  }, [api, tz]);

  // Keep the latest explicit submission for each day, separate from editable
  // drafts. A submission stays pending through both the PUT and its detail read.
  const submitNote = async (date: string, value: string) => {
    const viewSignal = saveScope.current?.signal;
    if (!noteScope.page || !viewSignal || viewSignal.aborted) return;
    const { owner, pending, rejected } = noteScope;
    const signal = owner?.signal ?? viewSignal;
    const current = () => !signal.aborted && (!owner || owner.current());
    const key = dayCacheKey(tz, date);
    if (!current() || savingOther || pending.get(key)?.ownerNote === value) return;
    const running = pending.size > 0;
    pending.set(key, { date, timeZone: tz, ownerNote: value });
    rejected.delete(key);
    noteScope.page.sync();
    setError('');
    setStatusNote('');
    // The submission now supplies the field value. Subsequent typing stays
    // local and always takes precedence over a late acknowledgement.
    setDrafts(draft => {
      if (draft.api !== api || draft.notes[date] !== value) return draft;
      const remaining = { ...draft.notes };
      delete remaining[date];
      return { api, notes: remaining };
    });
    if (running) return;

    while (pending.size && current()) {
      const [dayKey, submission] = pending.entries().next().value!;
      const { date: day, timeZone, ownerNote } = submission;
      let updated: ClimateDayRecord | undefined;
      let message = '';
      try {
        updated = await writeDay(api, timeZone, day, { ownerNote }, signal, current);
      } catch (err) {
        message = errorMessage(err);
      }
      if (!current()) return;
      if (pending.get(dayKey) !== submission) continue;
      pending.delete(dayKey);
      // The server trims notes. Keep the draft if a refresh still shows an older revision.
      const saved = updated && updated.ownerNote.trim() === ownerNote.trim();
      if (!saved) rejected.set(dayKey, { ownerNote, message });
      const page = noteScope.page;
      if (page) page.sync(saved && page.timeZone === timeZone ? updated : undefined);
    }
  };

  const runAnalyze = useCallback(async (body: { date?: string; year?: number; month?: number; force?: boolean }) => {
    analyzeControllerRef.current?.abort();
    const controller = new AbortController();
    analyzeControllerRef.current = controller;
    setAnalyzing(true);
    setError('');
    setStatusNote('');
    try {
      const res = await api.request<ClimateAnalyzeResponse>('/api/climate-map/analyze', {
        method: 'POST',
        body: JSON.stringify({ ...body, timeZone: tz }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const cache = getDayCache(api);
      let targetDate = body.date;
      if (body.date) {
        cache.delete(dayCacheKey(tz, body.date));
      } else if (body.year && body.month) {
        const monthPrefix = `${body.year}-${String(body.month).padStart(2, '0')}-`;
        const prefix = dayCacheKey(tz, monthPrefix);
        for (const key of cache.keys()) {
          if (key.startsWith(prefix)) cache.delete(key);
        }
        if (activeDate.current.startsWith(monthPrefix)) targetDate = activeDate.current;
      }
      await refreshViews(targetDate, controller.signal);
      if (controller.signal.aborted) return;
      if (res.analyzed.length > 0) {
        setStatusNote(moteText('已更新 {0} 天气候切片', String(res.analyzed.length)));
      } else if (res.failed.length > 0) {
        setError(moteText('部分日期分析失败，重试。'));
      } else {
        setStatusNote(moteText('当前范围无需更新'));
      }
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) setError(errorMessage(err));
    } finally {
      if (analyzeControllerRef.current === controller) {
        analyzeControllerRef.current = null;
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    }
  }, [api, tz, refreshViews]);

  const saveSettings = useCallback(async (patch: Partial<ClimateMapSettings>) => {
    const { signal } = saveScope.current!;
    setSavingOther(true);
    setError('');
    try {
      await api.request<ClimateMapSettings>('/api/climate-map/settings', {
        method: 'PUT',
        body: JSON.stringify(patch),
        signal: requestSignal(signal),
      });
      if (signal.aborted) return;
      getDayCache(api).clear();
      resources(api).invalidate(key => key === '/api/climate-map/settings');
      await refreshViews(selectedDate, signal);
    } catch (err) {
      if (!signal.aborted) setError(errorMessage(err));
    } finally {
      if (!signal.aborted) setSavingOther(false);
    }
  }, [api, refreshViews, selectedDate]);

  const stepMonth = (delta: number) => {
    const dt = new Date(Date.UTC(year, month - 1 + delta, 1));
    setYear(dt.getUTCFullYear());
    setMonth(dt.getUTCMonth() + 1);
  };

  const todayKey = monthData?.today ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const todayRecord = monthData?.days.find(d => d.date === todayKey) ?? selectedDay;

  const evidenceLoading = Boolean(
    selectedDay
    && selectedDay.date <= todayKey
    && !cachedSelectedDay
    && !(dayLoadState?.api === api && dayLoadState.tz === tz && dayLoadState.date === selectedDay.date && dayLoadState.status !== 'loading'),
  );

  const renderDrawer = () => {
    if (!selectedDay) {
      return <aside ref={drawer} className="cm-drawer"><div className="cm-tile-muted">{moteText('选择一天查看详情')}</div></aside>;
    }
    const isFuture = selectedDay.date > todayKey;
    const wd = weekdays[weekdayIndexOf(selectedDay.date)] ?? '';
    const kw = selectedDay.keyword || weatherName(selectedDay.weather);
    const analysisState = selectedDay.analysisState;
    const stateTitle = analysisState === 'pending'
      ? moteText('整理中…')
      : analysisState === 'unscanned'
        ? moteText('待梳理')
        : analysisState === 'failed'
          ? moteText('整理失败')
          : `${weatherName(selectedDay.weather)} · ${kw}`;
    const stateDescription = analysisState === 'pending'
      ? moteText('整理中…')
      : analysisState === 'unscanned'
        ? moteText('待梳理 · {0} 条资料', String(selectedDay.evidenceCount))
        : analysisState === 'failed'
          ? moteText('整理失败，可重试')
          : weatherDescription(selectedDay.weather);
    const sourceText = analysisState === 'pending' || analysisState === 'unscanned'
      ? stateTitle
      : selectedDay.source === 'owner'
        ? moteText('已确认')
        : selectedDay.source === 'mixed'
          ? moteText('手记 + 感知')
          : selectedDay.source === 'inferred'
            ? moteText('Mote 感知')
            : moteText('静夜留白');

    if (isFuture) {
      return (
        <aside ref={drawer} className="cm-drawer">
          <div className="cm-drawer-hero">
            <div>
              <div className="cm-drawer-date">{selectedDay.date}</div>
              <div className="cm-drawer-sub">{wd}</div>
              <div className="cm-drawer-weather">{moteText('尚未到来')}</div>
            </div>
            <WeatherGlyph weather="blank" size={44} />
          </div>
          <p className="cm-tile-muted">{moteText('这一天尚未到来。')}</p>
        </aside>
      );
    }

    return (
      <aside ref={drawer} className="cm-drawer" aria-label={moteText('当日观测单')}>
        <div
          className="cm-drawer-hero"
          style={{
            background: selectedDay.weather === 'blank'
              ? 'var(--mote-surface-sunken)'
              : `linear-gradient(150deg, color-mix(in srgb, var(--cm-w-${selectedDay.weather}) 20%, var(--mote-surface)), color-mix(in srgb, var(--cm-w2-${selectedDay.weather}) 8%, var(--mote-surface)))`,
          }}
        >
          <div>
            <div className="cm-drawer-date">{selectedDay.date}</div>
            <div className="cm-drawer-sub">{wd}</div>
            <div className="cm-drawer-weather" style={{ color: selectedDay.weather === 'blank' ? 'var(--mote-muted)' : `var(--cm-w-${selectedDay.weather})` }}>
              {stateTitle}
            </div>
            <div className="cm-drawer-sub">{stateDescription}</div>
          </div>
          <WeatherGlyph weather={selectedDay.weather} size={46} />
        </div>

        <div className="cm-drawer-prov">
          <span>{sourceText}</span>
          <div className="cm-actions">
            {selectedDay.source === 'inferred' && (
              <button type="button" className="cm-btn primary" disabled={saving}
                onClick={() => void patchDay(selectedDay.date, 'confirm', moteText('已确认当日状态'))}>
                {moteText('确认')}
              </button>
            )}
            {selectedDay.evidenceCount > 0 && monthData?.modelConfigured && (
              <button
                type="button"
                className="cm-btn"
                disabled={analyzing}
                onClick={() => void runAnalyze({ date: selectedDay.date, force: true })}
              >
                <Sparkles size={13} aria-hidden="true" />
                {analysisState === 'failed' ? moteText('重试') : selectedDay.weather === 'blank' ? moteText('立即分析') : moteText('重新分析')}
              </button>
            )}
          </div>
        </div>

        {selectedDay.summary && <p className="cm-drawer-summary">{selectedDay.summary}</p>}
        {selectedDay.highlight && <div className="cm-highlight-chip">✦ {selectedDay.highlight}</div>}

        <div className="cm-field">
          <span className="cm-field-label">{moteText('个人手记')}</span>
          <div className="cm-field-row">
            <input
              ref={watchNoteInput}
              type="text"
              className="cm-input"
              value={noteDraft}
              readOnly={savingOther}
              placeholder={moteText('记一句这天的感受')}
              onChange={event => {
                const value = event.target.value;
                setDrafts(current => ({ api, notes: { ...(current.api === api ? current.notes : {}), [selectedDay.date]: value } }));
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {
                  void submitNote(selectedDay.date, noteDraft);
                }
              }}
            />
            <button
              type="button"
              className="cm-btn"
              disabled={savingOther || pendingNote?.ownerNote === noteDraft}
              onClick={() => void submitNote(selectedDay.date, noteDraft)}
            >
              {moteText('保存')}
            </button>
          </div>
        </div>

        {selectedDay.weather !== 'blank' && (
          <div className="cm-card cm-field">
            <div className="cm-field-label">
              <span>{moteText('晴朗能量')}</span>
              <strong>{selectedDay.energy ?? 0} / 100</strong>
            </div>
            <input
              type="range"
              className="cm-range"
              disabled={saving}
              min={10}
              max={100}
              value={selectedDay.energy ?? 60}
              onChange={event => {
                const value = Number(event.target.value);
                setDayDetail({ api, tz, date: selectedDay.date, record: { ...selectedDay, energy: value } });
              }}
              onPointerUp={event => void patchDay(selectedDay.date, { energy: Number(event.currentTarget.value) })}
            />
            <div className="cm-field-label">
              <span>{moteText('日程气压')}</span>
              <strong>{selectedDay.pressure !== null ? `${selectedDay.pressure}%` : '--'}</strong>
            </div>
            <MixBar mix={selectedDay.activityMix} tall />
          </div>
        )}

        <div className="cm-field">
          <div className="cm-field-label">
            <span>{moteText('校准天象')}</span>
            {selectedDay.weather !== 'blank' && (
              <button
                type="button"
                className="text-button"
                disabled={saving}
                onClick={() => void patchDay(selectedDay.date, { weather: 'blank' }, moteText('已改为静夜'))}
              >
                {moteText('改为静夜')}
              </button>
            )}
          </div>
          <div className="cm-weather-picker">
            {ACTIVE_WEATHERS.map(w => (
              <button
                key={w}
                type="button"
                disabled={saving}
                className={`cm-weather-opt${selectedDay.weather === w ? ' active' : ''}`}
                style={{ ['--cm-opt-color' as string]: `var(--cm-w-${w})` }}
                onClick={() => void patchDay(selectedDay.date, { weather: w }, moteText('状态已更新'))}
              >
                {weatherName(w)} · {weatherMood(w)}
              </button>
            ))}
          </div>
        </div>

        {selectedDay.activities.length > 0 && (
          <div className="cm-field">
            <span className="cm-field-label">{moteText('当日事项')}</span>
            <ul className="cm-list">
              {selectedDay.activities.map((act, idx) => (
                <li key={`${act.time}-${idx}`} className="cm-act-item">
                  <span className="cm-act-time">{act.time || '--:--'}</span>
                  <span className="cm-act-dot" style={{ background: `var(--cm-c-${act.category})` }} />
                  <span>{act.title}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div>
          <button type="button" className="cm-ev-btn" onClick={() => setEvidenceOpen(open => !open)}>
            <span>
              {!evidenceLoading && selectedDay.evidenceCount > selectedDay.evidence.length
                ? moteText('原始依据（显示 {0} / 共 {1}）', String(selectedDay.evidence.length), String(selectedDay.evidenceCount))
                : moteText('原始依据（{0}）', String(selectedDay.evidenceCount))}
              {evidenceLoading && (
                <span data-climate-evidence-loading="true" style={{ marginInlineStart: 8 }}>
                  <LoadingText label={moteText('正在加载…')} />
                </span>
              )}
            </span>
            <span>{evidenceOpen ? '▲' : '▼'}</span>
          </button>
          {evidenceOpen && (
            <div className="cm-list">
              {evidenceLoading ? (
                <div className="cm-tile-muted" data-climate-evidence-loading="true">
                  <LoadingText label={moteText('正在加载…')} />
                </div>
              ) : selectedDay.evidence.length === 0 ? (
                <div className="cm-tile-muted">{moteText('当日没有已授权资料。')}</div>
              ) : (
                <>
                  {selectedDay.evidence.map(ev => (
                    <button
                      key={ev.ref + ev.time}
                      type="button"
                      className="cm-ev-card"
                      onClick={() => {
                        if (ev.ref.startsWith('capture:') || ev.ref.startsWith('memory:')) onOpen(ev.ref);
                      }}
                    >
                      <div className="cm-ev-head">
                        <span>
                          {evidenceKindLabel(ev.kind)} · {ev.label}
                          {ev.timeBasis === 'unknown' && (
                            <span className="cm-tile-muted"> · {moteText('按添加日期')}</span>
                          )}
                          {ev.timeBasis === 'inferred' && (
                            <span className="cm-tile-muted"> · {moteText('推断日期')}</span>
                          )}
                        </span>
                        <span className="cm-tile-muted">{ev.time}</span>
                      </div>
                      <div className="cm-ev-excerpt">{ev.excerpt}</div>
                    </button>
                  ))}
                  {selectedDay.evidenceCount > selectedDay.evidence.length && (
                    <a
                      className="text-button"
                      href={`#/library?after=${encodeURIComponent(selectedDay.date)}&before=${encodeURIComponent(selectedDay.date)}`}
                    >
                      {moteText('在资料库查看全部')}
                    </a>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <button type="button" className="cm-btn" onClick={() => onPage('ask')}>
          <MessageCircle size={14} aria-hidden="true" />
          {moteText('去聊天聊聊')}
        </button>
      </aside>
    );
  };

  const renderMonthTab = () => {
    if (loading && !monthData) return <Loading />;
    if (!monthData) return null;
    const firstPad = monthData.days[0] ? weekdayIndexOf(monthData.days[0].date) : 0;

    return (
      <div className="cm-split">
        <div className="cm-main">
          <section className="cm-card cm-ribbon">
            <div className="cm-ribbon-head">
              <div className="cm-month-nav">
                <button type="button" className="cm-btn icon" aria-label={moteText('上个月')} onClick={() => stepMonth(-1)}>
                  <ChevronLeft size={16} />
                </button>
                <span className="cm-month-label">{year}-{String(month).padStart(2, '0')}</span>
                <button type="button" className="cm-btn icon" aria-label={moteText('下个月')} onClick={() => stepMonth(1)}>
                  <ChevronRight size={16} />
                </button>
                <button
                  type="button"
                  className="cm-btn"
                  onClick={() => {
                    setYear(now.getFullYear());
                    setMonth(now.getMonth() + 1);
                  }}
                >
                  {moteText('本月')}
                </button>
              </div>

              <div className="cm-actions">
                <div className="cm-segmented" role="tablist" aria-label={moteText('视图透镜')}>
                  <button type="button" role="tab" aria-selected={lens === 'weather'} className="cm-seg-btn" onClick={() => setLens('weather')}>
                    {moteText('天象')}
                  </button>
                  <button type="button" role="tab" aria-selected={lens === 'pressure'} className="cm-seg-btn" onClick={() => setLens('pressure')}>
                    {moteText('气压')}
                  </button>
                  <button type="button" role="tab" aria-selected={lens === 'activity'} className="cm-seg-btn" onClick={() => setLens('activity')}>
                    {moteText('事项')}
                  </button>
                </div>
                <button
                  type="button"
                  className="cm-btn"
                  disabled={analyzing || !monthData.modelConfigured}
                  title={monthData.modelConfigured ? '' : moteText('模型未配置，可先手动记录。')}
                  onClick={() => void runAnalyze({ year, month })}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  {analyzing ? moteText('分析中') : moteText('分析本月')}
                </button>
                {!monthData.modelConfigured && (
                  <a className="text-button" href="#/system/models">
                    {moteText('前往模型与服务配置')}
                  </a>
                )}
              </div>
            </div>

            <div className="cm-stats-line">
              <span>
                {moteText('已记录 {0} 天 · 静夜 {1} 天 · 晴朗 {2} 天 · 雷雨 {3} 天',
                  String(monthData.summary.recordedDays),
                  String(monthData.summary.blankDays),
                  String(monthData.summary.sunnyDays),
                  String(monthData.summary.stormDays),
                )}
              </span>
              <span>
                {monthData.summary.avgEnergy !== null ? moteText('均能 {0}', String(monthData.summary.avgEnergy)) : moteText('暂无均值')}
              </span>
            </div>

            <div className="cm-pill-row">
              <button
                type="button"
                className={`cm-pill${weatherFilter === null ? ' active' : ''}`}
                onClick={() => setWeatherFilter(null)}
              >
                {moteText('全部')}
              </button>
              {CLIMATE_WEATHERS.map(w => (
                <button
                  key={w}
                  type="button"
                  className={`cm-pill${weatherFilter === w ? ' active' : ''}`}
                  style={{ ['--cm-pill-color' as string]: `var(--cm-w-${w})` }}
                  onClick={() => setWeatherFilter(prev => (prev === w ? null : w))}
                >
                  <span className={`cm-pill-dot${w === 'blank' ? ' blank' : ''}`} />
                  <span>{weatherName(w)}</span>
                  <span>{monthData.summary.counts[w]}</span>
                </button>
              ))}
            </div>
          </section>

          <div className="cm-weekdays">
            {weekdays.map(label => <div key={label}>{label}</div>)}
          </div>

          <div className="cm-grid">
            {Array.from({ length: firstPad }, (_, idx) => <div key={`pad-${idx}`} aria-hidden="true" />)}
            {monthData.days.map(day => {
              const isFuture = day.date > monthData.today;
              const isSelected = day.date === selectedDate;
              const dimmed = Boolean(weatherFilter && day.weather !== weatherFilter && !isFuture);
              const dayNum = Number(day.date.slice(8));
              const isToday = day.date === monthData.today;
              const kw = day.keyword || weatherName(day.weather);
              const analysisState = day.analysisState ?? (day.weather !== 'blank' ? 'analyzed' : day.evidenceCount > 0 ? 'unscanned' : 'quiet');
              const isOrganizing = analysisState === 'pending' || analysisState === 'unscanned';
              const domCat = CAT_ORDER.reduce((best, cur) => (day.activityMix[cur] > day.activityMix[best] ? cur : best), 'create');

              return (
                <button
                  key={day.date}
                  type="button"
                  data-climate-day={day.date}
                  data-analysis-state={analysisState}
                  className={`cm-tile w-${day.weather} state-${analysisState}${day.weather === 'blank' ? ' blank' : ''}${isFuture ? ' future' : ''}${isSelected ? ' selected' : ''}${dimmed ? ' dimmed' : ''}`}
                  onClick={() => selectDate(day.date)}
                >
                  <div className="cm-tile-head">
                    <span className={`cm-day-num${isToday ? ' today' : ''}`}>{dayNum}</span>
                    <span className="cm-tile-marks">
                      {day.highlight && <span style={{ color: 'var(--cm-w-bright)' }}>✦</span>}
                      {isOrganizing && <span className="cm-analysis-dot" aria-hidden="true" />}
                      {!isFuture && day.weather !== 'blank' && (
                        <span
                          className={`cm-src-dot${day.source === 'inferred' ? ' inferred' : ''}`}
                          style={{ background: `var(--cm-w-${day.weather})` }}
                        />
                      )}
                    </span>
                  </div>

                  {isFuture ? (
                    <div className="cm-tile-muted">{moteText('未至')}</div>
                  ) : day.weather === 'blank' ? (
                    <div>
                      <div className="cm-tile-mid">
                        {isOrganizing ? <span className="cm-analysis-dot large" aria-hidden="true" /> : <WeatherGlyph weather="blank" size={22} />}
                        <span className="cm-tile-muted">
                          {analysisState === 'pending'
                            ? moteText('整理中…')
                            : analysisState === 'unscanned'
                              ? moteText('待梳理 · {0} 条资料', String(day.evidenceCount))
                              : analysisState === 'failed'
                                ? moteText('整理失败')
                                : moteText('静夜')}
                        </span>
                      </div>
                    </div>
                  ) : lens === 'weather' ? (
                    <>
                      <div className="cm-tile-mid">
                        <WeatherGlyph weather={day.weather} size={24} />
                        <span className="cm-tile-kw">{kw}</span>
                      </div>
                      <MixBar mix={day.activityMix} />
                    </>
                  ) : lens === 'pressure' ? (
                    <div>
                      <div className="cm-tile-metric">{day.pressure !== null ? `${day.pressure}%` : '--'}</div>
                      <div className="cm-tile-muted">{moteText('气压')}</div>
                    </div>
                  ) : (
                    <div>
                      <div className="cm-tile-kw" style={{ color: `var(--cm-c-${domCat})` }}>
                        {activityCategoryLabel(domCat)}
                      </div>
                      <MixBar mix={day.activityMix} tall />
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          <div className="cm-legend">
            <div className="cm-legend-group">
              {CAT_ORDER.map(cat => (
                <span key={cat} className="cm-legend-item">
                  <span className="cm-swatch" style={{ background: `var(--cm-c-${cat})` }} />
                  {activityCategoryLabel(cat)}
                </span>
              ))}
            </div>
            <div className="cm-legend-group">
              <span>● {moteText('已确认')}</span>
              <span>◌ {moteText('Mote 感知')}</span>
              <span>✦ {moteText('高光')}</span>
            </div>
          </div>
        </div>

        {renderDrawer()}
      </div>
    );
  };

  const renderYearTab = () => {
    if (!yearData) return <Loading />;
    const byMonth = Array.from({ length: 12 }, (_, mIdx) => {
      const prefix = `${yearData.year}-${String(mIdx + 1).padStart(2, '0')}-`;
      return yearData.days.filter(d => d.date.startsWith(prefix));
    });

    const firstPad = yearData.days[0] ? weekdayIndexOf(yearData.days[0].date) : 0;
    const heatSlots: Array<(typeof yearData.days)[number] | null> = [...Array(firstPad).fill(null), ...yearData.days];
    const weeks: typeof heatSlots[] = [];
    for (let i = 0; i < heatSlots.length; i += 7) weeks.push(heatSlots.slice(i, i + 7));

    const quarters = [
      { label: moteText('第一季度'), months: [0, 1, 2] },
      { label: moteText('第二季度'), months: [3, 4, 5] },
      { label: moteText('第三季度'), months: [6, 7, 8] },
      { label: moteText('第四季度'), months: [9, 10, 11] },
    ];

    return (
      <div className="cm-split">
        <div className="cm-main">
          <section className="cm-card cm-ribbon">
            <div className="cm-ribbon-head">
              <div className="cm-month-nav">
                <button type="button" className="cm-btn icon" aria-label={moteText('上一年')} onClick={() => setYear(y => y - 1)}>
                  <ChevronLeft size={16} />
                </button>
                <span className="cm-month-label">{yearData.year}</span>
                <button type="button" className="cm-btn icon" aria-label={moteText('下一年')} onClick={() => setYear(y => y + 1)}>
                  <ChevronRight size={16} />
                </button>
              </div>

              <div className="cm-actions">
                <div className="cm-segmented" role="tablist" aria-label={moteText('年度视图')}>
                  <button type="button" role="tab" aria-selected={yearMode === 'barcode'} className="cm-seg-btn" onClick={() => setYearMode('barcode')}>
                    {moteText('电影色带')}
                  </button>
                  <button type="button" role="tab" aria-selected={yearMode === 'heatmap'} className="cm-seg-btn" onClick={() => setYearMode('heatmap')}>
                    {moteText('52周热力')}
                  </button>
                  <button type="button" role="tab" aria-selected={yearMode === 'seasons'} className="cm-seg-btn" onClick={() => setYearMode('seasons')}>
                    {moteText('四季节律')}
                  </button>
                </div>
                <button type="button" className="cm-btn" onClick={() => setPostcardOpen(true)}>
                  <Download size={14} aria-hidden="true" />
                  {moteText('年度明信片')}
                </button>
              </div>
            </div>

            <div className="cm-pill-row">
              <button type="button" className={`cm-pill${yearFilter === null ? ' active' : ''}`} onClick={() => setYearFilter(null)}>
                {moteText('全年')}
              </button>
              {ACTIVE_WEATHERS.map(w => (
                <button
                  key={w}
                  type="button"
                  className={`cm-pill${yearFilter === w ? ' active' : ''}`}
                  style={{ ['--cm-pill-color' as string]: `var(--cm-w-${w})` }}
                  onClick={() => setYearFilter(prev => (prev === w ? null : w))}
                >
                  <span className="cm-pill-dot" />
                  <span>{weatherName(w)}</span>
                  <span>{yearData.summary.counts[w]}</span>
                </button>
              ))}
            </div>
          </section>

          {yearMode === 'barcode' && (
            <div className="cm-card cm-barcode-wrap">
              <div className="cm-barcode-grid">
                {byMonth.map((mdays, idx) => (
                  <div key={idx} className="cm-barcode-col">
                    <button
                      type="button"
                      className="cm-barcode-mbtn"
                      onClick={() => {
                        setMonth(idx + 1);
                        setTab('month');
                      }}
                    >
                      {idx + 1}
                    </button>
                    <div className="cm-barcode-ribbon">
                      {mdays.map(d => {
                        const empty = d.date > yearData.today || d.weather === 'blank';
                        const dimmed = Boolean(yearFilter && d.weather !== yearFilter);
                        return (
                          <button
                            key={d.date}
                            type="button"
                            title={`${d.date} · ${weatherName(d.weather)}`}
                            className={`cm-barcode-sliver${empty ? ' empty' : ''}${dimmed ? ' dimmed' : ''}${d.date === selectedDate ? ' selected' : ''}`}
                            style={empty ? undefined : { background: `var(--cm-w-${d.weather})` }}
                            onClick={() => selectDate(d.date)}
                          />
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {yearMode === 'heatmap' && (
            <div className="cm-card cm-heatmap-wrap">
              <div className="cm-heatmap-inner">
                <div className="cm-heatmap-months">
                  {Array.from({ length: 12 }, (_, idx) => <span key={idx}>{idx + 1}</span>)}
                </div>
                <div className="cm-heatmap-body">
                  <div className="cm-heatmap-days">
                    <span>{weekdays[0]}</span><span>{weekdays[2]}</span><span>{weekdays[4]}</span><span>{weekdays[6]}</span>
                  </div>
                  <div className="cm-heatmap-weeks" style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }}>
                    {weeks.map((wk, wi) => (
                      <div key={wi} className="cm-heatmap-col">
                        {Array.from({ length: 7 }, (_, r) => {
                          const d = wk[r];
                          if (!d) return <div key={r} />;
                          const empty = d.date > yearData.today || d.weather === 'blank';
                          const dimmed = Boolean(yearFilter && d.weather !== yearFilter);
                          return (
                            <button
                              key={d.date}
                              type="button"
                              title={`${d.date} · ${weatherName(d.weather)}`}
                              className={`cm-heatmap-cell${empty ? ' empty' : ''}${dimmed ? ' dimmed' : ''}${d.date === selectedDate ? ' selected' : ''}`}
                              style={empty ? undefined : { background: `var(--cm-w-${d.weather})`, opacity: 0.52 + ((d.energy ?? 60) / 100) * 0.48 }}
                              onClick={() => selectDate(d.date)}
                            />
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {yearMode === 'seasons' && (
            <div className="cm-seasons-grid">
              {quarters.map(q => {
                const qDays = q.months.flatMap(mIdx => byMonth[mIdx] ?? []).filter(d => d.date <= yearData.today && d.weather !== 'blank');
                const counts: Record<ClimateWeather, number> = { flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 0 };
                let eSum = 0;
                let eCnt = 0;
                for (const d of qDays) {
                  counts[d.weather]++;
                  if (d.energy !== null) { eSum += d.energy; eCnt++; }
                }
                const sunny = counts.flow + counts.bright + counts.calm;
                const pct = qDays.length ? Math.round((sunny / qDays.length) * 100) : 0;
                return (
                  <div key={q.label} className="cm-card">
                    <div className="cm-field-label">
                      <strong>{q.label}</strong>
                      <span>{moteText('晴朗 {0}%', String(pct))} · {eCnt ? moteText('均能 {0}', String(Math.round(eSum / eCnt))) : '--'}</span>
                    </div>
                    <div className="cm-season-bar">
                      {ACTIVE_WEATHERS.map(w => {
                        const wPct = qDays.length ? (counts[w] / qDays.length) * 100 : 0;
                        return wPct > 0 ? <span key={w} style={{ width: `${wPct}%`, background: `var(--cm-w-${w})` }} /> : null;
                      })}
                    </div>
                    <div className="cm-pill-row">
                      {(['flow', 'bright', 'calm', 'tense'] as const).map(w => (
                        <span key={w} className="cm-tile-muted">
                          <strong style={{ color: `var(--cm-w-${w})` }}>{weatherName(w)}</strong> {counts[w]}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {renderDrawer()}
      </div>
    );
  };

  const renderWidgetsTab = () => {
    const days = monthData?.days ?? [];
    const todayW: ClimateWeather = todayRecord?.weather ?? 'blank';
    const recent7 = days.filter(d => d.date <= todayKey).slice(-7);
    const firstPad = days[0] ? weekdayIndexOf(days[0].date) : 0;

    return (
      <div className="cm-widgets-layout">
        <div className="cm-phone">
          <div className="cm-phone-top">
            <strong>{todayKey}</strong>
            <span>Mote</span>
          </div>
          <div className="cm-phone-body">
            <div className="cm-field-label">
              <strong>{moteText('单手速记')}</strong>
              <span>{weatherName(todayW)}</span>
            </div>
            <div className="cm-phone-mini-cal">
              {Array.from({ length: firstPad }, (_, i) => <div key={`p-${i}`} />)}
              {days.map(d => {
                const isFuture = d.date > todayKey;
                return (
                  <span
                    key={d.date}
                    className={`cm-phone-dot${d.date === todayKey ? ' today' : ''}`}
                    style={
                      isFuture || d.weather === 'blank'
                        ? { opacity: isFuture ? 0.35 : 0.65, border: '1px dashed var(--mote-border)' }
                        : { background: `color-mix(in srgb, var(--cm-w-${d.weather}) 30%, transparent)` }
                    }
                  >
                    {Number(d.date.slice(8))}
                  </span>
                );
              })}
            </div>

            <div className="cm-phone-stamps">
              {ACTIVE_WEATHERS.map(w => (
                <button
                  key={w}
                  type="button"
                  disabled={saving}
                  className={`cm-phone-stamp-btn${todayW === w ? ' active' : ''}`}
                  onClick={() => void patchDay(todayKey, { weather: w }, moteText('今日状态已更新'))}
                >
                  <WeatherGlyph weather={w} size={22} />
                  <span>{weatherName(w)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="cm-widget-grid">
          <div className="cm-widget-card" style={{ background: todayW === 'blank' ? 'var(--mote-surface)' : `linear-gradient(150deg, color-mix(in srgb, var(--cm-w-${todayW}) 20%, var(--mote-surface)), var(--mote-surface))` }}>
            <div className="cm-field-label">
              <span>2×2 · {moteText('今日天象')}</span>
              <span>{todayKey}</span>
            </div>
            <div className="cm-tile-mid">
              <WeatherGlyph weather={todayW} size={44} />
              <div>
                <div className="cm-drawer-weather" style={{ color: `var(--cm-w-${todayW})` }}>
                  {weatherName(todayW)} · {weatherMood(todayW)}
                </div>
                <div className="cm-drawer-sub">
                  {todayRecord?.energy !== null && todayRecord?.energy !== undefined
                    ? moteText('能量 {0}', String(todayRecord.energy))
                    : moteText('静夜留白')}
                </div>
              </div>
            </div>
            <div className="cm-tile-muted">{todayRecord?.summary || weatherDescription(todayW)}</div>
          </div>

          <div className="cm-widget-card">
            <div className="cm-field-label">
              <span>4×4 · {moteText('月度色阵')}</span>
              <span>{year}-{String(month).padStart(2, '0')}</span>
            </div>
            <div className="cm-mosaic">
              {days.map(d => (
                <div
                  key={d.date}
                  className="cm-mosaic-cell"
                  title={`${d.date} · ${weatherName(d.weather)}`}
                  style={
                    d.weather === 'blank' || d.date > todayKey
                      ? { border: '1px dashed var(--mote-border)', opacity: 0.45 }
                      : { background: `var(--cm-w-${d.weather})`, opacity: 0.48 + ((d.energy ?? 60) / 100) * 0.52 }
                  }
                />
              ))}
            </div>
            <div className="cm-tile-muted">{moteText('纯净月度色块挂件')}</div>
          </div>

          <div className="cm-widget-card cm-widget-wide">
            <div className="cm-field-label">
              <span>4×2 · {moteText('近七日晴雨带')}</span>
              <span>{recent7.length > 0 ? `${recent7[0]!.date.slice(5)} — ${recent7[recent7.length - 1]!.date.slice(5)}` : '--'}</span>
            </div>
            <div className="cm-week-strip">
              {recent7.map(d => (
                <div key={d.date} className={`cm-week-pill${d.date === todayKey ? ' today' : ''}`}>
                  <span className="cm-tile-muted">{d.date.slice(8)}</span>
                  <WeatherGlyph weather={d.weather} size={24} />
                  <span>{weatherName(d.weather)}</span>
                </div>
              ))}
            </div>
          </div>

          {yearData && (
            <div className="cm-widget-card cm-widget-wide">
              <div className="cm-field-label">
                <span>4×1 · {moteText('年度映画条')}</span>
                <span>{yearData.year}</span>
              </div>
              <div className="cm-year-bar">
                {yearData.days.filter((_, idx) => idx % 3 === 0).map(d => {
                  const empty = d.date > yearData.today || d.weather === 'blank';
                  return (
                    <span
                      key={d.date}
                      style={{
                        flex: 1,
                        background: empty ? 'var(--mote-hair)' : `var(--cm-w-${d.weather})`,
                        opacity: empty ? 0.3 : 0.9,
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderSettingsTab = () => {
    if (!settings) return <Loading />;
    const sourceRows: Array<{ key: keyof ClimateMapSettings['sources']; title: string; desc: string }> = [
      { key: 'notes', title: moteText('快速笔记'), desc: moteText('读取你的显式笔记与随记') },
      { key: 'chat', title: moteText('主对话记录'), desc: moteText('参考聊天中提到的当日状态') },
      { key: 'calendar', title: moteText('日历日程'), desc: moteText('用于估算每日会议密度与气压') },
      { key: 'recordings', title: moteText('录音与听记'), desc: moteText('提炼会议讨论事项') },
      { key: 'captures', title: moteText('屏幕与文件采集'), desc: moteText('识别深度专注与工作节奏') },
      { key: 'memories', title: moteText('长期记忆'), desc: moteText('读取已发布且当前有效的个人记忆条目') },
    ];

    return (
      <div className="cm-settings">
        <section className="cm-card">
          <div className="cm-setting-row">
            <div>
              <div className="cm-setting-title">{moteText('无资料日保留静夜')}</div>
              <div className="cm-setting-desc">{moteText('当日无记录时保持留白')}</div>
            </div>
            <input
              type="checkbox"
              checked={settings.honestBlank}
              disabled={saving}
              onChange={event => void saveSettings({ honestBlank: event.target.checked })}
            />
          </div>
          <div className="cm-setting-row">
            <div>
              <div className="cm-setting-title">{moteText('插件启停与侧栏固定')}</div>
              <div className="cm-setting-desc">{moteText('在插件与扩展中配置自动分析、回溯天数、模型与侧栏固定')}</div>
            </div>
            <a className="cm-btn" href={pageHash('skills')}>
              <Settings2 size={14} aria-hidden="true" />
              {moteText('插件与扩展')}
            </a>
          </div>
        </section>

        <section className="cm-card">
          <div className="cm-setting-title">{moteText('上下文读取范围')}</div>
          {sourceRows.map(row => (
            <label key={row.key} className="cm-setting-row">
              <div>
                <div className="cm-setting-title">{row.title}</div>
                <div className="cm-setting-desc">{row.desc}</div>
              </div>
              <input
                type="checkbox"
                checked={settings.sources[row.key]}
                disabled={saving}
                onChange={event => void saveSettings({
                  sources: { ...settings.sources, [row.key]: event.target.checked },
                })}
              />
            </label>
          ))}
        </section>
      </div>
    );
  };

  return (
    <div className="cm-root" data-plugin-page="climate-map">
      <style>{climateMapStyles}</style>
      <header className="cm-topbar">
        <div className="cm-topbar-left">
          <h1 className="cm-title">{moteText('气候地图')}</h1>
          <div className="cm-segmented" role="tablist" aria-label={moteText('气候地图视图')}>
            <button type="button" role="tab" aria-selected={tab === 'month'} className="cm-seg-btn" onClick={() => setTab('month')}>
              {moteText('月历')}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'year'} className="cm-seg-btn" onClick={() => setTab('year')}>
              {moteText('年度')}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'widgets'} className="cm-seg-btn" onClick={() => setTab('widgets')}>
              {moteText('小组件')}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'settings'} className="cm-seg-btn" onClick={() => setTab('settings')}>
              {moteText('设置')}
            </button>
          </div>
        </div>

        <div className="cm-actions">
          <button type="button" className="cm-btn primary" onClick={() => setStampOpen(open => !open)}>
            {stampOpen ? moteText('收起') : moteText('记录今日')}
          </button>
        </div>
      </header>

      {stampOpen && (
        <section className="cm-stamp-bar" aria-label={moteText('记录今日')}>
          <div className="cm-pill-row">
            {ACTIVE_WEATHERS.map(w => (
              <button
                key={w}
                type="button"
                className={`cm-pill${stampWeather === w ? ' active' : ''}`}
                style={{ ['--cm-pill-color' as string]: `var(--cm-w-${w})` }}
                onClick={() => setStampWeather(w)}
              >
                <span className="cm-pill-dot" />
                <span>{weatherName(w)} · {weatherMood(w)}</span>
              </button>
            ))}
          </div>
          <input
            type="text"
            className="cm-input"
            value={stampNote}
            placeholder={moteText('一句此刻感受（可选）')}
            onChange={event => setStampNote(event.target.value)}
          />
          <button
            type="button"
            className="cm-btn primary"
            disabled={saving}
            onClick={async () => {
              const ok = await patchDay(todayKey, {
                weather: stampWeather,
                ...(stampNote.trim() ? { ownerNote: stampNote.trim(), summary: stampNote.trim() } : {}),
              }, moteText('今日状态已更新'));
              if (ok) {
                setStampNote('');
                setStampOpen(false);
                if (activeDate.current === selectedDate) selectDate(todayKey, false);
              }
            }}
          >
            {moteText('写入')}
          </button>
        </section>
      )}

      {displayError && <p className="notice error" role="alert">{displayError}</p>}
      {statusMessage && !displayError && <div className="cm-status-msg" role="status">{statusMessage}</div>}

      <div className="cm-view">
        {tab === 'month' && renderMonthTab()}
        {tab === 'year' && renderYearTab()}
        {tab === 'widgets' && renderWidgetsTab()}
        {tab === 'settings' && renderSettingsTab()}
      </div>

      {postcardOpen && yearData && (
        <div className="cm-modal-backdrop" role="dialog" aria-modal="true" aria-label={moteText('年度明信片')} onClick={() => setPostcardOpen(false)}>
          <div ref={postcard} className="cm-modal" onClick={event => event.stopPropagation()}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setPostcardOpen(false);
              }
            }}>
            <div className="cm-ribbon-head">
              <strong>{moteText('{0} 年度气候明信片', String(yearData.year))}</strong>
              <button type="button" className="cm-btn" onClick={() => setPostcardOpen(false)}>
                {/* The shared English translation of 关闭 is the switch state “Off”. */}
                {getLocale() === 'zh-CN' ? moteText('关闭') : moteText('收起')}
              </button>
            </div>
            <div className="cm-postcard-frame">
              <div className="cm-ribbon-head">
                <div>
                  <div className="cm-tile-muted">MOTE · CLIMATE MAP</div>
                  <div className="cm-drawer-date">{moteText('{0} 年度气候', String(yearData.year))}</div>
                </div>
                <div className="cm-tile-muted">
                  {moteText('已记录 {0} 天 · 晴朗 {1} 天', String(yearData.summary.recordedDays), String(yearData.summary.sunnyDays))}
                </div>
              </div>
              <div className="cm-postcard-strip">
                {yearData.days.map(d => {
                  const empty = d.date > yearData.today || d.weather === 'blank';
                  return (
                    <span
                      key={d.date}
                      style={{
                        flex: 1,
                        background: empty ? 'var(--mote-hair)' : `var(--cm-w-${d.weather})`,
                        opacity: empty ? 0.3 : 0.9,
                      }}
                    />
                  );
                })}
              </div>
            </div>
            <div className="cm-actions">
              <button
                type="button"
                className="cm-btn primary"
                onClick={() => {
                  downloadPostcardPng(
                    yearData,
                    moteText('{0} 年度气候', String(yearData.year)),
                    moteText('已记录 {0} 天 · 晴朗 {1} 天', String(yearData.summary.recordedDays), String(yearData.summary.sunnyDays)),
                  );
                  setPostcardOpen(false);
                }}
              >
                <Download size={14} aria-hidden="true" />
                {moteText('保存图片')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const climateMapStyles = `
/* Scoped Climate Map styles built strictly on Mote design tokens */
.cm-root {
  --cm-w-flow: #7452bf;
  --cm-w2-flow: #5275c4;
  --cm-w-bright: #b57a25;
  --cm-w2-bright: #c46f43;
  --cm-w-calm: #337b53;
  --cm-w2-calm: #3e7f8c;
  --cm-w-steady: #4a6f88;
  --cm-w2-steady: #636f82;
  --cm-w-tense: #b84c42;
  --cm-w2-tense: #874f6b;
  --cm-w-drained: #6d5770;
  --cm-w2-drained: #5a6073;
  --cm-w-blank: #8a857e;
  --cm-w2-blank: #8a857e;

  --cm-c-create: #7252be;
  --cm-c-collab: #b37722;
  --cm-c-life: #327c52;
  --cm-c-chores: #5a6978;

  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: var(--mote-page-width, 1060px);
  width: 100%;
  overflow-wrap: anywhere;
  margin: 0 auto;
  color: var(--mote-ink);
}

:root[data-color-scheme="dark"] .cm-root {
  --cm-w-flow: #b7a1f0;
  --cm-w2-flow: #7a9ae8;
  --cm-w-bright: #e8bd7a;
  --cm-w2-bright: #df9770;
  --cm-w-calm: #86c9a2;
  --cm-w2-calm: #7fb7c2;
  --cm-w-steady: #94b3c8;
  --cm-w2-steady: #8e98ab;
  --cm-w-tense: #ea9890;
  --cm-w2-tense: #b67e99;
  --cm-w-drained: #af9bb2;
  --cm-w2-drained: #83899c;
  --cm-w-blank: #8a857e;
  --cm-w2-blank: #8a857e;

  --cm-c-create: #a990ec;
  --cm-c-collab: #e5b56c;
  --cm-c-life: #7cc59a;
  --cm-c-chores: #93a2b2;
}

.cm-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--mote-hair);
}

.cm-topbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

.cm-title {
  margin: 0;
  font-size: var(--mote-font-title, 24px);
  font-weight: var(--mote-weight-title, 600);
  letter-spacing: var(--mote-letter-title, -0.025em);
}

.cm-segmented {
  display: inline-flex;
  max-width: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--mote-border);
  border-radius: var(--mote-radius-segment, 10px);
  background: var(--mote-surface-sunken);
}

.cm-seg-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--mote-muted);
  font: 500 12px/1.3 var(--mote-font);
  padding: 5px 10px;
  border-radius: 7px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--mote-motion-feedback, 140ms) ease, color var(--mote-motion-feedback, 140ms) ease;
}

.cm-seg-btn:hover { color: var(--mote-ink); }
.cm-seg-btn[aria-selected="true"],
.cm-seg-btn.active {
  background: var(--mote-surface);
  color: var(--mote-ink);
  border-color: var(--mote-border);
  font-weight: 600;
}

.cm-actions {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.cm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: var(--mote-control-height, 32px);
  max-width: 100%;
  padding: 0 12px;
  border-radius: var(--mote-radius-control, 8px);
  border: 1px solid var(--mote-border);
  background: var(--mote-surface);
  color: var(--mote-ink);
  font: 500 13px/1 var(--mote-font);
  cursor: pointer;
  transition: border-color var(--mote-motion-feedback, 140ms) ease, background var(--mote-motion-feedback, 140ms) ease;
}
.cm-btn:hover:not(:disabled) { border-color: var(--mote-accent); }
.cm-btn:disabled { opacity: 0.5; cursor: default; }
.cm-btn.primary {
  background: var(--mote-primary-background);
  color: var(--mote-primary-ink);
  border-color: transparent;
}
.cm-btn.primary:hover:not(:disabled) { background: var(--mote-primary-hover); }
.cm-btn.icon { width: 30px; min-height: 30px; padding: 0; }

.cm-stamp-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--mote-border);
  border-radius: var(--mote-radius-container, 12px);
  background: var(--mote-surface);
}

.cm-pill-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.cm-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--mote-radius-pill, 999px);
  border: 1px solid var(--mote-border);
  background: var(--mote-surface);
  color: var(--mote-muted);
  font: 500 12px/1.3 var(--mote-font);
  cursor: pointer;
}
.cm-pill:hover { color: var(--mote-ink); }
.cm-pill.active {
  color: var(--mote-ink);
  border-color: var(--cm-pill-color, var(--mote-accent));
  background: color-mix(in srgb, var(--cm-pill-color, var(--mote-accent)) 16%, var(--mote-surface));
  font-weight: 600;
}
.cm-pill-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--cm-pill-color, var(--mote-muted));
}
.cm-pill-dot.blank {
  background: transparent;
  border: 1px dashed var(--mote-muted);
}

.cm-input {
  flex: 1 1 200px;
  min-width: 0;
  height: var(--mote-control-height, 32px);
  padding: 0 10px;
  border-radius: var(--mote-radius-control, 8px);
  border: 1px solid var(--mote-border);
  background: var(--mote-surface-sunken);
  color: var(--mote-ink);
  font: 400 13px/1.3 var(--mote-font);
}
.cm-input:focus { outline: 1px solid var(--mote-focus-ring); border-color: var(--mote-focus-ring); }
@media (pointer: coarse) {
  .cm-input { font-size: 16px; }
}

/* Measure the space left by the workspace and cutouts, keeping the fixed modal outside containment. */
.cm-view { container: climate / inline-size; }
.cm-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}

.cm-main {
  container: calendar / inline-size;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.cm-card {
  padding: 14px;
  border: 1px solid var(--mote-hair);
  border-radius: var(--mote-radius-container, 12px);
  background: var(--mote-surface);
}

.cm-ribbon {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cm-ribbon-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.cm-month-nav {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cm-month-label {
  font-size: 15px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.cm-stats-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--mote-muted);
  font-variant-numeric: tabular-nums;
}

.cm-weekdays {
  display: none;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 8px;
  font-size: 12px;
  color: var(--mote-muted);
  text-align: center;
}

.cm-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.cm-tile {
  position: relative;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 92px;
  padding: 8px 9px;
  border-radius: 11px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface);
  color: var(--mote-ink);
  text-align: left;
  cursor: pointer;
  transition: transform var(--mote-motion-feedback, 140ms) var(--mote-motion-settle, ease), border-color var(--mote-motion-feedback, 140ms) ease;
}
.cm-tile:hover { transform: translateY(-1px); border-color: var(--mote-border); }
.cm-tile.selected {
  border-color: var(--mote-accent);
  box-shadow: 0 0 0 1px var(--mote-accent);
}
.cm-tile.blank { border-style: dashed; background: transparent; }
.cm-tile.future { border-style: dashed; opacity: 0.45; background: transparent; }
.cm-tile.dimmed { opacity: 0.22; }

.cm-tile.w-flow { background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-flow) 18%, transparent), color-mix(in srgb, var(--cm-w2-flow) 7%, transparent) 72%, transparent); }
.cm-tile.w-bright { background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-bright) 18%, transparent), color-mix(in srgb, var(--cm-w2-bright) 7%, transparent) 72%, transparent); }
.cm-tile.w-calm { background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-calm) 18%, transparent), color-mix(in srgb, var(--cm-w2-calm) 7%, transparent) 72%, transparent); }
.cm-tile.w-steady { background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-steady) 16%, transparent), color-mix(in srgb, var(--cm-w2-steady) 6%, transparent) 72%, transparent); }
.cm-tile.w-tense { background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-tense) 18%, transparent), color-mix(in srgb, var(--cm-w2-tense) 7%, transparent) 72%, transparent); }
.cm-tile.w-drained { background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-drained) 17%, transparent), color-mix(in srgb, var(--cm-w2-drained) 7%, transparent) 72%, transparent); }

.cm-tile-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.cm-day-num { font-weight: 600; }
.cm-day-num.today {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--mote-accent);
  color: var(--mote-on-accent);
}
.cm-tile-marks { display: inline-flex; align-items: center; gap: 4px; }
.cm-src-dot { width: 6px; height: 6px; border-radius: 999px; }
.cm-src-dot.inferred { background: transparent !important; border: 1px dashed var(--mote-muted); }
.cm-analysis-dot {
  display: inline-block;
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--cm-w-steady);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--cm-w-steady) 12%, transparent);
  animation: cm-breathe 2.4s ease-in-out infinite;
}
.cm-analysis-dot.large { width: 10px; height: 10px; margin: 7px 6px; }
.cm-tile.state-pending,
.cm-tile.state-unscanned { border-style: solid; background: color-mix(in srgb, var(--cm-w-steady) 5%, transparent); }
.cm-tile.state-failed { border-color: color-mix(in srgb, var(--cm-w-tense) 45%, var(--mote-border)); }
@keyframes cm-breathe { 0%, 100% { opacity: 0.42; transform: scale(0.86); } 50% { opacity: 1; transform: scale(1); } }
@media (prefers-reduced-motion: reduce) { .cm-analysis-dot { animation: none; } }

.cm-tile-mid {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  margin: 4px 0;
}
.cm-tile-kw {
  font-size: 12px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.cm-tile-muted { font-size: 12px; color: var(--mote-muted); }
.cm-tile-metric { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }

.cm-mix {
  display: flex;
  gap: 1px;
  width: 100%;
  height: 5px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--mote-surface-sunken);
}
.cm-mix.tall { height: 8px; }
.cm-mix-empty {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: var(--mote-hair);
  opacity: 0.55;
}

.cm-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--mote-hair);
  font-size: 12px;
  color: var(--mote-muted);
}
.cm-legend-group { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.cm-legend-item { display: inline-flex; align-items: center; gap: 5px; }
.cm-swatch { width: 10px; height: 6px; border-radius: 999px; }

/* Drawer */
.cm-drawer {
  --drawer-top: calc(var(--plugin-top, env(safe-area-inset-top)) + 16px);
  scroll-margin-top: var(--drawer-top);
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border: 1px solid var(--mote-border);
  border-radius: var(--mote-radius-panel, 14px);
  background: var(--mote-surface);
}
.cm-drawer-hero {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px;
  border-radius: 12px;
  border: 1px solid var(--mote-hair);
}
.cm-drawer-date { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
.cm-drawer-sub { font-size: 12px; color: var(--mote-muted); margin-top: 2px; }
.cm-drawer-weather { font-size: 13px; font-weight: 600; margin-top: 6px; }
.cm-drawer-prov {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--mote-surface-sunken);
  border: 1px solid var(--mote-hair);
  font-size: 12px;
  color: var(--mote-muted);
}
.cm-drawer-summary { margin: 0; font-size: 13px; line-height: 1.6; }
.cm-highlight-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
  font-size: 12px;
}
.cm-field { display: flex; flex-direction: column; gap: 6px; }
.cm-field-label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--mote-muted);
}
.cm-field-row {
  display: flex;
  gap: 6px;
  scroll-margin-block: var(--plugin-top, env(safe-area-inset-top)) env(safe-area-inset-bottom);
}
.cm-field-row > .cm-btn { flex: none; white-space: nowrap; }
@media (pointer: coarse), (max-width: 760px) {
  .cm-field-row > .cm-input:focus {
    min-height: min(var(--mote-control-height-mobile), var(--cm-note-space, 100dvh));
  }
}
.cm-weather-picker {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
.cm-weather-opt {
  padding: 6px 4px;
  border-radius: 8px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
  color: var(--mote-muted);
  font: 500 12px/1.2 var(--mote-font);
  cursor: pointer;
}
.cm-weather-opt.active {
  color: var(--mote-ink);
  border-color: var(--cm-opt-color, var(--mote-accent));
  background: color-mix(in srgb, var(--cm-opt-color, var(--mote-accent)) 18%, var(--mote-surface));
  font-weight: 600;
}
.cm-range { width: 100%; accent-color: var(--mote-accent); }
.cm-list { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
.cm-act-item { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; }
.cm-act-item span:last-child, .cm-ev-head span:first-child { min-width: 0; overflow-wrap: anywhere; }
.cm-act-time { color: var(--mote-muted); font-variant-numeric: tabular-nums; width: 38px; flex: none; }
.cm-act-dot { width: 7px; height: 7px; border-radius: 999px; margin-top: 5px; flex: none; }
.cm-ev-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 0;
  border: 0;
  background: transparent;
  color: var(--mote-muted);
  font: 500 12px/1.3 var(--mote-font);
  cursor: pointer;
}
.cm-ev-btn:hover { color: var(--mote-ink); }
.cm-ev-card {
  width: 100%;
  white-space: normal;
  text-align: left;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
  color: var(--mote-ink);
  font: 400 12px/1.4 var(--mote-font);
  cursor: pointer;
}
.cm-ev-card:hover { border-color: var(--mote-accent); }
.cm-ev-head { display: flex; justify-content: space-between; gap: 8px; font-weight: 500; }
.cm-ev-head > .cm-tile-muted { flex: none; }
.cm-ev-excerpt { color: var(--mote-muted); margin-top: 2px; overflow-wrap: anywhere; }

/* Year 365 Views */
.cm-barcode-wrap { overflow-x: auto; }
.cm-barcode-grid {
  display: grid;
  grid-template-columns: repeat(12, minmax(42px, 1fr));
  gap: 8px;
  min-width: 560px;
}
.cm-barcode-col { display: flex; flex-direction: column; align-items: center; gap: 6px; }
.cm-barcode-mbtn {
  border: 0;
  background: transparent;
  color: var(--mote-ink);
  font: 600 12px/1 var(--mote-font);
  cursor: pointer;
}
.cm-barcode-mbtn:hover { color: var(--mote-accent); }
.cm-barcode-ribbon {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
}
.cm-barcode-sliver {
  width: 100%;
  height: 10px;
  padding: 0;
  border: 0;
  border-radius: 2px;
  cursor: pointer;
}
.cm-barcode-sliver.empty {
  background: transparent !important;
  border: 1px dashed var(--mote-border);
  opacity: 0.35;
}
.cm-barcode-sliver.dimmed { opacity: 0.14; }
.cm-barcode-sliver.selected { outline: 2px solid var(--mote-ink); position: relative; z-index: 2; }

.cm-heatmap-wrap { overflow-x: auto; }
.cm-heatmap-inner { min-width: 660px; display: flex; flex-direction: column; gap: 8px; }
.cm-heatmap-months { display: flex; justify-content: space-between; padding-left: 24px; font-size: 12px; color: var(--mote-muted); }
.cm-heatmap-body { display: flex; gap: 6px; }
.cm-heatmap-days { display: flex; flex-direction: column; justify-content: space-between; font-size: 12px; color: var(--mote-muted); }
.cm-heatmap-weeks { flex: 1; display: grid; gap: 3px; }
.cm-heatmap-col { display: flex; flex-direction: column; gap: 3px; }
.cm-heatmap-cell {
  width: 100%;
  aspect-ratio: 1;
  padding: 0;
  border: 0;
  border-radius: 3px;
  cursor: pointer;
}
.cm-heatmap-cell.empty { background: transparent !important; border: 1px dashed var(--mote-border); opacity: 0.35; }
.cm-heatmap-cell.dimmed { opacity: 0.14; }
.cm-heatmap-cell.selected { outline: 2px solid var(--mote-ink); outline-offset: 1px; }

.cm-seasons-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.cm-season-bar { display: flex; gap: 1px; height: 14px; border-radius: 8px; overflow: hidden; background: var(--mote-surface-sunken); margin: 8px 0; }

/* Devices & Widgets (K) */
.cm-widgets-layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; align-items: start; }
.cm-phone {
  border: 2px solid var(--mote-border);
  border-radius: 26px;
  background: var(--mote-surface);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.cm-phone-top {
  display: flex;
  justify-content: space-between;
  padding: 10px 18px;
  font-size: 12px;
  color: var(--mote-muted);
  border-bottom: 1px solid var(--mote-hair);
}
.cm-phone-body { padding: 14px; display: flex; flex-direction: column; gap: 12px; }
.cm-phone-mini-cal {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 4px;
  padding: 10px;
  border-radius: 14px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
  text-align: center;
  font-size: 12px;
}
.cm-phone-dot {
  width: min(28px, 100%);
  aspect-ratio: 1;
  margin: 0 auto;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-variant-numeric: tabular-nums;
}
.cm-phone-dot.today { outline: 2px solid var(--mote-accent); font-weight: 700; }
.cm-phone-stamps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.cm-phone-stamp-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 8px 4px;
  border-radius: 10px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface);
  color: var(--mote-ink);
  font: 500 12px/1.2 var(--mote-font);
  cursor: pointer;
}
.cm-phone-stamp-btn.active { border-color: var(--mote-accent); background: var(--mote-tint); }

.cm-widget-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.cm-widget-card {
  padding: 16px;
  border-radius: 16px;
  border: 1px solid var(--mote-border);
  background: var(--mote-surface);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 10px;
  min-height: 158px;
}
.cm-widget-wide { grid-column: 1 / -1; min-height: auto; container: widget / inline-size; }
.cm-mosaic { display: grid; grid-template-columns: repeat(10, minmax(0, 1fr)); gap: 5px; }
.cm-mosaic-cell { aspect-ratio: 1; border-radius: 5px; }
.cm-week-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.cm-week-pill {
  padding: 8px 4px;
  border-radius: 12px;
  border: 1px solid var(--mote-hair);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  font-size: 12px;
}
.cm-week-pill.today { border-color: var(--mote-accent); }
.cm-year-bar {
  display: flex;
  gap: 1px;
  height: 28px;
  padding: 3px;
  border-radius: 8px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
  overflow: hidden;
}

/* Settings */
.cm-settings { max-width: 720px; display: flex; flex-direction: column; gap: 14px; }
.cm-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 0;
  border-bottom: 1px solid var(--mote-hair);
}
.cm-setting-row:last-child { border-bottom: 0; }
.cm-setting-title { font-size: 14px; font-weight: 500; }
.cm-setting-desc { font-size: 12px; color: var(--mote-muted); margin-top: 2px; }

/* Postcard modal */
.cm-modal-backdrop {
  position: fixed;
  inset: 0;
  height: 100dvh;
  z-index: 60;
  background: rgba(0, 0, 0, 0.56);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right))
    max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
}
.cm-modal {
  width: 100%;
  max-width: 660px;
  min-height: 0;
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  overscroll-behavior: contain;
  border-radius: 16px;
  border: 1px solid var(--mote-border);
  background: var(--mote-surface);
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.cm-modal > * { flex: none; }
.cm-modal > .cm-ribbon-head { flex-wrap: nowrap; }
.cm-modal > .cm-ribbon-head button { flex: none; }
.cm-postcard-frame {
  container: postcard / inline-size;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--mote-border);
  background: linear-gradient(150deg, color-mix(in srgb, var(--cm-w-flow) 14%, var(--mote-surface)), color-mix(in srgb, var(--cm-w-bright) 8%, var(--mote-surface)) 55%, color-mix(in srgb, var(--cm-w-calm) 11%, var(--mote-surface)));
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.cm-postcard-strip {
  display: grid;
  grid-auto-flow: column;
  grid-template-rows: repeat(7, minmax(0, 1fr));
  grid-auto-columns: minmax(0, 1fr);
  gap: 1px;
  height: 92px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid var(--mote-border);
  background: var(--mote-surface);
}

.cm-status-msg {
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--mote-hair);
  background: var(--mote-surface-sunken);
  font-size: 12px;
  color: var(--mote-muted);
}

@container climate (min-width: 800px) {
  .cm-split { grid-template-columns: minmax(0, 1fr) clamp(280px, 32%, 320px); }
  .cm-drawer { position: sticky; top: var(--drawer-top); }
  .cm-widgets-layout { grid-template-columns: clamp(280px, 34%, 340px) minmax(0, 1fr); }
}
@container climate (min-width: 540px) {
  .cm-widget-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container calendar (min-width: 490px) {
  .cm-weekdays { display: grid; }
  .cm-grid { grid-template-columns: repeat(7, minmax(0, 1fr)); }
  .cm-seasons-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container calendar (max-width: 600px) {
  .cm-grid, .cm-weekdays { gap: 5px; }
  .cm-tile { padding-inline: 5px; }
  .cm-tile .cm-tile-mid { flex-wrap: wrap; }
}
@container widget (min-width: 420px) {
  .cm-week-strip { grid-template-columns: repeat(7, minmax(0, 1fr)); }
}
@container widget (min-width: 300px) {
  .cm-week-strip:lang(zh) { grid-template-columns: repeat(7, minmax(0, 1fr)); }
}
@container widget (max-width: 252px) {
  .cm-year-bar { gap: 0; }
}
/* Leave a full pixel per day. Smaller cards flow in chronological weeks. */
@container postcard (min-width: 376px) {
  .cm-postcard-strip { display: flex; gap: 0; }
}

`;
