import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {pageHash, type ConversationTaskStatus, type OwnerQuestion} from '@mote/shared';
import {moteText} from '@mote/shared/i18n';
import {ApiError, type Answer, type Api, type Device} from '../../api';
import {Loading, LoadingText} from '../../Loading';
import {FeaturePanels} from '../../features/runtime';
import {useOriginalReference} from '../../ask-original-reference';
import {readOwnerQuestion} from '../../owner-question-route';
import {resources} from '../../resource-cache';
import {useHashChoice} from '../../useHashChoice';
import {useOperationUpdates} from '../../useOperationUpdates';
import {operationFeed} from '../work/operation-feed';
import {useResource} from '../../useResource';
import {ConversationDialog} from './ConversationTurnDetails';
import {ConversationSourceScope, type SourceScopeChoice} from './ConversationSourceScope';
import {ChatComposer, createChatDraft} from './ChatComposer';
import {ChatAboutReference,ChatAboutTag,readChatAbout,useChatAbout,verifyChatAbout} from './ChatAbout';
import {ChatRevisionChanged, ChatSearch, chatPath, chatRevoked, mergeChatPages, readChatPage, samePage,
  type ChatPage, type ChatScope, type ChatTurn} from './ChatHistory';
import {ChatMessage} from './ChatMessage';
import {ConversationTasks} from './ConversationTasks';
import {chatTabs, hydrateChatScope, persistChatTab, unsentDrafts} from './chat-drafts';
import {useChatAttachments} from './chat-attachments';
import {OnboardingChatProgress} from '../sources/OnboardingScan';
import {admitConversationMessage, definiteAdmissionFailure, pendingMessageStatus, readConversationMessage,
  type ConversationMessage, type ConversationMessageInput, type ConversationMessageScope} from './conversation-messages';
import {readOriginTurn} from './conversation-origin';
import {queryRecovery, type OwnedQuery} from './query-recovery';
import {openQueryRunStream} from './query-stream';
import type {AskController} from './controller';

function admissionScope(scope: ChatScope | undefined, choice: SourceScopeChoice | undefined): ConversationMessageScope {
  const range = {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(scope?.after ? {after: scope.after} : {}),
    ...(scope?.before ? {before: scope.before} : {}),
    ...(scope?.deviceId ? {deviceId: scope.deviceId} : {}),
  };
  if (choice) return {...range, ...choice};
  if (scope?.kind === 'selection' || scope?.evidenceIds !== undefined || scope?.sourceIds !== undefined) {
    return {kind: 'selection', ...range,
      ...(scope.evidenceIds !== undefined ? {evidenceIds: scope.evidenceIds} : {}),
      ...(scope.sourceIds !== undefined ? {sourceIds: scope.sourceIds} : {})};
  }
  return {kind: 'all', ...range};
}

const sessions = new WeakMap<Api, number>();
let nextSession = 0;
type Props = {
  api: Api;
  configured: boolean;
  devices: Device[];
  renderAnswer: (answer: Answer, openReference: (ref: string) => void) => ReactNode;
  onOpen?: (ref: string) => void;
  onSettings?: () => void;
  onRefresh?: () => void;
  controller?: AskController;
};
const doNothing = () => {};
const noTasks: ConversationTaskStatus[] = [];
const COMPACT_EMBED_IME_MAX_HEIGHT = 220;
const readTurn = (hash: string) => new URLSearchParams(hash.split('?')[1]).get('turn');
const readConversation = (hash: string) => new URLSearchParams(hash.split('?')[1]).get('conversation');

export function Conversations({api, onOpen = doNothing, ...props}: Props) {
  const [ownerQuestion] = useHashChoice('question', readOwnerQuestion);
  if (ownerQuestion !== null) return <FeaturePanels api={api} onOpen={onOpen}
    unavailable={<p role="status">{moteText('专用视图暂不可用，查看资料库或重试。')}</p>}
    value={{kind: ownerQuestion ? 'mote.ask.question' : 'mote.ask.history', schemaVersion: 1, representation: 'standalone',
      ref: ownerQuestion, revision: '1', title: '', text: ''}}/>;
  if (!sessions.has(api)) sessions.set(api, ++nextSession);
  return <Chat key={sessions.get(api)} {...props} api={api} onOpen={onOpen}/>;
}

