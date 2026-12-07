import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";

export interface CodexTurnModels {
  final: Map<string, string>;
  items: Map<string, string>;
}

function modelName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRolloutPath(home: string, path: unknown): path is string {
  return typeof path === "string" && isAbsolute(path) &&
    ["sessions", "archived_sessions"].some(dir => isPathWithin(join(home, dir), path));
}

export async function rolloutStartOffset(home: string, path: unknown) {
  return isRolloutPath(home, path) ? stat(path).then(s => s.size, () => 0) : 0;
}

async function hasThreadHeader(path: string, threadId: string) {
  const file = await open(path, "r");
  try {
    for await (const line of file.readLines({ autoClose: false })) {
      if (!line.trim()) continue;
      const header = JSON.parse(line);
      return header?.type === "session_meta" && header.payload?.id === threadId;
    }
    return false;
  } finally { await file.close(); }
}

/** The thread's configured model may change between turns. Read only its native execution records. */
export async function readCodexTurnModels(home: string, path: unknown, threadId: string, start = 0): Promise<CodexTurnModels> {
  const final = new Map<string, string>(), items = new Map<string, string>();
  if (!isRolloutPath(home, path)) return { final, items };
  // For a send we know the pre-turn offset. Avoid rereading an entire long-lived conversation.
  if (start && !await hasThreadHeader(path, threadId).catch(() => false)) return { final, items };
  const input = createReadStream(path, { encoding: "utf8", start });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let verified = start > 0, turn: string | undefined;
  const rerouted = new Set<string>();
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { if (!verified) break; continue; }
      const value = row?.payload;
      if (!verified) {
        if (row?.type !== "session_meta" || value?.id !== threadId) break;
        verified = true;
      } else if (row?.type === "session_meta" && value?.id !== threadId) {
        // Imported parent history has its own provenance.
        turn = undefined;
        break;
      } else if (value && (!value.thread_id || value.thread_id === threadId)) {
        if (row.type === "turn_context") {
          turn = modelName(value.turn_id);
          const model = modelName(value.model);
          if (turn && model && !rerouted.has(turn)) final.set(turn, model);
        } else if (row.type === "event_msg") {
          if (value.type === "task_started") turn = modelName(value.turn_id);
          if (["model_reroute", "model_switch", "model_rerouted"].includes(value.type)) {
            const id = modelName(value.turn_id) ?? turn;
            if (id) {
              rerouted.add(id);
              const model = modelName(value.to_model);
              if (model) final.set(id, model);
              else final.delete(id);
            }
          }
          if (value.type === "task_complete" && value.turn_id === turn) turn = undefined;
        } else if (row.type === "response_item" && turn && typeof value.id === "string" && final.has(turn)) {
          if (value.type !== "message" || value.role === "assistant") items.set(value.id, final.get(turn)!);
        }
      }
    }
  } catch {
    // A missing, rotated, or unreadable optional rollout must not fail the original turn.
    return { final: new Map(), items: new Map() };
  } finally {
    lines.close();
    input.destroy();
  }
  return { final, items };
}
