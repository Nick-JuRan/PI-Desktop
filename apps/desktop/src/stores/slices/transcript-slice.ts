// Fork-only imports (separate statement so upstream import edits never conflict).
import { clearDelegateCallsNeedHydration, markDelegateCallsNeedHydration, mergeFetchedDelegateRows } from "../../fork/delegate-rows/live-gate";
import { TRANSCRIPT_CONTENT_LIMIT, TRANSCRIPT_DELEGATE_ROW_LIMIT } from "../../lib/transcript-reading";
import { delegateCallClosure, delegateLoadKeysToDrop, openInlineDockCalls, openSubagentTabCalls, removableDelegateCalls, withoutDelegateRows } from "../../fork/delegate-rows/unload";
import { registerSessionMessageRewrite } from "../../lib/session-transcript-updates";
import i18n from "i18next";
import { isRemoteSession, sessionAllows } from "../../lib/remote-session-safety";
import type {
  UiMessage,
} from "@pi-desktop/shared";
import { isRenderableAttachment } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { resolveComposerSmartStop } from "../../lib/composer-smart-stop";
import {
  clearSessionPermissions,
  removePermission,
  sessionPermissions,
} from "../../lib/pending-permissions";
import {
  mergeLiveSessionMessages,
} from "../../lib/session-transcript";
import { optimisticUserMessage } from "../../lib/session-transcript";
import { withReviewChangeState } from "../../lib/workspace-review";
import { settleStoppedAssistantMetrics } from "../../lib/context-usage";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import { prepareTranscriptAction } from "../runtime/transcript-action";
import type { StoreAccess } from "./types";

export type TranscriptSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  promptAttachmentsFromMessage: (
    attachments: UiMessage["attachments"],
  ) => NonNullable<Parameters<typeof api.prompt>[0]["attachments"]>;
  viewingSessionIdForPrompt: (
    state: Pick<AppState, "page" | "activeSessionId">,
    sessionId: string,
  ) => string | null;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
};

export function createTranscriptSlice({
  get,
  set,
  runtime,
  promptAttachmentsFromMessage,
  viewingSessionIdForPrompt,
  flushPendingSessionConfiguration,
}: TranscriptSliceDependencies): Pick<
  AppState,
  | "compactContext"
  | "retryAssistantMessage"
  | "editUserMessage"
  | "prepareUserMessageEdit"
  | "retryLastPrompt"
  | "clearError"
  | "activateMessageRevision"
  | "deleteMessage"
  | "loadDelegateRows"
  | "unloadDelegateRows"
  | "rollbackWorkspaceChange"
  | "abort"
