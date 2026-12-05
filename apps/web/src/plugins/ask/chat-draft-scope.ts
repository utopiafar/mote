import type {ConversationTaskStatus} from '@mote/shared';
import type {Api} from '../../api';

export type ChatAttachment = {id: string; name: string; mimeType: string};
export type ChatImageUpload = {key: string; file: File; status: 'uploading' | 'failed'};
export type ChatDraft = {question: string; attachments: ChatAttachment[]};
export type ChatReadingPosition = {conversationId: string; atEnd: boolean; top: number; turnId?: string; offset?: number};
export type ChatTabState = {position?: ChatReadingPosition; supplement?: ConversationTaskStatus['task']};
export type PendingChatTabRestore = {supplement?: unknown; pending?: unknown; versions?: unknown};

export const unsentDrafts = new WeakMap<Api, ChatDraft>();
export const unsentImages = new WeakMap<Api, ChatImageUpload[]>();
export const chatTabs = new WeakMap<Api, ChatTabState>();
export const chatScopes = new WeakMap<Api, string>();
export const pendingChatRestore = new WeakMap<Api, PendingChatTabRestore>();
export const chatReloadKey = 'mote.chat-language-reload.v1';
export const chatTabKey = 'mote.chat-tab.v1';
export const chatUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const validChatVersion = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;

export function validDraft<T>(value: T): value is T & ChatDraft {
  if (!value || typeof value !== 'object') return false;
  const saved = value as Partial<ChatDraft>;
  return typeof saved.question === 'string' && saved.question.length <= 100000 &&
    Array.isArray(saved.attachments) && saved.attachments.length <= 4 &&
    saved.attachments.every(item => typeof item?.id === 'string' && chatUuid.test(item.id) &&
      typeof item.name === 'string' && item.name.length <= 1024 && ['image/png','image/jpeg','image/webp'].includes(item.mimeType));
}

/** This browser tab holds the private composer and reading position for its
 * authenticated view. File bytes, credentials and provider output stay out. */
export function associateChatScope(api: Api, scope: string | undefined) {
  if (!scope || chatScopes.get(api) === scope) return;
  chatScopes.set(api, scope);
  try {
    const tab = JSON.parse(sessionStorage.getItem(chatTabKey) ?? 'null');
    if (tab?.scope === scope) {
      if (tab.draft && validDraft(tab.draft)) unsentDrafts.set(api, tab.draft);
      const {position, supplement, pending, versions} = tab;
      chatTabs.set(api, {
        ...(position && chatUuid.test(position.conversationId) && typeof position.atEnd === 'boolean' && Number.isFinite(position.top) &&
          (position.turnId === undefined || chatUuid.test(position.turnId) && Number.isFinite(position.offset)) ? {position} : {}),
      });
      if (supplement || pending) pendingChatRestore.set(api, {supplement, pending, versions});
    } else if (tab) sessionStorage.removeItem(chatTabKey);
    const raw = sessionStorage.getItem(chatReloadKey);
    if (!raw) return;
    sessionStorage.removeItem(chatReloadKey);
    const saved = JSON.parse(raw);
    if (saved?.scope === scope && validDraft(saved)) unsentDrafts.set(api, {question:saved.question, attachments:saved.attachments});
  } catch { /* A storage error never prevents sign-in or a fresh chat. */ }
}

export function preserveChatForLanguageReload(api: Api) {
  const draft = unsentDrafts.get(api);
  if (!draft || !draft.question && !draft.attachments.length) return true;
  const scope = chatScopes.get(api);
  if (!scope) return false;
  try {
    sessionStorage.setItem(chatReloadKey, JSON.stringify({scope, ...draft}));
    return true;
  } catch { return false; }
}

export function clearChatReloadDraft(api?: Api) {
  if (api) {
    chatScopes.delete(api);
    pendingChatRestore.delete(api);
  }
  try {sessionStorage.removeItem(chatReloadKey); sessionStorage.removeItem(chatTabKey);} catch {}
}