function Chat({api, configured, renderAnswer, onOpen, onSettings, onRefresh}: Omit<Props, 'onOpen'> & {onOpen: (ref: string) => void}) {
  hydrateChatScope(api);
  const main = useResource<{id: string}>(api, '/api/conversations/main');
  const path = main.data ? chatPath(main.data.id) : null;
  const detail = useResource<ChatPage>(api, path);
  const taskPath = path && detail.data?.id === main.data?.id ? path + '/assistant-tasks' : null;
  const [taskPollMs, setTaskPollMs] = useState(30_000);
  const tasks = useResource<{items: ConversationTaskStatus[]}>(api, taskPath, taskPollMs, detail.data?.revision);
  const taskItems = tasks.error === undefined && Array.isArray(tasks.data?.items) ? tasks.data.items : noTasks;
  const hasLiveTask = taskItems.some(item => item.task.state === 'running' || item.task.state === 'waiting');
  useEffect(() => { setTaskPollMs(hasLiveTask ? 3000 : 30_000); }, [hasLiveTask]);
  const footerTaskIds = useMemo(() => new Set(taskItems.map(item => item.task.id)), [taskItems]);
  const [supplement, setSupplement] = useState(() => chatTabs.get(api)?.supplement);
  const feedError = useOperationUpdates(api);
  const [revoked, setRevoked] = useState<{id: string; settled?: number}>();
  const head = detail.data && detail.data.id === main.data?.id && !(revoked && revoked.id === detail.data.id && detail.settled === revoked.settled) ? detail.data : undefined;
  const [older, setOlder] = useState<ChatPage>();
  const thread = head && older && samePage(head, older) ? mergeChatPages(older, head) : head;
  const [error, setError] = useState('');
  const [receiptError, setReceiptError] = useState<unknown>();
  const [unavailableReference, setUnavailableReference] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [cancelling, setCancelling] = useState<string>();
  const [streamTextByRunId, setStreamTextByRunId] = useState<Record<string, string>>({});
  const [model, setModel] = useState('');
  const [override, setOverride] = useState('');
  const [scopeChoice, setScopeChoice] = useState<SourceScopeChoice>();
  const [freshContext, setFreshContext] = useState(false);
  const [highlight, setHighlight] = useState<{id: string}>();
  const [routeTurn, setRouteTurn] = useHashChoice('turn', readTurn);
  const [routeConversation] = useHashChoice('conversation', readConversation);
  const [aboutValue, setAboutValue] = useHashChoice('about', readChatAbout);
  const [aboutVersion, setAboutVersion] = useState(0);
  const [questionNotice, setQuestionNotice] = useState('');
  const about = useChatAbout(api, aboutValue, aboutVersion);
  const latestAbout = useRef(aboutValue);
  latestAbout.current = aboutValue;
  const pendingAboutQuestion = !supplement && about?.status === 'ready' && about.ref.kind === 'question' && about.question &&
    (about.question.state === 'open' || about.question.state === 'deferred') ? about.question : undefined;
  const questionReplyOp = useRef<AbortController | undefined>(undefined);
  const pendingQuestionReply = useRef<{
    fingerprint: string;
    body: {requestId: string; expectedRevision: number; action: 'answer' | 'defer' | 'unknown'; answer?: string; choiceId?: string};
  } | undefined>(undefined);
  const target = highlight?.id ?? (routeConversation === main.data?.id ? routeTurn ?? undefined : undefined);
  const reference = useOriginalReference(api);
  const referenceKey = useRef(reference.key);
  const [draft] = useState(() => createChatDraft(unsentDrafts.get(api)?.question ?? '', question => {
    unsentDrafts.set(api, {question, attachments: unsentDrafts.get(api)?.attachments ?? []});
    persistChatTab(api);
  }));
  const files = useChatAttachments(api, setError);
  const operation = useRef<AbortController | undefined>(undefined);
  const olderRequest = useRef<AbortController | undefined>(undefined);
  const cancelRequest = useRef<AbortController | undefined>(undefined);
  const citeRequest = useRef<AbortController | undefined>(undefined);
  const viewport = useRef<HTMLDivElement>(null);
  const restorePosition = useRef(chatTabs.get(api)?.position);
  const scrollToBottom = useRef(restorePosition.current?.atEnd ?? true);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const growth = useRef<{height: number; top: number} | undefined>(undefined);
  const latest = useRef({head, thread});
  latest.current = {head, thread};

  const storedScope = freshContext ? undefined : head?.scope;
  const sourceScope = reference.scope ?? storedScope;
  const aboutScope = about?.status === 'ready' && about.sourceIds?.length
    ? {kind:'selection' as const, timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone, sourceIds:about.sourceIds}
    : undefined;
  // A current address reference owns the next range. It never inherits an older
  // turn's stored selection or a withdrawn reference's stale pin.
  const outgoingScope = aboutScope ?? (about ? admissionScope(undefined, {kind:'all'}) : admissionScope(sourceScope, scopeChoice));
  const aboutAnchor = about?.status === 'ready'
    ? about.anchorMaterialRef ? {anchorMaterialRef:about.anchorMaterialRef}
      : about.anchorEvidenceIds?.length ? {anchorEvidenceIds:about.anchorEvidenceIds}
      : undefined
    : undefined;
  const recovery = useSyncExternalStore(
    useCallback(listener => queryRecovery.subscribe(api, listener), [api]),
    useCallback(() => queryRecovery.get(api), [api]),
    useCallback(() => queryRecovery.get(api), [api]),
  );
  const retryable = recovery?.kind === 'owned' && recovery.conversationId === main.data?.id && recovery.unknown;
  const preparing = !head;
  const pending = thread?.turns.filter(turn => pendingMessageStatus(turn.status)) ?? [];
  const pendingKey = JSON.stringify(pending.map(({id, status, version}) => [id, status, version]));
  const streamingRunIds = pending
    .filter(turn => (turn.status === 'accepted' || turn.status === 'running') && Boolean(turn.runId) && !turn.steering && !turn.taskSteering && !turn.supplementTaskId)
    .map(turn => turn.runId!);
  const streamingRunKey = JSON.stringify(streamingRunIds);
  const streamTextSize = streamingRunIds.reduce((sum, runId) => sum + (streamTextByRunId[runId]?.length ?? 0), 0);
  const readError = main.error ?? detail.error ?? receiptError ?? feedError;
  const offline = readError instanceof TypeError;

  function selectSupplement(task: ConversationTaskStatus['task'] | undefined) {
    setSupplement(task);
    chatTabs.set(api, {...chatTabs.get(api), supplement: task});
    persistChatTab(api);
  }

  useEffect(() => () => {
    const active = questionReplyOp.current;
    if (!active) return;
    active.abort();
    if (operation.current === active) operation.current = undefined;
    questionReplyOp.current = undefined;
    setBusy(false);
  }, [aboutValue]);
  useEffect(() => () => {
    operation.current?.abort();
    questionReplyOp.current?.abort();
    const retained = queryRecovery.get(api);
    if (retained) queryRecovery.set(api, {...retained, unknown: true});
    clearTimeout(scrollTimer.current);
    persistChatTab(api);
  }, [api]);
  useEffect(() => {
    setCancelling(undefined);
    setReceiptError(undefined);
    setUnavailableReference(false);
    return () => {
      olderRequest.current?.abort();
      cancelRequest.current?.abort();
      citeRequest.current?.abort();
      olderRequest.current = undefined;
      cancelRequest.current = undefined;
      citeRequest.current = undefined;
    };
  }, [head?.id]);
  useEffect(() => {
    olderRequest.current?.abort();
    olderRequest.current = undefined;
    setLoadingOlder(false);
    setOlder(undefined);
  }, [head?.id, head?.revision]);
  useEffect(() => {
    if (reference.key !== referenceKey.current) {
      referenceKey.current = reference.key;
      queryRecovery.contextChanged(api);
      if (reference.key) setScopeChoice(undefined);
    }
  }, [api, reference.key]);
  useEffect(() => {
    function takeDraft() {
      const hash = window.location.hash;
      const [route, query] = hash.split('?');
      const params = new URLSearchParams(query);
      const incoming = params.get('questionDraft');
      if (incoming === null) return;
      files.clear();
      queryRecovery.contextChanged(api);
      if (!params.has('conversation')) {
        setFreshContext(true);
        setScopeChoice(undefined);
      }
      draft.set(incoming.slice(0, 8000));
      params.delete('questionDraft');
      window.history.replaceState(null, '', route + (params.size ? '?' + params : ''));
      window.dispatchEvent(new window.Event('mote:workspace-state'));
    }
    takeDraft();
    window.addEventListener('hashchange', takeDraft);
    return () => window.removeEventListener('hashchange', takeDraft);
  }, [api, draft]);

  useEffect(() => {
    if (!head?.id || pendingKey === '[]') return;
    const id = head.id;
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function schedule() {
      if (!document.hidden) timer = setTimeout(() => void poll(), 1200);
    }
    async function poll() {
      const controller = new AbortController();
      request = controller;
      try {
        let changed = false;
        for (const turn of latest.current.thread?.turns ?? []) {
          if (!pendingMessageStatus(turn.status)) continue;
          const actual = await readConversationMessage(api, id, turn.id, controller.signal);
          controller.signal.throwIfAborted();
          if (actual.id !== turn.id) throw new Error('Conversation receipt identity changed');
          changed ||= actual.status !== turn.status || turn.version !== undefined && actual.revision !== turn.version;
        }
        setReceiptError(undefined);
        if (changed) detail.refresh();
      } catch (reason) {
        if (!controller.signal.aborted) setReceiptError(reason);
      } finally {
        if (request === controller) request = undefined;
        if (!controller.signal.aborted) schedule();
      }
    }
    function stop() {
      clearTimeout(timer);
      request?.abort();
    }
    function visibility() {
      stop();
      if (!document.hidden) void poll();
    }
    schedule();
    document.addEventListener('visibilitychange', visibility);
    return () => {stop(); document.removeEventListener('visibilitychange', visibility);};
  }, [api, head?.id, pendingKey, detail.refresh]);

  useEffect(() => {
    const activeIds = JSON.parse(streamingRunKey) as string[];
    const activeSet = new Set(activeIds);
    setStreamTextByRunId(current => {
      const keys = Object.keys(current);
      if (keys.every(key => activeSet.has(key))) return current;
      const next: Record<string, string> = {};
      for (const key of keys) if (activeSet.has(key)) next[key] = current[key]!;
      return next;
    });
    if (!activeIds.length) return;
    let controller: AbortController | undefined;
    const connect = () => {
      controller?.abort();
      if (document.hidden) return;
      const currentController = new AbortController();
      controller = currentController;
      for (const runId of activeIds) {
        void openQueryRunStream(api, runId, {
          onSnapshot: snapshot => {
            if (!snapshot.text) return;
            setStreamTextByRunId(prev => ({...prev, [runId]: snapshot.text}));
          },
          onDelta: delta => {
            setStreamTextByRunId(prev => ({...prev, [runId]: (prev[runId] ?? '') + delta}));
          },
          onReset: () => {
            setStreamTextByRunId(prev => (prev[runId] ? {...prev, [runId]: ''} : prev));
          },
          onDone: () => {
            detail.refresh();
          },
        }, currentController.signal);
      }
    };
    const visibility = () => {
      if (document.hidden) controller?.abort();
      else connect();
    };
    connect();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      controller?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [api, streamingRunKey, detail.refresh]);

  useLayoutEffect(() => {
    const container = viewport.current;
    if (!container) return;
    const position = restorePosition.current;
    if (position && thread) {
      if (position.conversationId !== thread.id || position.atEnd || target) restorePosition.current = undefined;
      else {
        const turn = position.turnId && document.getElementById('conversation-turn-' + position.turnId);
        if (position.turnId && !turn) return;
        container.scrollTop = turn
          ? container.scrollTop + turn.getBoundingClientRect().top - container.getBoundingClientRect().top - (position.offset ?? 0)
          : position.top;
        restorePosition.current = undefined;
        return;
      }
    }
    if (growth.current) {
      const {height, top} = growth.current;
      growth.current = undefined;
      container.scrollTop = top + container.scrollHeight - height;
    } else if (!target && scrollToBottom.current) container.scrollTop = container.scrollHeight;
  }, [thread?.turns.length, target, streamTextSize]);

  useEffect(() => {
    const position = restorePosition.current;
    if (!position?.turnId || position.atEnd || position.conversationId !== head?.id || target ||
      thread?.turns.some(turn => turn.id === position.turnId)) return;
    const controller = new AbortController();
    void readChatPage(api, head, new URLSearchParams({anchor: position.turnId}), controller.signal).then(page => {
      if (samePage(latest.current.head, head)) setOlder(page);
    }).catch(() => {
      if (controller.signal.aborted) return;
      restorePosition.current = undefined;
      if (viewport.current) viewport.current.scrollTop = position.top;
    });
    return () => controller.abort();
  }, [api, head, target]);

  useEffect(() => {
    const container = viewport.current;
    if (!container?.firstElementChild || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      if (!target && scrollToBottom.current) container.scrollTop = container.scrollHeight;
    });
    observer.observe(container);
    observer.observe(container.firstElementChild);
    return () => observer.disconnect();
  }, [target]);

  useEffect(() => {
    const root = document.documentElement;
    if (!root.dataset.embed) return;
    const syncCompactIme = () => {
      const vv = window.visualViewport;
      const scale = vv?.scale ?? 1;
      const layoutHeight = window.innerHeight;
      const visualHeight = vv && vv.height > 0 && scale <= 1.05 ? vv.height : layoutHeight;
      const effectiveHeight = Math.min(layoutHeight, visualHeight);
      const compact = effectiveHeight > 0 && effectiveHeight <= COMPACT_EMBED_IME_MAX_HEIGHT;
      if (compact) {
        root.dataset.chatCompactIme = 'true';
        if (vv && vv.height > 0 && scale <= 1.05 && vv.height < layoutHeight - 1) {
          root.style.setProperty('--mote-chat-viewport-height', `${Math.round(vv.height)}px`);
        } else {
          root.style.removeProperty('--mote-chat-viewport-height');
        }
        const active = document.activeElement;
        if (scale <= 1.05 && active && typeof (active as Element).closest === 'function' && (active as Element).closest('.chat-composer-area') && (window.scrollY !== 0 || (vv?.offsetTop ?? 0) > 0)) {
          try { window.scrollTo(0, 0); } catch {}
        }
      } else {
        delete root.dataset.chatCompactIme;
        root.style.removeProperty('--mote-chat-viewport-height');
      }
    };
    syncCompactIme();
    const vv = window.visualViewport;
    window.addEventListener('resize', syncCompactIme);
    window.addEventListener('orientationchange', syncCompactIme);
    document.addEventListener('focusin', syncCompactIme);
    vv?.addEventListener('resize', syncCompactIme);
    return () => {
      window.removeEventListener('resize', syncCompactIme);
      window.removeEventListener('orientationchange', syncCompactIme);
      document.removeEventListener('focusin', syncCompactIme);
      vv?.removeEventListener('resize', syncCompactIme);
      delete root.dataset.chatCompactIme;
      root.style.removeProperty('--mote-chat-viewport-height');
    };
  }, []);

  useEffect(() => {
    if (!target) return;
    const element = document.getElementById('conversation-turn-' + target);
    if (!element) return;
    element.scrollIntoView?.({block: 'center'});
    element.focus({preventScroll: true});
  }, [target, highlight, thread?.turns.length]);

  useEffect(() => {
    if (!target || !head || thread?.turns.some(turn => turn.id === target) || !detail.data) return;
    const controller = new AbortController();
    void readChatPage(api, head, new URLSearchParams({anchor: target}), controller.signal).then(page => {
      if (samePage(latest.current.head, head)) setOlder(page);
    }).catch(reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof ChatRevisionChanged) invalidate(head);
      else setError(moteText('原始轮次暂不可读。'));
    });
    return () => controller.abort();
  }, [api, head, target]);

  function invalidate(page: ChatPage) {
    const resource = resources(api).get<ChatPage>(chatPath(page.id));
    setRevoked({id: page.id, settled: resource.getSnapshot().settled});
    setOlder(undefined);
    resource.refresh();
  }

  async function loadOlder() {
    if (!head || !thread?.nextCursor || olderRequest.current) return;
    const controller = new AbortController();
    olderRequest.current = controller;
    setLoadingOlder(true);
    setError('');
    try {
      const page = await readChatPage(api, head, new URLSearchParams({cursor: thread.nextCursor}), controller.signal);
      if (!samePage(latest.current.head, head)) return;
      scrollToBottom.current = false;
      if (viewport.current) growth.current = {height: viewport.current.scrollHeight, top: viewport.current.scrollTop};
      setOlder(mergeChatPages(page, thread));
    } catch (reason) {
      if (controller.signal.aborted || !samePage(latest.current.head, head)) return;
      if (reason instanceof ChatRevisionChanged || chatRevoked(reason)) invalidate(head);
      setError(moteText('读取失败'));
    } finally {
      if (olderRequest.current === controller) {
        olderRequest.current = undefined;
        setLoadingOlder(false);
      }
    }
  }

  async function openReference(ref: string, turn?: ChatTurn) {
    if (!head || !ref.startsWith('capture:')) {onOpen(ref); return;}
    const evidenceId = ref.slice('capture:'.length);
    const matches = (value: Pick<ChatTurn, 'question' | 'evidenceDeleted' | 'evidenceStale' | 'result'> | undefined) =>
      Boolean(value && turn && !value.evidenceDeleted && value.question === turn.question &&
        value.result?.answer === turn.result?.answer && value.result?.citations.some(citation => citation.id === evidenceId));
    if (turn && !matches(turn)) {setUnavailableReference(true); return;}
    citeRequest.current?.abort();
    const controller = new AbortController();
    citeRequest.current = controller;
    const current = () => !controller.signal.aborted && latest.current.head?.id === head.id &&
      (!turn || matches(latest.current.thread?.turns.find(candidate => candidate.id === turn.id)));
    try {
      const availability = await api.request<{id: string; available: boolean}>(
        chatPath(head.id) + '/references/' + encodeURIComponent(evidenceId), {signal: controller.signal});
      if (!current()) return;
      if (availability.id !== evidenceId || availability.available !== true) {setUnavailableReference(true); return;}
      if (turn) {
        const checked = await readOriginTurn(api, head.id, turn.id, controller.signal);
        if (!current()) return;
        if (!matches(checked)) {setUnavailableReference(true); return;}
      }
      onOpen(ref);
    } catch {
      if (current()) setUnavailableReference(true);
    } finally {
      if (citeRequest.current === controller) citeRequest.current = undefined;
    }
  }

  async function post(retained: OwnedQuery, signal: AbortSignal) {
    let unknown = retained.unknown;
    const input = JSON.parse(retained.body) as ConversationMessageInput;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await admitConversationMessage(api, input, signal);
        signal.throwIfAborted();
        const versions = queryRecovery.versions(api);
        if (versions.draftVersion === retained.draftVersion && draft.read().trim() === retained.question) {
          draft.set('');
          files.clear();
        }
        if (input.supplementTaskId) {
          if (chatTabs.get(api)?.supplement?.id === input.supplementTaskId) selectSupplement(undefined);
        } else if (versions.contextVersion === retained.contextVersion && reference.key) reference.clear();
        queryRecovery.set(api, undefined);
        persistChatTab(api);
        setReceiptError(undefined);
        detail.refresh();
        return;
      } catch (reason) {
        if (signal.aborted) return;
        if (!unknown && definiteAdmissionFailure(reason)) {
          queryRecovery.set(api, undefined);
          persistChatTab(api);
          setError(moteText('发送失败'));
          return;
        }
        unknown = true;
        queryRecovery.set(api, {...retained, unknown});
        persistChatTab(api);
        if (attempt === 1) setReceiptError(reason);
      }
    }
  }

  async function replyAboutQuestion(action: 'answer' | 'defer' | 'unknown', options?: {answer?: string; choiceId?: string}) {
    if (!pendingAboutQuestion || busy || operation.current || queryRecovery.get(api)) return;
    if (action === 'answer' && !configured) return;
    const text = options?.answer?.trim() ?? '';
    if (action === 'answer' && !options?.choiceId && !text) return;
    const initiatingAbout = aboutValue;
    const input = {
      expectedRevision: pendingAboutQuestion.revision,
      action,
      ...(action === 'answer' ? (options?.choiceId ? {choiceId: options.choiceId} : {answer: options?.answer}) : {}),
    };
    const fingerprint = JSON.stringify([pendingAboutQuestion.id, input]);
    const body = pendingQuestionReply.current?.fingerprint === fingerprint
      ? pendingQuestionReply.current.body
      : {...input, requestId: crypto.randomUUID()};
    pendingQuestionReply.current = {fingerprint, body};
    const controller = new AbortController();
    operation.current = controller;
    questionReplyOp.current = controller;
    setBusy(true);
    setError('');
    setQuestionNotice('');
    const sameRoute = () => !controller.signal.aborted && latestAbout.current === initiatingAbout;
    try {
      const updated = await api.request<OwnerQuestion>(
        '/api/owner-questions/' + encodeURIComponent(pendingAboutQuestion.id) + '/reply',
        {method: 'POST', signal: controller.signal, body: JSON.stringify(body)},
      );
      if (pendingQuestionReply.current?.fingerprint === fingerprint) pendingQuestionReply.current = undefined;
      resources(api).invalidate(key =>
        key.startsWith('/api/owner-questions') ||
        key.startsWith('/api/assistant/ideas') ||
        key.startsWith('/api/nav-state') ||
        key.startsWith('/api/work-activity') ||
        key.startsWith('/api/materials') ||
        key.startsWith('/api/conversations'),
      );
      tasks.refresh();
      onRefresh?.();
      if (!sameRoute()) return;
      if (action === 'answer' && !options?.choiceId) draft.set('');
      if (updated.state === 'open') {
        setAboutVersion(value => value + 1);
      } else {
        clearAbout();
        setQuestionNotice(updated.state === 'answered' ? moteText('回答已记录')
          : updated.state === 'deferred' ? moteText('稍后处理') : moteText('已结束'));
      }
    } catch (reason) {
      if (sameRoute()) {
        if (reason instanceof ApiError && [401, 403, 404, 409, 410].includes(reason.status)) {
          if (pendingQuestionReply.current?.fingerprint === fingerprint) pendingQuestionReply.current = undefined;
          setAboutVersion(value => value + 1);
        }
        setError(moteText('发送失败'));
      }
    } finally {
      if (operation.current === controller) operation.current = undefined;
      if (questionReplyOp.current === controller) questionReplyOp.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function submit(original?: ChatTurn) {
    const question = (original?.question ?? draft.read()).trim();
    const target = original ? taskItems.find(item => item.task.id === original.supplementTaskId)?.task : supplement;
    if (!original && !target && pendingAboutQuestion) {
      if (!question || !configured || files.uploading || files.pending.length || files.attachments.length ||
        operation.current || queryRecovery.get(api)) return;
      await replyAboutQuestion('answer', {answer: draft.read()});
      return;
    }
    if (original?.supplementTaskId && !target?.scope) return;
    if (!head || !question || !configured || !target && !reference.ready || files.uploading || files.pending.length ||
      target && files.attachments.length ||
      operation.current || queryRecovery.get(api)) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    setQuestionNotice('');
    setHighlight(undefined);
    if (routeTurn) setRouteTurn(null);
    // A new message or a task update must not move a reader off older turns.
    try {
      const scope = target?.scope ?? (original?.scope ? admissionScope(original.scope, undefined) : outgoingScope);
      if (!target && !original && !scopeChoice) {
        if (about?.status === 'ready') await verifyChatAbout(api,about,controller.signal);
        else await reference.verify(controller.signal);
      }
      controller.signal.throwIfAborted();
      const anchor = target ? undefined : original ? original.scope : scopeChoice ? undefined : about ? aboutAnchor
        : reference.origin
          ? {anchorMaterialRef: reference.materialRef, anchorEvidenceIds: reference.ids.length ? reference.ids : undefined}
          : storedScope;
      const attachments = target ? [] : original ? original.attachments ?? [] : unsentDrafts.get(api)?.attachments ?? [];
      const clientRequestId = crypto.randomUUID();
      const modelProfileId = target ? undefined : original ? original.modelProfileId : model;
      const modelOverride = target ? undefined : original ? original.modelOverride : override;
      const input: ConversationMessageInput = {
        conversationId: head.id, clientRequestId, question, scope,
        ...(target ? {supplementTaskId: target.id} : {}),
        ...(anchor?.anchorMaterialRef ? {anchorMaterialRef: anchor.anchorMaterialRef} :
          anchor?.anchorEvidenceIds?.length ? {anchorEvidenceIds: anchor.anchorEvidenceIds} : {}),
        ...(attachments.length ? {attachmentIds: attachments.map(item => item.id)} : {}),
        ...(modelProfileId ? {modelProfileId} : {}),
        ...(modelOverride ? {modelOverride} : {}),
      };
      const retained: OwnedQuery = {kind: 'owned', id: clientRequestId, body: JSON.stringify(input),
        question, attachments, ...queryRecovery.versions(api), conversationId: head.id, unknown: false};
      queryRecovery.set(api, retained);
      persistChatTab(api);
      await post(retained, controller.signal);
    } catch {
      if (!controller.signal.aborted) setError(moteText('发送失败'));
    } finally {
      if (operation.current === controller) operation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function retrySend() {
    if (!retryable || operation.current || files.uploading) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    try {
      await post(recovery, controller.signal);
    } finally {
      if (operation.current === controller) operation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function cancel(turn: ChatTurn) {
    if (!head || cancelRequest.current) return;
    const controller = new AbortController();
    cancelRequest.current = controller;
    const active = () => !controller.signal.aborted && cancelRequest.current === controller && latest.current.head?.id === head.id;
    setCancelling(turn.id);
    setError('');
    try {
      const result = await api.request<ConversationMessage>(chatPath(head.id) + '/messages/' + encodeURIComponent(turn.id) + '/cancel',
        {method: 'POST', signal: controller.signal});
      if (!active()) return;
      if (result.id !== turn.id || result.conversationId !== head.id || result.status !== 'cancelled')
        throw new Error('Conversation cancellation was not confirmed');
      detail.refresh();
    } catch {
      if (!active()) return;
      const receipt = await readConversationMessage(api, head.id, turn.id, controller.signal).catch(() => undefined);
      if (!active()) return;
      if (receipt?.id === turn.id && receipt.status === 'cancelled') detail.refresh();
      else setError(moteText('停止失败'));
    } finally {
      if (cancelRequest.current === controller) {
        cancelRequest.current = undefined;
        setCancelling(undefined);
      }
    }
  }

  function changeScope(value: SourceScopeChoice) {
    queryRecovery.contextChanged(api);
    setScopeChoice(value);
    reference.clear();
    if (aboutValue !== null) setAboutValue(null);
  }
  const clearAbout = () => {
    queryRecovery.contextChanged(api);
    setAboutValue(null);
    setScopeChoice({kind:'all'});
  };
  const changeModel = useCallback((value: string) => {queryRecovery.draftEdited(api); setModel(value);}, [api]);
  const changeOverride = useCallback((value: string) => {queryRecovery.draftEdited(api); setOverride(value);}, [api]);

  const inherited = scopeChoice || reference.origin ? undefined : storedScope;
  const pinnedIds = inherited?.evidenceIds?.length ? inherited.evidenceIds : inherited?.anchorEvidenceIds;
  const pinnedMaterial = pinnedIds?.length ? undefined : inherited?.anchorMaterialRef;
  const hasEvidenceScope = Boolean(inherited?.evidenceIds?.length);
  const clearScope = () => changeScope({kind: 'all'});
  const referenceOrigin = reference.origin;

  return <section className="conversation-layout chat-page" aria-label={moteText('聊天')} aria-busy={preparing && !readError}>
    <header className="chat-header">
      <h1>{moteText('聊天')}</h1>
      <ChatSearch api={api} head={head} onInvalidated={() => {if (head) invalidate(head);}} onSelect={(id, page) => {
        if (!samePage(latest.current.head, page)) return;
        olderRequest.current?.abort();
        olderRequest.current = undefined;
        setLoadingOlder(false);
        setOlder(page);
        setHighlight({id});
      }}/>
    </header>
    <div className="chat-viewport" ref={viewport} onScroll={event => {
      const element = event.currentTarget;
      if (element.clientHeight === 0 && element.scrollHeight > 0) return;
      scrollToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      if (!head || restorePosition.current) return;
      const bounds = element.getBoundingClientRect();
      const first = scrollToBottom.current ? undefined : [...element.querySelectorAll<HTMLElement>('article.chat-message')]
        .find(turn => turn.getBoundingClientRect().bottom > bounds.top);
      chatTabs.set(api, {...chatTabs.get(api), position: {conversationId: head.id, top: element.scrollTop, atEnd: scrollToBottom.current,
        ...(first ? {turnId: first.id.replace(/^conversation-turn-/, ''), offset: first.getBoundingClientRect().top - bounds.top} : {})}});
      clearTimeout(scrollTimer.current);
      scrollTimer.current = setTimeout(() => persistChatTab(api), 150);
    }}>
      <div className="conversation-messages chat-thread">
        {about && <ChatAboutReference about={about} busy={busy} configured={configured} onOpen={onOpen}
          onChoose={pendingAboutQuestion ? choiceId => void replyAboutQuestion('answer', {choiceId}) : undefined}
          onQuestionAction={pendingAboutQuestion ? action => void replyAboutQuestion(action) : undefined}/>}
        {questionNotice && <p className="chat-message-status" role="status">{questionNotice}</p>}
        <OnboardingChatProgress api={api}/>
        {preparing && !readError && <Loading label={moteText('正在打开对话…')}/>}
        {thread?.nextCursor && <button className="text-button chat-older" disabled={loadingOlder} onClick={() => void loadOlder()}>
          {loadingOlder ? <LoadingText/> : moteText('加载更早的消息')}
        </button>}
        {thread?.turns.map((turn, index, turns) => <ChatMessage key={turn.id} api={api} conversationId={thread.id} turn={turn}
          previous={turns[index - 1]} pending={pending} turns={turns} highlighted={target === turn.id} cancelling={cancelling !== undefined}
          canRetry={!busy && Boolean(head) && configured && !recovery && (!turn.supplementTaskId || taskItems.some(item => item.task.id === turn.supplementTaskId && ['waiting','running','needs_input'].includes(item.task.state)))}
          footerTaskIds={footerTaskIds}
          streamText={turn.runId ? streamTextByRunId[turn.runId] : undefined}
          onCancel={() => void cancel(turn)} onRetry={() => void submit(turn)} onOpen={onOpen}
          openReference={ref => void openReference(ref, turn)} renderAnswer={renderAnswer}/>)}
        {head && <ConversationTasks api={api} conversationId={head.id} items={taskItems} refresh={tasks.refresh}
          onOpen={onOpen} renderAnswer={renderAnswer} onSupplement={task => {
            if (busy || recovery || !task.scope) return;
            queryRecovery.contextChanged(api);
            selectSupplement(task);
            document.querySelector<HTMLTextAreaElement>('.chat-compose-form textarea')?.focus({preventScroll: true});
          }}/>}
      </div>
    </div>
    {unavailableReference && <ConversationDialog open title={moteText('引用不可用')} onClose={() => setUnavailableReference(false)}
      footer={<button className="button subtle" onClick={() => setUnavailableReference(false)}>{moteText('返回原对话')}</button>}>
      {null}
    </ConversationDialog>}
    <div className="chat-composer-area">
      {Boolean(readError || error || retryable) && <div className="chat-error" role="alert">
        <span>{offline ? moteText('没连上') : error || (retryable ? moteText('发送结果待确认') : moteText('读取失败'))}</span>
        {retryable ? <button type="button" className="text-button" disabled={busy || preparing} onClick={() => void retrySend()}>{moteText('重试')}</button>
          : readError ? <button type="button" className="text-button" onClick={() => {
            setError('');
            setReceiptError(undefined);
            if (!main.data || main.error || chatRevoked(detail.error)) main.refresh();
            if (feedError !== undefined) operationFeed(api).refresh();
            detail.refresh();
          }}>{moteText('重试')}</button> : null}
      </div>}
      {!configured && onSettings && <div className="chat-error" role="status">
        <span>{moteText('未连接模型')}</span><button className="text-button" onClick={onSettings}>{moteText('打开模型设置')}</button>
      </div>}
      <ChatComposer api={api} draft={draft} files={files} busy={busy} preparing={preparing} supplement={Boolean(supplement)}
        blocked={preparing || !configured || (!supplement && (!reference.ready || about?.status === 'loading')) ||
          Boolean((supplement || pendingAboutQuestion) && files.attachments.length) || Boolean(recovery)} model={model} override={override}
        onModel={changeModel} onOverride={changeOverride}
        onEdit={value => {queryRecovery.draftEdited(api); draft.set(value);}}
        onSend={() => void submit()}
        options={<ConversationSourceScope api={api} scope={outgoingScope} onChange={changeScope} disabled={preparing || busy}/>}
        scopeTag={!supplement && about ? <ChatAboutTag about={about} onClear={clearAbout} disabled={busy}/> : undefined}
        reference={supplement ? <nav className="filter-bar" aria-label={moteText('补充任务')}>
          <span>{moteText('补充任务')} · {supplement.goal}</span>
          <button type="button" className="text-button" disabled={busy || Boolean(recovery)} onClick={() => {
            queryRecovery.contextChanged(api);
            selectSupplement(undefined);
          }}>{moteText('取消')}</button>
        </nav> : referenceOrigin ? <nav className="filter-bar ask-original-reference" aria-label={moteText('参考记录')}>
          <span>{reference.title || moteText('参考资料')}</span>
          {reference.loading && <LoadingText/>}
          {reference.error && <span role="alert">{moteText('引用不可用')}</span>}
          {reference.ready && reference.materialRef && <button type="button" className="text-button"
            onClick={() => onOpen(reference.materialRef!)}>{moteText('查看参考资料')}</button>}
          {reference.ids.map((id, index) => <button type="button" className="text-button" key={id}
            onClick={() => onOpen('capture:' + id)}>{moteText('查看原文依据')} {index + 1}</button>)}
          <a className="text-button" href={reference.returnRoute ?? (referenceOrigin.kind === 'memory'
            ? '#/assistant/memory?' + new URLSearchParams({memory: referenceOrigin.id})
            : pageHash('library', {view: 'materials', selected: referenceOrigin.kind === 'material'
              ? referenceOrigin.id : 'capture:' + referenceOrigin.id}))}>
            {referenceOrigin.kind === 'memory' ? moteText('返回记忆') : moteText('返回资料')}
          </a>
          <button type="button" className="text-button" disabled={busy} onClick={() => {
            queryRecovery.contextChanged(api);
            reference.clear();
          }}>{moteText('清除参考记录')}</button>
        </nav> : pinnedMaterial ? <nav className="filter-bar" aria-label={moteText('参考资料')}>
          <button type="button" className="text-button" onClick={() => onOpen(pinnedMaterial)}>{moteText('查看参考资料')}</button>
          <button type="button" className="text-button" disabled={busy} onClick={clearScope}>{moteText('清除参考记录')}</button>
        </nav> : pinnedIds?.length ? <nav className="filter-bar" aria-label={hasEvidenceScope ? moteText('查询范围') : moteText('参考记录')}>
          {hasEvidenceScope && <span>{moteText('{0} 条证据', pinnedIds.length)}</span>}
          {pinnedIds.map((id, index) => <button type="button" className="text-button" key={id}
            onClick={() => void openReference('capture:' + id)}>{moteText('查看原文依据')} {index + 1}</button>)}
          <button type="button" className="text-button" disabled={busy} onClick={clearScope}>
            {hasEvidenceScope ? moteText('清除范围') : moteText('清除参考记录')}
          </button>
        </nav> : null}/>
    </div>
  </section>;
}
