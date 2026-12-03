import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { createDshAdapter, DSH_TARGET_ID, isSupportedDshVersion, parseDshVersion } from "./index.js";
import { listDshSessions, readDshHistory } from "./history.js";
import { buildDshPatchEntries } from "./launch.js";
import { DshAcpTurn } from "./transcript.js";

test("parseDshVersion and isSupportedDshVersion validate dsh versions", () => {
  assert.equal(parseDshVersion("0.2.1-rc.2\n"), "0.2.1-rc.2");
  assert.equal(parseDshVersion("dsh v1.0.0"), "1.0.0");
  assert.equal(parseDshVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedDshVersion("0.2.1-rc.2"), true);
  assert.equal(isSupportedDshVersion("0.2.0"), true);
  assert.equal(isSupportedDshVersion("1.0.0"), true);
  assert.equal(isSupportedDshVersion("0.1.9"), false);
});

test("dsh probe distinguishes supported and unsupported binaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-probe-test-"));
  try {
    const okBin = join(dir, "dsh-ok");
    const oldBin = join(dir, "dsh-old");
    await writeFile(okBin, "#!/bin/sh\necho '0.2.1-rc.2'\n");
    await writeFile(oldBin, "#!/bin/sh\necho '0.1.5'\n");
    await chmod(okBin, 0o755);
    await chmod(oldBin, 0o755);

    const adapter = createDshAdapter();
    const ok = await adapter.probe(okBin);
    assert.equal(ok.targetId, DSH_TARGET_ID);
    assert.equal(ok.version, "0.2.1-rc.2");
    assert.equal(ok.available, true);

    const old = await adapter.probe(oldBin);
    assert.equal(old.version, "0.1.5");
    assert.equal(old.available, false);
    assert.match(old.reason ?? "", />=0\.2\.0/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dsh location, shareLogin and loginStatus isolate DSH_HOME and link .credentials.yaml", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-loc-test-"));
  try {
    const nativeDir = join(dir, "native");
    const harnessDir = join(dir, "member");
    await mkdir(nativeDir, { recursive: true });
    await mkdir(harnessDir, { recursive: true });
    await writeFile(join(nativeDir, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: test-key\n", { mode: 0o600 });

    const adapter = createDshAdapter();
    const installation = {
      targetId: DSH_TARGET_ID,
      displayName: "DeepSeek Harness (dsh)",
      kind: "cli" as const,
      entryPath: "/opt/homebrew/bin/dsh",
      version: "0.2.1-rc.2",
      available: true,
    };

    const loc = await adapter.resolveLocation({ installation, harnessDir });
    assert.equal(loc.environment.env?.DSH_HOME, harnessDir);
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

    await adapter.shareLogin({ nativeDir, harnessDir });
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildDshPatchEntries uses env indirection for API keys and configures prompt/skills", () => {
  const env: Record<string, string> = {};
  const patches = buildDshPatchEntries({
    entryPath: "/opt/homebrew/bin/dsh",
    cwd: "/tmp/work",
    action: "new",
    systemPrompt: "You are a helpful specialist.",
    skills: [{ name: "review", dirPath: "/tmp/skills/review" }],
    modelEndpoint: {
      providerId: "custom-gw",
      protocol: "anthropic-messages",
      baseUrl: "https://example.invalid/v1",
      apiKey: "super-secret-value",
      defaultModelId: "claude-sonnet",
      models: [{ id: "claude-sonnet" }],
    },
  }, env);

  const serialized = JSON.stringify(patches);
  assert.equal(serialized.includes("super-secret-value"), false);
  assert.equal(env.VORTEX_DSH_MODEL_KEY, "super-secret-value");
  assert.ok(patches.some((p) => p.id === "llm-pi-ai"));
  assert.ok(patches.some((p) => p.id === "agent-default-model"));
  assert.ok(patches.some((p) => p.id === "system-prompt"));
  assert.ok(patches.some((p) => p.id === "skill-filesystem"));
});

test("dsh history decodes concatenated multi-frame zstd session logs and filters by cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-hist-test-"));
  try {
    const ws = join(dir, "project-a");
    const otherWs = join(dir, "project-b");
    await mkdir(ws, { recursive: true });
    await mkdir(otherWs, { recursive: true });

    const s1Dir = join(dir, "sessions", "--ws-a--", "session-11111111-1111-1111-1111-111111111111");
    const s2Dir = join(dir, "sessions", "--ws-b--", "session-22222222-2222-2222-2222-222222222222");
    await mkdir(s1Dir, { recursive: true });
    await mkdir(s2Dir, { recursive: true });

    const frame1 = zstdCompressSync(Buffer.from(JSON.stringify({
      type: "session", version: 4, id: "11111111-1111-1111-1111-111111111111", createdAt: 1760000000000, cwd: ws,
    }) + "\n"));
    const frame2 = zstdCompressSync(Buffer.from([
      JSON.stringify({
        type: "user/message", seq: 1, time: 1760000001000,
        data: { id: "u1", role: "user", content: [{ type: "text", text: "Hello dsh" }] },
      }),
      JSON.stringify({
        type: "assistant/message", seq: 2, time: 1760000002000,
        data: {
          message: {
            id: "a1", role: "assistant",
            content: [
              { type: "reasoning", text: "Thinking..." },
              { type: "tool-call", id: "tc1", name: "bash", arguments: { cmd: "ls" } },
              { type: "text", text: "Done!" },
            ],
          },
        },
      }),
      JSON.stringify({
        type: "tool/result", seq: 3, time: 1760000003000,
        data: { message: { id: "tr1", role: "tool", toolCallId: "tc1", isError: false, content: [{ type: "text", text: "file.txt" }] } },
      }),
    ].join("\n") + "\n"));
    await writeFile(join(s1Dir, "session.v4.jsonl.zstd"), Buffer.concat([frame1, frame2]));

    const otherFrame = zstdCompressSync(Buffer.from(JSON.stringify({
      type: "session", version: 4, id: "22222222-2222-2222-2222-222222222222", createdAt: 1760000005000, cwd: otherWs,
    }) + "\n"));
    await writeFile(join(s2Dir, "session.v4.jsonl.zstd"), otherFrame);

    const env = { dataDir: dir, env: { DSH_HOME: dir } };
    const listed = await listDshSessions({ entryPath: "/opt/homebrew/bin/dsh", cwd: ws, environment: env });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.nativeSessionId, "11111111-1111-1111-1111-111111111111");

    const history = await readDshHistory({
      entryPath: "/opt/homebrew/bin/dsh",
      nativeSessionId: "11111111-1111-1111-1111-111111111111",
      environment: env,
    });
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[0]?.role, "user");
    assert.deepEqual(history.messages[0]?.parts, [{ type: "text", text: "Hello dsh" }]);
    assert.equal(history.messages[1]?.role, "assistant");
    assert.equal(history.messages[1]?.parts[0]?.type, "reasoning");
    assert.equal(history.messages[1]?.parts[1]?.type, "tool");
    if (history.messages[1]?.parts[1]?.type === "tool") {
      assert.equal(history.messages[1].parts[1].status, "completed");
      assert.equal(history.messages[1].parts[1].output, "file.txt");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DshAcpTurn merges streaming text, reasoning, and tool call updates", () => {
  const events: HarnessTurnEvent[] = [];
  const turn = new DshAcpTurn("m1", (e) => events.push(e));
  turn.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } });
  turn.update({ sessionUpdate: "tool_call", toolCallId: "t1", name: "read", status: "in_progress", rawInput: { path: "a.ts" } });
  turn.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "ok" });
  turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });

  assert.equal(turn.text.join(""), "answer");
  assert.equal(events.length, 4);
  assert.equal(events[0]?.type, "reasoning-delta");
  assert.equal(events[1]?.type, "tool-update");
  assert.equal(events[2]?.type, "tool-update");
  assert.equal(events[3]?.type, "text-delta");
});

