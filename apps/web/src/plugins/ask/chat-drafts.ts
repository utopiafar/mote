import {conversationMessageInputSchema, queryScopeSchema} from '@mote/shared';
import type {Api} from '../../api';
import {queryRecovery, type OwnedQuery} from './query-recovery';
import {
  associateChatScope,
  chatScopes,
  chatTabKey,
  chatTabs,
  chatUuid,
  clearChatReloadDraft,
  pendingChatRestore,
  preserveChatForLanguageReload,
  unsentDrafts,
  unsentImages,
  validChatVersion,
  validDraft,
  type ChatAttachment,
  type ChatImageUpload,
  type ChatReadingPosition,
} from './chat-draft-scope';

export {
  associateChatScope,
  chatTabs,
  clearChatReloadDraft,
  preserveChatForLanguageReload,
  unsentDrafts,
  unsentImages,
  type ChatAttachment,
  type ChatImageUpload,
  type ChatReadingPosition,
};

/** Validate and apply deferred supplement/recovery payloads when the Chat
 * surface loads, keeping Zod schemas out of the cold-boot shell chunk. */
export function hydrateChatScope(api: Api) {
  const raw = pendingChatRestore.get(api);
  if (!raw) return;
  pendingChatRestore.delete(api);
  try {
    const supplement = raw.supplement as {id?: unknown; scope?: unknown; goal?: unknown} | undefined;
    if (supplement && typeof supplement.id === 'string' && chatUuid.test(supplement.id) &&
        typeof supplement.goal === 'string' && supplement.goal.length <= 8000) {
      const parsedScope = queryScopeSchema.safeParse(supplement.scope);
      if (parsedScope.success) {
        const current = chatTabs.get(api) ?? {};
        chatTabs.set(api, {
          ...current,
          supplement: {...(supplement as NonNullable<typeof current.supplement>), scope: parsedScope.data},
        });
      }
    }
    const pending = raw.pending as Record<string, unknown> | undefined;
    const versions = raw.versions as {draftVersion?: unknown; contextVersion?: unknown} | undefined;
    if (pending?.kind === 'owned' && typeof pending.body === 'string' && pending.body.length <= 65536 &&
        validDraft(pending) && validChatVersion(pending.draftVersion) && validChatVersion(pending.contextVersion) &&
        validChatVersion(versions?.draftVersion) && validChatVersion(versions?.contextVersion)) {
      const input = conversationMessageInputSchema.safeParse(JSON.parse(pending.body));
      if (input.success && input.data.clientRequestId === pending.id && input.data.conversationId === pending.conversationId &&
          input.data.question === pending.question) {
        queryRecovery.restore(api, pending as unknown as OwnedQuery, versions as {draftVersion: number; contextVersion: number});
      }
    }
  } catch { /* A corrupt tab snapshot never prevents a fresh chat. */ }
}

export function persistChatTab(api: Api) {
  hydrateChatScope(api);
  const scope = chatScopes.get(api);
  if (!scope) return;
  try {
    const pending = queryRecovery.get(api);
    sessionStorage.setItem(chatTabKey, JSON.stringify({scope, draft:unsentDrafts.get(api), ...chatTabs.get(api),
      ...(pending?.kind === 'owned' ? {pending, versions:queryRecovery.versions(api)} : {})}));
  } catch { /* Keep the in-memory draft when storage is unavailable. */ }
}
