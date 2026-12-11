import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";

/** Count only this session's stored JSON payloads; never report the size of the shared database. */
export async function openCodeSessionSize(env: Record<string, string>, id: string, version: 1 | 2): Promise<number | null> {
  try {
    if (id === ".") return null;
    checkNativeSessionId(id);
    const dataDir = resolve(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "opencode");
    const override = env.OPENCODE_DB;
    if (override === ":memory:") return null;
    const dbPath = override ? resolve(dataDir, override) : join(dataDir, "opencode.db");
    const dbInfo = await lstat(dbPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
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
    if (override || version !== 1) return null;
    const root = await realpath(dataDir);
    const messagesRoot = join(root, "storage", "message");
    const partsRoot = join(root, "storage", "part");
    const dir = join(messagesRoot, id);
    if (dir === messagesRoot || !isPathWithin(messagesRoot, dir) || await realpath(dir) !== dir) return null;
    let total = 0;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".json")) continue;
      if (entry.isSymbolicLink()) return null;
      if (!entry.isFile()) continue;
      const messageId = basename(entry.name, ".json");
      if (messageId === ".") return null;
      checkNativeSessionId(messageId);
      const file = join(dir, entry.name);
      total += (await lstat(file)).size;
      const parts = join(partsRoot, messageId);
      if (parts === partsRoot || !isPathWithin(partsRoot, parts)) return null;
      const info = await lstat(parts).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      if (!info) continue;
      if (!info.isDirectory() || await realpath(parts) !== parts) return null;
      for (const part of await readdir(parts, { withFileTypes: true })) {
        if (!part.name.endsWith(".json")) continue;
        if (part.isSymbolicLink()) return null;
        if (part.isFile()) total += (await lstat(join(parts, part.name))).size;
      }
    }
    return total;
  } catch { return null; }
}