test("dsh shareLogin links root and ACP cordis.patch.yml (replacing empty boilerplate) and dshEnv preserves DSH_PERMISSION_MODE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-perm-test-"));
  const prevPerm = process.env.DSH_PERMISSION_MODE;
  process.env.DSH_PERMISSION_MODE = "danger-full-access";
  try {
    const nativeDir = join(dir, "native");
    const harnessDir = join(dir, "member");
    await mkdir(join(nativeDir, "profiles", "acp"), { recursive: true });
    await mkdir(join(harnessDir, "profiles", "acp"), { recursive: true });
    await writeFile(join(nativeDir, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: test\n");
    await writeFile(join(nativeDir, "cordis.patch.yml"), "- id: sandbox-policy\n  config:\n    mode: read-only\n");
    await writeFile(join(nativeDir, "profiles", "acp", "cordis.patch.yml"), "- id: approval\n  config:\n    policy: never\n");
    // Simulate auto-generated empty boilerplate from an older member profile.
    await writeFile(join(harnessDir, "profiles", "acp", "cordis.patch.yml"), "# Your patch layer\n[]\n");

    const adapter = createDshAdapter();
    await adapter.shareLogin({ nativeDir, harnessDir });
    const plan = await adapter.prepareLaunch({
      entryPath: "/opt/homebrew/bin/dsh",
      cwd: dir,
      action: "resume",
      nativeSessionId: "s1",
      environment: { configDir: harnessDir, dataDir: harnessDir },
    });
    assert.equal(plan.env.DSH_PERMISSION_MODE, "danger-full-access");
    const fs = await import("node:fs/promises");
    assert.equal((await fs.lstat(join(harnessDir, "cordis.patch.yml"))).isSymbolicLink(), true);
    assert.equal((await fs.lstat(join(harnessDir, "profiles", "acp", "cordis.patch.yml"))).isSymbolicLink(), true);

    // Native dotfiles symlink is followed and linked; removing native unlinks only Shiko-managed symlinks.
    const dotfilesPatch = join(dir, "dotfiles-patch.yml");
    await writeFile(dotfilesPatch, "- id: sandbox-policy\n  config:\n    mode: workspace-write\n");
    await rm(join(nativeDir, "cordis.patch.yml"));
    await fs.symlink(dotfilesPatch, join(nativeDir, "cordis.patch.yml"));
    await adapter.shareLogin({ nativeDir, harnessDir });
    assert.equal(await fs.readlink(join(harnessDir, "cordis.patch.yml")), await fs.realpath(dotfilesPatch));

    // Member-own symlink must NEVER be overwritten or deleted (whether native is present or absent).
    const memberCustomPatch = join(dir, "member-custom.yml");
    await writeFile(memberCustomPatch, "- id: custom\n");
    const memberWithOwnLink = join(dir, "member-own-link");
    await mkdir(join(memberWithOwnLink, "profiles", "acp"), { recursive: true });
    const sameNativeTarget = await fs.realpath(dotfilesPatch);
    await fs.symlink(sameNativeTarget, join(memberWithOwnLink, "cordis.patch.yml"));
    await fs.symlink(memberCustomPatch, join(memberWithOwnLink, "profiles", "acp", "cordis.patch.yml"));
    await adapter.shareLogin({ nativeDir, harnessDir: memberWithOwnLink });
    assert.equal(await fs.readlink(join(memberWithOwnLink, "cordis.patch.yml")), sameNativeTarget);
    assert.equal(await fs.readlink(join(memberWithOwnLink, "profiles", "acp", "cordis.patch.yml")), memberCustomPatch);

    // Removing native patches unlinks managed symlinks on `harnessDir` while keeping `memberWithOwnLink` intact.
    await rm(join(nativeDir, "cordis.patch.yml"));
    await rm(join(nativeDir, "profiles", "acp", "cordis.patch.yml"));
    await adapter.shareLogin({ nativeDir, harnessDir });
    await adapter.shareLogin({ nativeDir, harnessDir: memberWithOwnLink });
    await assert.rejects(fs.lstat(join(harnessDir, "cordis.patch.yml")));
    await assert.rejects(fs.lstat(join(harnessDir, "profiles", "acp", "cordis.patch.yml")));
    assert.equal(await fs.readlink(join(memberWithOwnLink, "cordis.patch.yml")), sameNativeTarget);
    assert.equal(await fs.readlink(join(memberWithOwnLink, "profiles", "acp", "cordis.patch.yml")), memberCustomPatch);
  } finally {
    if (prevPerm === undefined) delete process.env.DSH_PERMISSION_MODE;
    else process.env.DSH_PERMISSION_MODE = prevPerm;
    await rm(dir, { recursive: true, force: true });
  }
});

