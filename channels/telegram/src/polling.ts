import { setTimeout as delay } from "node:timers/promises";
import { isVortexError } from "@vortex-of-ai/ai-law-contracts";
import type { TelegramStore } from "./store.js";
import { redactToken, type TelegramApi, type TelegramBot, type TelegramUpdate } from "./telegram-api.js";
import type { ChannelConnectionState } from "./types.js";

const POLL_TIMEOUT_SEC = 25;
const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 30_000;
const MAX_UPDATE_FAILURES = 3;

export function errorMessage(error: unknown, token?: string): string {
  return redactToken(isVortexError(error) || error instanceof Error ? error.message : String(error), token);
}

interface PollOptions {
  api: TelegramApi;
  store: TelegramStore;
  signal: AbortSignal;
  loadToken(): Promise<string | undefined>;
  setBot(bot: TelegramBot): void;
  setState(state: ChannelConnectionState, lastError?: string): void;
  handleUpdate(token: string, update: TelegramUpdate): Promise<void>;
  onSkipped(token: string, update: TelegramUpdate): Promise<void>;
}

export async function pollUpdates({
  api, store, signal, loadToken, setBot, setState, handleUpdate, onSkipped,
}: PollOptions): Promise<void> {
  let token: string | undefined;
  let botId: string | undefined;
  let offset: number | undefined;
  let failedUpdate: { id: number; count: number } | undefined;
  let retryMs = FIRST_RETRY_MS;
  while (!signal.aborted) {
    try {
      if (token === undefined) {
        token = await loadToken();
        if (token === undefined || signal.aborted) return;
      }
      if (botId === undefined) {
        const bot = await api.getMe(token, signal);
        const saved = await store.readOffset();
        if (signal.aborted) return;
        botId = String(bot.id);
        // A new bot has its own update sequence. Token rotation keeps the same bot ID.
        if (saved?.botId === botId) offset = saved.lastUpdateId;
        setBot(bot);
        setState("connected");
      }
      const updates = await api.getUpdates(token, { offset, timeoutSec: POLL_TIMEOUT_SEC, signal });
      if (signal.aborted) return;
      setState("connected");
      for (const update of updates) {
        if (signal.aborted) return;
        if (offset !== undefined && update.update_id < offset) continue;
        try {
          await handleUpdate(token, update);
        } catch (error) {
          if (signal.aborted) return;
          if (!isVortexError(error) || error.code !== "UNAVAILABLE") {
            failedUpdate = undefined;
            throw error;
          }
          if (failedUpdate?.id !== update.update_id) failedUpdate = { id: update.update_id, count: 0 };
          failedUpdate.count += 1;
          if (failedUpdate.count <= MAX_UPDATE_FAILURES) throw error;
          await onSkipped(token, update);
        }
        failedUpdate = undefined;
        const nextOffset = update.update_id + 1;
        await store.writeOffset(botId, nextOffset);
        offset = nextOffset;
      }
      retryMs = FIRST_RETRY_MS;
    } catch (error) {
      if (signal.aborted) return;
      const reason = errorMessage(error, token);
      if (isVortexError(error) && (error.code === "UNAUTHORIZED" || error.code === "CONFLICT")) {
        setState("error", reason);
        return;
      }
      setState("reconnecting", reason);
      await delay(retryMs, undefined, { signal }).catch(() => undefined);
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    }
  }
}