> {
  // Keep each delete's read/optimistic update/Host result together. Main's
  // mutation lock alone cannot prevent a second renderer read of old history.
  const pendingMessageDeletes = new Map<string, Promise<void>>();
  const canEdit = () => {
    const state = get();
    return sessionAllows(state.sessions.find((session) => session.id === state.activeSessionId)
      ?? { id: state.activeSessionId ?? "" }, "canEditMessages");
  };
  // One read per (session, calls) while it is in flight and once it settled,
  // so a Task opened again, or a delegate that produced nothing, never asks
  // the host twice.
  const delegateRowLoads = new Map<string, Promise<void>>();
  return {
    compactContext: async () => {
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || state.isRunning) return;
      set((current) => ({
        isRunning: true,
        runningSessions: {
          ...current.runningSessions,
          [sessionId]: true,
        },
      }));
      try {
        await api.compact({ sessionId });
      } catch (error) {
        set((current) => ({
          isRunning:
            current.activeSessionId === sessionId ? false : current.isRunning,
          runningSessions: {
            ...current.runningSessions,
            [sessionId]: false,
          },
        }));
        if ((error as { code?: string })?.code !== "CONTEXT_COMPACTION_FAILED") {
          get().showToast(
            error instanceof Error
              ? error.message
              : i18n.t("contextCompaction.failed"),
            { variant: "error" },
          );
        }
      }
    },

    retryAssistantMessage: async (messageId) => {
      if (!canEdit()) return;
      const prepared = await prepareTranscriptAction({ get, set }, runtime, messageId);
      const state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return;
      const index = state.messages.findIndex((message) => message.id === messageId);
      if (index < 0) return;
      const target = state.messages[index];
      if (target.role !== "assistant") return;
      let userIndex = -1;
      for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i];
        if (
          candidate.role === "user" &&
          (candidate.content.trim() || candidate.attachments?.length)
        ) {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;
      const rootId = state.messages[userIndex].id;
      // The window's copy of the root may be display-capped; the retry sends
      // the prompt text, so it has to be the canonical one.
      const rootPrepared = await prepareTranscriptAction({ get, set }, runtime, rootId);
      const root = rootPrepared?.messages.find((message) => message.id === rootId);
      if (!rootPrepared || !root || rootPrepared.activeSessionId !== state.activeSessionId) return;
      await get().editUserMessage(root.id, root.content, root.attachments);
    },

    prepareUserMessageEdit: async (messageId, signal) => {
      if (!canEdit()) return null;
      const prepared = await prepareTranscriptAction({ get, set }, runtime, messageId, signal);
      const state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return null;
      const message = state.messages.find((candidate) => candidate.id === messageId);
      return message?.role === "user" && !message.sessionMessage ? message : null;
    },

    editUserMessage: async (messageId, content, attachments) => {
      if (!canEdit()) return false;
      const prepared = await prepareTranscriptAction({ get, set }, runtime, messageId);
      const state = get();
      if (!prepared || state.activeSessionId !== prepared.activeSessionId || state.isRunning) return false;
      const sessionId = state.activeSessionId;
      if (!sessionId) return false;
      if (state.pendingPlans[sessionId]?.status === "pending") return false;
      const prompt = content.trim();
      const userIndex = state.messages.findIndex(
        (message) => message.id === messageId,
      );
      if (userIndex < 0 || state.messages[userIndex].role !== "user") return false;
      if (
        !prompt &&
        !(attachments ?? state.messages[userIndex].attachments)?.length
      ) {
        return false;
      }
      const promptAttachments = promptAttachmentsFromMessage(
        attachments ?? state.messages[userIndex].attachments,
      );
      const kept = state.messages.slice(0, userIndex);
      const truncateFromMessageId = state.messages[userIndex].id;
      const optimisticMessage = optimisticUserMessage(
        crypto.randomUUID(),
        prompt,
        (attachments ?? state.messages[userIndex].attachments ?? [])
          // A session reference re-resolves from its link text on send; it is
          // not an optimistic file reference.
          .filter(isRenderableAttachment)
          .map((attachment) => ({
            path: attachment.ref,
            name: attachment.name,
            kind: attachment.kind,
            mimeType: attachment.mimeType,
          })),
      );

      set((current) => ({
        messages: [...kept, optimisticMessage],
        isRunning: true,
        error: null,
        errorCode: null,
        errorRetriable: null,
        runningSessions: { ...current.runningSessions, [sessionId]: true },
        latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
        sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
      }));

      try {
        await api.prompt({
          sessionId,
          content: prompt,
          messageId: optimisticMessage.id,
          viewingSessionId: viewingSessionIdForPrompt(get(), sessionId),
          attachments: promptAttachments,
          truncateFromMessageId,
        });
        return true;
      } catch (error) {
        try {
          const settled = await runtime.readSettledTail(sessionId);
          set((current) => ({
            messages:
              current.activeSessionId === sessionId
                ? settled?.messages ?? kept
                : current.messages,
            ...(settled && current.activeSessionId === sessionId
              ? { sessionHistory: { ...current.sessionHistory, [sessionId]: settled.window } }
              : {}),
            isRunning:
              current.activeSessionId === sessionId ? false : current.isRunning,
            runningSessions: { ...current.runningSessions, [sessionId]: false },
            latestTurnResults: {
              ...current.latestTurnResults,
              [sessionId]: {
                status: "failed",
                turnId: `${sessionId}:${Date.now()}`,
                finishedAt: Date.now(),
                errorCode: (error as { code?: string })?.code,
              },
            },
            sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
            error: error instanceof Error ? error.message : String(error),
            errorCode: (error as { code?: string })?.code ?? null,
          }));
        } catch {
          set((current) => ({
            isRunning:
              current.activeSessionId === sessionId ? false : current.isRunning,
            runningSessions: { ...current.runningSessions, [sessionId]: false },
            latestTurnResults: {
              ...current.latestTurnResults,
              [sessionId]: {
                status: "failed",
                turnId: `${sessionId}:${Date.now()}`,
                finishedAt: Date.now(),
                errorCode: (error as { code?: string })?.code,
              },
            },
            sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
            error: error instanceof Error ? error.message : String(error),
            errorCode: (error as { code?: string })?.code ?? null,
          }));
        }
        return false;
      }
    },

    retryLastPrompt: async () => {
      if (!canEdit()) return;
      const state = get();
      if (state.isRunning) return;
      const sessionId = state.activeSessionId;
      if (!sessionId) return;
      if (state.pendingPlans[sessionId]?.status === "pending") return;
      let userIndex = -1;
      for (let i = state.messages.length - 1; i >= 0; i -= 1) {
        const candidate = state.messages[i];
        // Fork: a delegate's internal user rows (steering instructions merged
        // under their Task) are never the prompt to retry.
        if (candidate.parentToolCallId) continue;
        if (
          candidate.role === "user" &&
          (candidate.content.trim() || candidate.attachments?.length)
        ) {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;
      const prompt = state.messages[userIndex].content;
      const promptAttachments = promptAttachmentsFromMessage(
        state.messages[userIndex].attachments,
      );
      const kept = state.messages.slice(0, userIndex);
      const truncateFromMessageId = state.messages[userIndex].id;
      set((current) => ({
        messages: kept,
        isRunning: true,
        error: null,
        errorCode: null,
        errorRetriable: null,
        runningSessions: { ...current.runningSessions, [sessionId]: true },
        latestTurnResults: withoutRecordKey(current.latestTurnResults, sessionId),
        sessionOutcomes: withoutRecordKey(current.sessionOutcomes, sessionId),
      }));
      try {
        await api.prompt({
          sessionId,
          content: prompt,
          viewingSessionId: viewingSessionIdForPrompt(get(), sessionId),
          attachments: promptAttachments,
          truncateFromMessageId,
        });
      } catch (error) {
        set((current) => ({
          isRunning:
            current.activeSessionId === sessionId ? false : current.isRunning,
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          latestTurnResults: {
            ...current.latestTurnResults,
            [sessionId]: {
              status: "failed",
              turnId: `${sessionId}:${Date.now()}`,
              finishedAt: Date.now(),
              errorCode: (error as { code?: string })?.code,
            },
          },
          sessionOutcomes: { ...current.sessionOutcomes, [sessionId]: "failed" },
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
          errorRetriable: false,
        }));
      }
    },

    clearError: () => set({ error: null, errorCode: null, errorRetriable: null }),

    activateMessageRevision: async (rootUserId, revisionIndex) => {
      if (!canEdit()) return;
      const state = get();
      if (state.isRunning) return;
      const sessionId = state.activeSessionId;
      if (!sessionId) return;
      // The clicked root may live above the loaded window. A window centred on
      // it resolves its revision family without ever pulling the transcript
      // into the renderer; the host rewrite below names ids only.
      let root = state.messages.find((message) => message.id === rootUserId);
      if (!root) {
        const around = await runtime.readActionWindow(sessionId, rootUserId);
        if (get().activeSessionId !== sessionId || get().isRunning) return;
        root = around?.messages?.find((message) => message.id === rootUserId);
      }
      if (!root) return;
      const revisionFamilyId = root.revisionRootId || root.id;
      try {
        await api.activateSessionRevision({
          sessionId,
          rootUserId: revisionFamilyId,
          revisionIndex,
          requireCanonicalPrefix: true,
        });
        // The reply's transcript is not read: the switched branch comes back
        // as the same bounded, display-capped tail every settled read uses.
        const settled = await runtime.readSettledTail(sessionId);
        set((current) => ({
          messages:
            settled && current.activeSessionId === sessionId && !current.isRunning
              ? settled.messages
              : current.messages,
          sessionHistory:
            settled && current.activeSessionId === sessionId && !current.isRunning
              ? {
                  ...current.sessionHistory,
                  [sessionId]: settled.window,
                }
              : current.sessionHistory,
          error: null,
          errorCode: null,
        }));
      } catch (error) {
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
      }
    },

    deleteMessage: async (messageId) => {
      if (!canEdit()) return;
      const sessionId = get().activeSessionId;
      if (!sessionId || get().isRunning) return;
      const previousDelete = pendingMessageDeletes.get(sessionId);
      let releaseDelete!: () => void;
      const completion = new Promise<void>((resolve) => { releaseDelete = resolve; });
      pendingMessageDeletes.set(sessionId, completion);
      try {
        await previousDelete;
        if (get().activeSessionId !== sessionId || get().isRunning || !canEdit()) return;
        // A window centred on the doomed row: enough context to confirm it
        // still exists, honest about what lies above it, display-capped like
        // every renderer read. The host applies the delete rules itself.
        const around = await runtime.readActionWindow(sessionId, messageId);
        // Re-read the store after the read: writes that landed during the
        // await (an aborted turn's final message_end, a late tool_end) exist
        // only here, so merging the pre-await snapshot would erase them
        // (#1614) — the same post-await read abort() below relies on. A turn
        // that started during the reload also bails: no rewrite under a live
        // stream.
        if (
          !around ||
          get().activeSessionId !== sessionId ||
          get().isRunning
        ) {
          return;
        }
        const window = {
          messageStart: around.messageStart ?? 0,
          hasMoreBefore: around.hasMoreBefore === true,
          contentLimited: true,
        };
        const merged = mergeLiveSessionMessages(around.messages ?? [], get().messages);
        set((current) =>
          current.activeSessionId === sessionId
            ? {
                messages: merged,
                sessionHistory: {
                  ...current.sessionHistory,
                  [sessionId]: window,
                },
              }
            : {},
        );
        if (!get().messages.some((message) => message.id === messageId)) return;
        runtime.cacheSessionTranscript(sessionId, get().messages, window);
        set({ error: null, errorCode: null });
        try {
          const result = await api.deleteSessionMessage({ sessionId, messageId });
          if (!result.deleted) return;
          // Keep the projection intact until Host confirms the mutation. Late
          // terminal events can replace provisional IDs while this RPC waits;
          // restoring an earlier snapshot would resurrect those replaced rows.
          const current = get();
          const live = current.activeSessionId === sessionId
            ? current.messages
            : runtime.sessionTranscriptCache.get(sessionId) ?? current.retainedTranscripts[sessionId] ?? [];
          const index = live.findIndex((message) => message.id === messageId);
          if (index < 0) return;
          let end = index + 1;
          if (live[index].role === "user") {
            while (end < live.length && live[end].role !== "user") end += 1;
          }
          const next = [...live.slice(0, index), ...live.slice(end)];
          runtime.cacheSessionTranscript(sessionId, next, window);
          set((state) => ({
            messages: state.activeSessionId === sessionId ? next : state.messages,
            retainedTranscripts: state.retainedTranscripts[sessionId]
              ? { ...state.retainedTranscripts, [sessionId]: next }
              : state.retainedTranscripts,
          }));
        } catch (error) {
          set({
            error: error instanceof Error ? error.message : String(error),
            errorCode: (error as { code?: string })?.code ?? null,
          });
        }
      } finally {
        releaseDelete();
        if (pendingMessageDeletes.get(sessionId) === completion) {
          pendingMessageDeletes.delete(sessionId);
        }
      }
    },

    loadDelegateRows: async (sessionId, callIds) => {
      const calls = [...new Set(callIds.map((id) => id.trim()).filter(Boolean))].sort();
      if (!sessionId || calls.length === 0) return;
      const key = `${sessionId}\u0000${calls.join("\u0000")}`;
      if (delegateRowLoads.has(key)) return delegateRowLoads.get(key);
      let request: Promise<void> | undefined;
      request = (async () => {
        // The delegate's rows are a bounded window of their own space; the
        // newest page of a very long delegation is enough to open its run.
        const detail = await api.getSession(sessionId, {
          delegateOf: calls,
          messageLimit: TRANSCRIPT_DELEGATE_ROW_LIMIT,
          contentLimit: TRANSCRIPT_CONTENT_LIMIT,
        });
        const rows = detail.session?.messages ?? [];
        // Fork: an unload while this read was in flight dropped the key, so
        // the rows it fetched are no longer wanted (90-fork/07 §2).
        if (delegateRowLoads.get(key) !== request) return;
        clearDelegateCallsNeedHydration(sessionId, calls);
        if (rows.length === 0) return;
        const current = get();
        if (current.activeSessionId === sessionId) {
          const messages = mergeFetchedDelegateRows(current.messages, rows);
          runtime.cacheSessionTranscript(sessionId, messages, current.sessionHistory[sessionId]);
          set((state) =>
            state.activeSessionId === sessionId && state.messages === current.messages
              ? { messages }
              : {},
          );
          return;
        }
        const retained = current.retainedTranscripts[sessionId];
        if (retained) {
          const messages = mergeFetchedDelegateRows(retained, rows);
          runtime.cacheSessionTranscript(sessionId, messages, current.sessionHistory[sessionId]);
          set((state) => ({
            retainedTranscripts: { ...state.retainedTranscripts, [sessionId]: messages },
          }));
        }
      })();
      delegateRowLoads.set(key, request);
      try {
        await request;
      } catch (error) {
        // A failed read may be retried the next time the run is opened. An
        // unload (or the reopened viewer's newer read) may own the key by now:
        // deleting it then would cancel that read's merge, so only the owner
        // cleans up, and a load the user already closed stays silent.
        if (delegateRowLoads.get(key) !== request) return;
        delegateRowLoads.delete(key);
        if (get().activeSessionId === sessionId)
          get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
      }
    },

    // Fork: closing a delegate viewer hands its fetched rows back, so the
    // store returns to the never-opened state and the next open re-reads on
    // demand (90-fork/07 §2). Rows of a delegation that still runs, or that
    // another open viewer still shows, stay.
    unloadDelegateRows: (sessionId, callIds) => {
      if (!sessionId || callIds.length === 0) return;
      const current = get();
      const base =
        current.activeSessionId === sessionId
          ? current.messages
          : current.retainedTranscripts[sessionId];
      if (!base) return;
      const closure = delegateCallClosure(base, callIds);
      const openTabs =
        current.activeSessionId === sessionId
          ? current.workPanelOpen
            ? current.workPanelTabs
            : []
          : current.workPanelContexts?.[sessionId]?.open
            ? (current.workPanelContexts[sessionId].tabs ?? [])
            : [];
      const removable = removableDelegateCalls(base, closure, {
        parentRunning: current.runningSessions[sessionId] ?? false,
        pinnedCalls: new Set([
          ...openSubagentTabCalls(base, openTabs.map((tab) => tab.id)),
          ...openInlineDockCalls(sessionId),
        ]),
      });
      for (const key of delegateLoadKeysToDrop(delegateRowLoads.keys(), sessionId, removable)) {
        delegateRowLoads.delete(key);
      }
      markDelegateCallsNeedHydration(sessionId, removable);
      const filtered = withoutDelegateRows(base, removable);
      if (filtered === base) return;
      // Register the rewrite so projections treat it as a snapshot of the same
      // transcript rather than rebuilding every row identity.
      const next = registerSessionMessageRewrite(base, filtered);
      runtime.cacheSessionTranscript(sessionId, next, current.sessionHistory[sessionId]);
      if (current.activeSessionId === sessionId) {
        set((state) =>
          state.activeSessionId === sessionId && state.messages === base
            ? { messages: next }
            : {},
        );
        return;
      }
      set((state) =>
        state.retainedTranscripts[sessionId] === base
          ? { retainedTranscripts: { ...state.retainedTranscripts, [sessionId]: next } }
          : {},
      );
    },

    rollbackWorkspaceChange: async (messageId, snapshotId) => {
      if (!canEdit()) return null;
      const state = get();
      const sessionId = state.activeSessionId;
      if (!sessionId || state.isRunning) return null;
      try {
        const result = await api.workspaceReviewRollback({ sessionId, snapshotId });
        if (result.status === "rolledBack" || result.status === "alreadyRolledBack") {
          set((current) =>
            current.activeSessionId === sessionId
              ? {
                  messages: current.messages.map((message) =>
                    message.id === messageId
                      ? withReviewChangeState(message, "rolledBack")
                      : message,
                  ),
                }
              : {},
          );
        } else if (result.status === "conflict") {
          get().showToast(i18n.t("panel.review.rollbackConflict"), {
            variant: "warning",
          });
        } else if (result.status === "unavailable") {
          get().showToast(i18n.t("panel.review.rollbackUnavailable"), {
            variant: "warning",
          });
        }
        return result;
      } catch (error) {
        get().showToast(i18n.t("panel.review.rollbackError"), {
          variant: "error",
        });
        set({
          error: error instanceof Error ? error.message : String(error),
          errorCode: (error as { code?: string })?.code ?? null,
        });
        return null;
      }
    },

    abort: async () => {
      const stateBeforeAbort = get();
      const sessionId = stateBeforeAbort.activeSessionId;
      if (!sessionId) return;
      const target = stateBeforeAbort.sessions.find((session) => session.id === sessionId);
      if (!sessionAllows(target, "canStop")) return;
      if (target?.source === "pi-native" || isRemoteSession(target)) {
        await api.abort(sessionId);
        runtime.submittedComposerDrafts.delete(sessionId);
        set((current) => ({
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          ...(current.activeSessionId === sessionId ? { isRunning: false } : {}),
        }));
        // Bypass in-flight pre-abort detail reads; request settled source state.
        const cacheBeforeRead = runtime.sessionTranscriptCache?.get(sessionId);
        const windowBeforeRead = get().sessionHistory?.[sessionId];
        const settled = await runtime.readSettledTail(sessionId);
        // A turn that started while this settled-state read was in flight owns
        // the transcript now: the composer unlocked at the isRunning clear
        // above, so the user can already be streaming a new prompt. Its
        // optimistic rows are newer than any snapshot this read can return,
        // and forcing isRunning false would mute the new turn's spinner —
        // leave the newer state alone; the live flow reconciles from here.
        const stateAfterRead = get();
        const turnOwnsTranscript =
          stateAfterRead.runningSessions[sessionId] === true ||
          runtime.liveSessionTranscripts?.has(sessionId) === true ||
          (stateAfterRead.activeSessionId === sessionId &&
            stateAfterRead.isRunning === true);
        if (turnOwnsTranscript) {
          // The fork's readSettledTail cached the settled snapshot before this
          // guard could see the new turn. Put back what the new turn had — its
          // optimistic rows are the live merge base a session switch needs —
          // rather than leaving an empty entry behind.
          if (cacheBeforeRead) {
            runtime.cacheSessionTranscript(sessionId, cacheBeforeRead, windowBeforeRead);
          } else {
            runtime.sessionTranscriptCache?.delete(sessionId);
          }
          return;
        }
        const messages = settled?.messages;
        set((current) => ({
          runningSessions: { ...current.runningSessions, [sessionId]: false },
          ...(messages ? { retainedTranscripts: { ...current.retainedTranscripts, [sessionId]: messages } } : {}),
          ...(settled ? { sessionHistory: { ...current.sessionHistory, [sessionId]: settled.window } } : {}),
          ...(current.activeSessionId === sessionId ? { isRunning: false, ...(messages ? { messages } : {}) } : {}),
        }));
        return;
      }
      const submittedDraft = runtime.submittedComposerDrafts.get(sessionId);
      const pendingUserMessageId = stateBeforeAbort.messages
        .slice(submittedDraft?.messageCountBeforeSend ?? 0)
        // Fork: skip a delegate's internal user rows merged under their Task.
        .findLast((message) => message.role === "user" && !message.parentToolCallId)?.id;
      const preserveSteering = stateBeforeAbort.messages
        .slice(submittedDraft?.messageCountBeforeSend ?? 0)
        .findLast((message) => message.role === "user")?.steering;
      const stoppedAtMs = Date.now();
      let createdAbortResolution: Promise<boolean> | undefined;
      if (submittedDraft && !submittedDraft.abortResolution) {
        createdAbortResolution = new Promise<boolean>((resolve) => {
          submittedDraft.resolveAbort = resolve;
        });
        submittedDraft.abortResolution = createdAbortResolution;
      }
      const pendingForSession = sessionPermissions(
        stateBeforeAbort.pendingPermissions,
        sessionId,
      );
      const [abortResult, ...denials] = await Promise.allSettled([
        api.abort(sessionId),
        ...pendingForSession.map((permission) =>
          api.resolvePermission({
            requestId: permission.requestId,
            decision: "deny",
          }),
        ),
      ]);
      if (abortResult.status === "rejected") {
        // The turn is still running: keep its rows, running state and the
        // submitted draft so Stop can be retried. Only a waiter this call
        // created is released, so a submission awaiting it does not hang.
        if (createdAbortResolution && submittedDraft?.abortResolution === createdAbortResolution) {
          submittedDraft.resolveAbort?.(false);
          delete submittedDraft.abortResolution;
          delete submittedDraft.resolveAbort;
        }
        // A denial the Host accepted (or a request it no longer holds) is
        // settled even though the abort failed; its card must not linger.
        const settled = pendingForSession.filter((_, index) => {
          const denial = denials[index];
          return denial?.status === "fulfilled" ||
            (denial?.reason as { code?: unknown } | undefined)?.code === "NOT_FOUND";
        });
        if (settled.length) {
          set((current) => ({
            pendingPermissions: settled.reduce(
              (permissions, permission) =>
                removePermission(permissions, sessionId, permission.requestId),
              current.pendingPermissions,
            ),
          }));
        }
        throw abortResult.reason;
      }
      set((current) => ({
        pendingPermissions: clearSessionPermissions(
          current.pendingPermissions,
          sessionId,
        ),
      }));
      const state = get();
      if (state.activeSessionId !== sessionId) {
        submittedDraft?.resolveAbort?.(false);
        runtime.submittedComposerDrafts.delete(sessionId);
        set((current) => ({
          runningSessions: { ...current.runningSessions, [sessionId]: false },
        }));
        return;
      }
      const smartStop = preserveSteering
        ? { kind: "settle" as const }
        : resolveComposerSmartStop(state.messages, submittedDraft);
      let retainSubmittedDraft = false;
      if (smartStop.kind === "restore") {
        const settledRead = await runtime.loadFullSessionMessages(sessionId);
        const fullMessages = settledRead?.messages ?? null;
        if (!settledRead || !fullMessages || get().activeSessionId !== sessionId) {
          submittedDraft?.resolveAbort?.(false);
          if (runtime.submittedComposerDrafts.get(sessionId) === submittedDraft) {
            runtime.submittedComposerDrafts.delete(sessionId);
          }
          set((current) => ({
            runningSessions: { ...current.runningSessions, [sessionId]: false },
            isRunning: current.activeSessionId === sessionId ? false : current.isRunning,
          }));
          return;
        }
        const merged = mergeLiveSessionMessages(fullMessages, get().messages);
        const fullStop = resolveComposerSmartStop(merged, submittedDraft);
        if (fullStop.kind === "restore") {
          const pendingUser = merged[fullStop.kept.length];
          try {
            if (!pendingUserMessageId || pendingUser?.id !== pendingUserMessageId) {
              throw new Error(i18n.t("chat.promptRetractionFailed"));
            }
            const result = await api.retractPendingSessionPrompt({
              sessionId,
              userMessageId: pendingUserMessageId,
            });
            if (!result.retracted) {
              throw new Error(i18n.t("chat.promptRetractionFailed"));
            }
            submittedDraft?.resolveAbort?.(true);
            if (runtime.submittedComposerDrafts.get(sessionId) === submittedDraft) {
              runtime.submittedComposerDrafts.delete(sessionId);
            }
            // A subsequent prompt can start after the host releases its mutation
            // lock. Never replace that prompt or its composer with this draft.
            const current = get();
            const latestMessages = current.activeSessionId === sessionId
              ? current.messages
              : runtime.sessionTranscriptCache.get(sessionId) ?? merged;
            // Fork: a delegate's internal user rows (steering instructions
            // merged under their Task) are not the session's prompts.
            const latestUser = latestMessages.findLast((message) => message.role === "user" && !message.parentToolCallId);
            if (latestUser?.id === pendingUserMessageId) {
              const restoreWindow = settledRead.window;
              runtime.cacheSessionTranscript(sessionId, fullStop.kept, restoreWindow);
              set((current) => ({
                messages: current.activeSessionId === sessionId ? fullStop.kept : current.messages,
                sessionHistory: { ...current.sessionHistory, [sessionId]: restoreWindow },
                composerPrefill: { ...fullStop.draft, sessionId },
                isRunning: current.activeSessionId === sessionId ? false : current.isRunning,
                runningSessions: { ...current.runningSessions, [sessionId]: false },
              }));
            }
            void flushPendingSessionConfiguration(sessionId);
            return;
          } catch (error) {
            retainSubmittedDraft = true;
            // agent_end may have removed the old submission while abort waited.
            // Preserve it for recovery without replacing a newer submission.
            if (submittedDraft && !runtime.submittedComposerDrafts.has(sessionId)) {
              runtime.submittedComposerDrafts.set(sessionId, submittedDraft);
            }
            set({
              error: error instanceof Error ? error.message : String(error),
              errorCode: (error as { code?: string })?.code ?? null,
            });
            const current = get();
            if (
              current.activeSessionId !== sessionId ||
              current.messages.findLast((message) => message.role === "user")?.id !== pendingUserMessageId
            ) {
              submittedDraft?.resolveAbort?.(false);
              return;
            }
          }
        }
        set((current) =>
          current.activeSessionId === sessionId
            ? {
                messages: mergeLiveSessionMessages(merged, current.messages),
                sessionHistory: {
                  ...current.sessionHistory,
                  [sessionId]: { messageStart: 0, hasMoreBefore: false },
                },
              }
            : {},
        );
      }
      submittedDraft?.resolveAbort?.(false);
      if (!retainSubmittedDraft && runtime.submittedComposerDrafts.get(sessionId) === submittedDraft) {
        runtime.submittedComposerDrafts.delete(sessionId);
      }
      const stoppedRows = (rows: UiMessage[]) =>
        rows.map((message) => {
          if (message.role === "assistant" && message.status === "streaming") {
            return {
              ...settleStoppedAssistantMetrics(message, stoppedAtMs),
              status: "aborted" as const,
            };
          }
          if (message.role === "tool" && message.toolStatus === "running") {
            return {
              ...message,
              toolStatus: "error" as const,
              status: "aborted" as const,
              toolCompletedAt:
                message.toolCompletedAt ?? new Date().toISOString(),
            };
          }
          return message;
        });
      set((current) => ({
        messages:
          current.activeSessionId === sessionId
            ? stoppedRows(current.messages)
            : current.messages,
        isRunning: current.activeSessionId === sessionId ? false : current.isRunning,
        runningSessions: { ...current.runningSessions, [sessionId]: false },
      }));
      void flushPendingSessionConfiguration(sessionId);
    },
  };
}

function withoutRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