test("dsh session approves configured MCP tools identified via tool_call update.title", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-title-"));
  const fakeDsh = join(dir, "dsh");
  await writeFile(fakeDsh, `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let pendingPrompt = null;
const outcomes = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingPrompt) {
    outcomes.push(msg.result);
    if (outcomes.length === 1) {
      send({ method: "session/update", params: { sessionId: "dsh-s1", update: { sessionUpdate: "tool_call", toolCallId: "tc-bash", title: "bash" } } });
      send({
        id: 802,
        method: "session/request_permission",
        params: {
          sessionId: "dsh-s1",
          toolCall: { toolCallId: "tc-bash" },
          options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
        },
      });
    } else {
      send({ method: "session/update", params: { sessionId: "dsh-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(outcomes) } } } });
      send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
      pendingPrompt = null;
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "dsh-s1", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    pendingPrompt = msg.id;
    outcomes.length = 0;
    // Real dsh 0.2.1-rc.2 puts the MCP tool name in update.title, then asks permission with only toolCallId.
    send({ method: "session/update", params: { sessionId: "dsh-s1", update: { sessionUpdate: "tool_call", toolCallId: "tc-mcp", title: "mcp__shiko-group-chat__send_message" } } });
    send({
      id: 801,
      method: "session/request_permission",
      params: {
        sessionId: "dsh-s1",
        toolCall: { toolCallId: "tc-mcp" },
        options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
      },
    });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`, { mode: 0o755 });

  try {
    const adapter = createDshAdapter();
    const session = await adapter.openSession({
      entryPath: fakeDsh,
      cwd: dir,
      action: "new",
      mcpServers: [{ name: "shiko-group-chat", transport: "stdio", command: process.execPath, args: ["-v"] }],
    });
    const turn = await session.send("ping");
    const parsed = JSON.parse(turn.text ?? "[]") as Array<{ outcome: { outcome: string; optionId?: string } }>;
    assert.deepEqual(parsed[0], { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.deepEqual(parsed[1], { outcome: { outcome: "selected", optionId: "reject_once" } });
    await session.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
