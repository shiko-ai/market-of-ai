import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";

/** Count only this session's stored JSON payloads; never report the size of the shared database. */
export async function openCodeSessionSize(env: Record<string, string>, id: string, version: 1 | 2): Promise<number | null> {
  try {
    checkNativeSessionId(id);
    const root = await realpath(resolve(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "opencode"));
    const dbPath = join(root, "opencode.db");
    const dbInfo = await lstat(dbPath).catch(() => undefined);
    if (dbInfo) {
      if (!dbInfo.isFile()) return null;
      const sqlite = await import("node:sqlite");
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const sessionTable = version === 1 ? "session" : "session_v2";
        const messageTable = version === 1 ? "message" : "session_message";
        const partTable = version === 1 ? "part" : "session_part";
        const exists = db.prepare(`SELECT 1 FROM ${sessionTable} WHERE id = ?`).get(id);
        if (!exists) return null;
        const sql = `SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) AS bytes FROM ${messageTable} WHERE session_id = ?`;
        const partsSql = `SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) AS bytes FROM ${partTable} WHERE session_id = ?`;
        const messages = db.prepare(sql).get(id) as { bytes: number };
        const parts = db.prepare(partsSql).get(id) as { bytes: number };
        return messages.bytes + parts.bytes;
      } finally { db.close(); }
    }
    if (version !== 1) return null;
    const dir = join(root, "storage", "message", id);
    if (await realpath(dir) !== dir) return null;
    let total = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const file = join(dir, entry.name);
      total += (await lstat(file)).size;
      const messageId = basename(entry.name, ".json");
      const parts = join(root, "storage", "part", messageId);
      if (await realpath(parts).catch(() => undefined) !== parts) continue;
      for (const part of await readdir(parts, { withFileTypes: true })) {
        if (part.isFile() && part.name.endsWith(".json")) total += (await lstat(join(parts, part.name))).size;
      }
    }
    return total;
  } catch { return null; }
}
