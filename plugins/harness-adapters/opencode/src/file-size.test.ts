import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCodeSessionSize } from "./file-size.js";
import { OpenCodeAcpSession } from "./v2/session.js";
import type { OpenCodeAcpConnection } from "./v2/connection.js";

test("OpenCode counts only the selected session's legacy message and part files", async t => {
  const root = await mkdtemp(join(tmpdir(), "opencode-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "opencode", "storage"), env = { XDG_DATA_HOME: root };
  assert.equal(await openCodeSessionSize(env, "ses_1", 1), null);
  await mkdir(join(data, "message", "ses_1"), { recursive: true });
  await mkdir(join(data, "part", "msg_1"), { recursive: true });
  await writeFile(join(data, "message", "ses_1", "msg_1.json"), "日志");
  await writeFile(join(data, "part", "msg_1", "part_1.json"), "text");
  assert.equal(await openCodeSessionSize(env, "ses_1", 1), Buffer.byteLength("日志text"));
  await writeFile(join(data, "part", "msg_1", "part_1.json"), "growth");
  assert.equal(await openCodeSessionSize(env, "ses_1", 1), Buffer.byteLength("日志growth"));
  assert.equal(await openCodeSessionSize(env, "../other", 1), null);
});

test("OpenCode rejects invalid session and message IDs and symlinked part directories", async t => {
  const root = await mkdtemp(join(tmpdir(), "opencode-size-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "opencode", "storage"), messages = join(data, "message"), parts = join(data, "part");
  const env = { XDG_DATA_HOME: root };
  await mkdir(messages, { recursive: true });
  await mkdir(parts, { recursive: true });
  await writeFile(join(data, "secret.json"), "unrelated");
  assert.equal(await openCodeSessionSize(env, ".", 1), null);
  for (const [id, filename] of [["ses_dot", "..json"], ["ses_parent", "...json"]]) {
    const dir = join(messages, id);
    await mkdir(dir);
    await writeFile(join(dir, filename), "message");
    assert.equal(await openCodeSessionSize(env, id, 1), null);
  }
  const dir = join(messages, "ses_link");
  await mkdir(dir);
  await writeFile(join(dir, "msg.json"), "message");
  await symlink(data, join(parts, "msg"));
  assert.equal(await openCodeSessionSize(env, "ses_link", 1), null);
});

test("OpenCode counts SQLite JSON payload bytes by session for both schema generations", async t => {
  const root = await mkdtemp(join(tmpdir(), "opencode-sqlite-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "opencode");
  await mkdir(dir);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "opencode.db"));
  t.after(() => db.close());
  for (const [session, message, part] of [["session", "message", "part"], ["session_v2", "session_message", "session_part"]]) {
    db.exec(`CREATE TABLE ${session} (id TEXT); CREATE TABLE ${message} (session_id TEXT, data TEXT); CREATE TABLE ${part} (session_id TEXT, data TEXT)`);
    db.prepare(`INSERT INTO ${session} VALUES (?)`).run("ses_1");
    db.prepare(`INSERT INTO ${message} VALUES (?, ?)`).run("ses_1", "日志");
    db.prepare(`INSERT INTO ${message} VALUES (?, ?)`).run("unrelated", "a large unrelated session");
    db.prepare(`INSERT INTO ${part} VALUES (?, ?)`).run("ses_1", "part");
  }
  const env = { XDG_DATA_HOME: root };
  for (const version of [1, 2] as const) {
    assert.equal(await openCodeSessionSize(env, "missing", version), null);
    assert.equal(await openCodeSessionSize(env, "ses_1", version), Buffer.byteLength("日志part"));
  }
  const peer = { isClosed: false, onNotification() {}, onRequest() {}, onClose() {} };
  const connection = { peer, closeSession: false, steering: false, failureContext: () => undefined,
    stop: async () => { peer.isClosed = true; } } as unknown as OpenCodeAcpConnection;
  const session = new OpenCodeAcpSession(connection, "ses_1", {
    entryPath: "fixture", cwd: root, nativeSessionId: "ses_1", environment: { dataDir: root },
  }, [], { XDG_DATA_HOME: root });
  assert.equal(await session.fileSize(), Buffer.byteLength("日志part"));
  await session.close();
  assert.equal(await session.fileSize(), null);
  db.prepare("INSERT INTO part VALUES (?, ?)").run("ses_1", "growth");
  assert.equal(await openCodeSessionSize(env, "ses_1", 1), Buffer.byteLength("日志partgrowth"));
});

test("OpenCode uses the configured database path without falling back to another database", async t => {
  const root = await mkdtemp(join(tmpdir(), "opencode-custom-db-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { DatabaseSync } = await import("node:sqlite");
  const database = join(root, "custom.db");
  const db = new DatabaseSync(database);
  t.after(() => db.close());
  db.exec("CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (session_id TEXT, data TEXT); CREATE TABLE session_part (session_id TEXT, data TEXT)");
  db.prepare("INSERT INTO session_v2 VALUES (?)").run("ses_1");
  db.prepare("INSERT INTO session_message VALUES (?, ?)").run("ses_1", "日志");
  db.prepare("INSERT INTO session_message VALUES (?, ?)").run("other", "unrelated");
  db.prepare("INSERT INTO session_part VALUES (?, ?)").run("ses_1", "part");
  const env = { XDG_DATA_HOME: root, OPENCODE_DB: database };
  assert.equal(await openCodeSessionSize(env, "ses_1", 2), Buffer.byteLength("日志part"));
  assert.equal(await openCodeSessionSize({ ...env, OPENCODE_DB: ":memory:" }, "ses_1", 2), null);
  assert.equal(await openCodeSessionSize({ ...env, OPENCODE_DB: "missing.db" }, "ses_1", 2), null);

  const data = join(root, "opencode");
  await mkdir(data);
  const relativeDb = new DatabaseSync(join(data, "relative.db"));
  t.after(() => relativeDb.close());
  relativeDb.exec("CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (session_id TEXT, data TEXT); CREATE TABLE session_part (session_id TEXT, data TEXT)");
  relativeDb.prepare("INSERT INTO session_v2 VALUES (?)").run("ses_1");
  relativeDb.prepare("INSERT INTO session_message VALUES (?, ?)").run("ses_1", "relative");
  assert.equal(await openCodeSessionSize({ XDG_DATA_HOME: root, OPENCODE_DB: "relative.db" }, "ses_1", 2), Buffer.byteLength("relative"));
  const defaultDb = new DatabaseSync(join(data, "opencode.db"));
  t.after(() => defaultDb.close());
  defaultDb.exec("CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (session_id TEXT, data TEXT); CREATE TABLE session_part (session_id TEXT, data TEXT)");
  defaultDb.prepare("INSERT INTO session_v2 VALUES (?)").run("ses_1");
  defaultDb.prepare("INSERT INTO session_message VALUES (?, ?)").run("ses_1", "default");
  assert.equal(await openCodeSessionSize({ XDG_DATA_HOME: root, OPENCODE_DB: "missing.db" }, "ses_1", 2), null);

  const peer = { isClosed: false, onNotification() {}, onRequest() {}, onClose() {} };
  const connection = { peer, closeSession: false, steering: false, failureContext: () => undefined,
    stop: async () => { peer.isClosed = true; } } as unknown as OpenCodeAcpConnection;
  const session = new OpenCodeAcpSession(connection, "ses_1", {
    entryPath: "fixture", cwd: root, nativeSessionId: "ses_1", environment: { dataDir: root },
  }, [], env);
  assert.equal(await session.fileSize(), Buffer.byteLength("日志part"));
  await session.close();
  assert.equal(await session.fileSize(), null);
});
