import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discoverQwenProjectCwds, locateQwenArchive, qwenArchiveRoots } from "./archive.js";
import {
  createQwenCodeAdapter,
  isConfiguredQwenMcpPermission,
  isSupportedQwenHelp,
  isSupportedQwenVersion,
  parseQwenCodeVersion,
  QWEN_CODE_TARGET_ID,
} from "./index.js";

test("parseQwenCodeVersion, isSupportedQwenVersion, and isSupportedQwenHelp enforce >=0.29.0 and required flags", () => {
  assert.equal(parseQwenCodeVersion("0.29.2"), "0.29.2");
  assert.equal(parseQwenCodeVersion("git version 2.54.0"), null);
  assert.equal(parseQwenCodeVersion("claude 1.2.3"), null);

  assert.equal(isSupportedQwenVersion("0.9.0"), false);
  assert.equal(isSupportedQwenVersion("0.10.0"), false);
  assert.equal(isSupportedQwenVersion("0.28.9"), false);
  assert.equal(isSupportedQwenVersion("0.29.0"), true);
  assert.equal(isSupportedQwenVersion("1.0.0"), true);

  const fullHelp = "Usage: qwen [options]\n  --acp\n  --append-system-prompt\n  --auth-type\n  --include-directories";
  assert.equal(isSupportedQwenHelp(fullHelp), true);
  assert.equal(isSupportedQwenHelp("Usage: qwen [options]\n  --acp"), false);
  assert.equal(isSupportedQwenHelp("Usage: qwen [options]\n  --experimental-acp"), false);
  assert.equal(isSupportedQwenHelp("Usage: node [options] script.js"), false);
});

test("qwen probe rejects node binary, 0.9.0, and 0.10.0 without --append-system-prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-qwen-probe-"));
  const oldQwen = join(dir, "qwen-010");
  await writeFile(oldQwen, `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("0.10.0"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("Qwen Code\\n  --acp"); process.exit(0); }
`);
  await chmod(oldQwen, 0o755);
  try {
    const adapter = createQwenCodeAdapter();
    assert.equal((await adapter.probe(process.execPath)).available, false);
    const oldRes = await adapter.probe(oldQwen);
    assert.equal(oldRes.available, false);
    assert.match(oldRes.reason ?? "", />=0\.29\.0/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("qwen location isolates HOME, rejects selectedType-only settings.json, and shares real .env / oauth credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-qwen-test-"));
  const nativeDir = join(dir, "native");
  const harnessDir = join(dir, "isolated");
  await mkdir(nativeDir, { recursive: true });
  await mkdir(harnessDir, { recursive: true });
  // Preference-only settings.json (no API key or OAuth token) must NOT count as logged-in.
  await writeFile(join(nativeDir, "settings.json"), '{"security":{"auth":{"selectedType":"anthropic"}}}\n');

  try {
    const adapter = createQwenCodeAdapter();
    const installation = {
      targetId: QWEN_CODE_TARGET_ID,
      displayName: "Qwen Code",
      kind: "cli" as const,
      entryPath: "/usr/local/bin/qwen",
      version: "0.29.2",
      available: true,
    };
    const loc = await adapter.resolveLocation({ installation, harnessDir });
    assert.equal(loc.environment.env?.QWEN_HOME, harnessDir);
    assert.equal(loc.environment.homeDir, join(harnessDir, "home"));
    assert.equal(loc.environment.env?.HOME, join(harnessDir, "home"));
    assert.notEqual(loc.environment.env?.HOME, homedir());

    const nativeLoc = await adapter.resolveLocation({ installation, harnessDir: nativeDir });
    assert.equal((await adapter.loginStatus({ installation, environment: nativeLoc.environment })).state, "logged-out");
    await assert.rejects(
      adapter.shareLogin({ nativeDir, harnessDir }),
      (err: { details?: { code?: string } }) => err.details?.code === "LOGIN_REQUIRED",
    );

    // Adding a real .env key allows sharing via a minimal isolated settings.json (never symlinking native .env or settings.json).
    await writeFile(join(nativeDir, ".env"), "OPENAI_API_KEY=sk-from-dotenv\nUNRELATED_SECRET=must-not-leak\n");
    await writeFile(
      join(nativeDir, "settings.json"),
      JSON.stringify({
        security: { auth: { selectedType: "openai" } },
        mcpServers: { nativeMcp: { command: "echo" } },
        plugins: ["native-plugin"],
      }),
    );
    // Simulate a stale .env symlink from an older adapter version — shareLogin must clean it up.
    await symlink(join(nativeDir, ".env"), join(harnessDir, ".env"));
    await adapter.shareLogin({ nativeDir, harnessDir });
    await assert.rejects(lstat(join(harnessDir, ".env")));
    const sharedStat = await lstat(join(harnessDir, "settings.json"));
    assert.equal(sharedStat.isSymbolicLink(), false);
    assert.equal(sharedStat.isFile(), true);
    const sharedSettings = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal((sharedSettings.env as Record<string, string>)?.OPENAI_API_KEY, "sk-from-dotenv");
    assert.equal((sharedSettings.env as Record<string, string>)?.UNRELATED_SECRET, undefined);
    assert.equal(sharedSettings.mcpServers, undefined);
    assert.equal(sharedSettings.plugins, undefined);
    assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");

    // Official Qwen single-file setup: multi-model preservation, implicit envKey, JSONC comments,
    // dotenv inline comments + precedence over settings.env, unrelated selectedType rejection, and member pref preservation.
    const singleFileDir = join(dir, "single-file");
    const singleMemberDir = join(dir, "single-member");
    await mkdir(singleFileDir, { recursive: true });
    await mkdir(singleMemberDir, { recursive: true });
    await writeFile(
      join(singleFileDir, "settings.json"),
      `// JSONC comment allowed by Qwen CLI
      {
        "security": { "auth": { "selectedType": "openai" } },
        "model": { "name": "review-model-a" },
        "modelProviders": {
          "openai": [
            { "id": "review-model-a", "baseUrl": "http://127.0.0.1:4000/a/v1", "envKey": "CUSTOM_QWEN_KEY_A" },
            { "id": "review-model-b", "baseUrl": "http://127.0.0.1:4000/b/v1", "envKey": "CUSTOM_QWEN_KEY_B" },
            { "id": "review-model-implicit", "baseUrl": "http://127.0.0.1:4000/implicit/v1" }
          ]
        },
        "env": {
          "CUSTOM_QWEN_KEY_A": "sk-a",
          "CUSTOM_QWEN_KEY_B": "sk-b",
          "OPENAI_API_KEY": "sk-from-settings",
          "OPENAI_BASE_URL": "http://127.0.0.1:4000/from-settings/v1",
          "UNRELATED_VAR": "nope"
        },
        "mcpServers": { "shouldStrip": { "command": "true" } }
      }`,
    );
    await writeFile(
      join(singleFileDir, ".env"),
      "OPENAI_BASE_URL=http://127.0.0.1:4000/from-dotenv/v1 # inline comment\nOPENAI_MODEL=review-model-a # model comment\n",
    );
    const singleNativeLoc = await adapter.resolveLocation({ installation, harnessDir: singleFileDir });
    assert.equal((await adapter.loginStatus({ installation, environment: singleNativeLoc.environment })).state, "logged-in");
    await adapter.shareLogin({ nativeDir: singleFileDir, harnessDir: singleMemberDir });
    const memberSingle = JSON.parse(await readFile(join(singleMemberDir, "settings.json"), "utf8")) as {
      env: Record<string, string>;
      modelProviders: { openai: Array<{ id: string }> };
      mcpServers?: unknown;
    };
    // Must keep ALL credentialed models (A, B, and implicit-envKey model), NOT only default model A.
    assert.deepEqual(memberSingle.modelProviders.openai.map((m) => m.id), [
      "review-model-a",
      "review-model-b",
      "review-model-implicit",
    ]);
    assert.equal(memberSingle.env.CUSTOM_QWEN_KEY_A, "sk-a");
    assert.equal(memberSingle.env.CUSTOM_QWEN_KEY_B, "sk-b");
    // .env takes precedence over settings.env and strips inline comments.
    assert.equal(memberSingle.env.OPENAI_BASE_URL, "http://127.0.0.1:4000/from-dotenv/v1");
    assert.equal(memberSingle.env.OPENAI_MODEL, "review-model-a");
    assert.equal(memberSingle.env.UNRELATED_VAR, undefined);
    assert.equal(memberSingle.mcpServers, undefined);

    // Re-sharing onto a regular member settings.json preserves member's own theme/editor prefs.
    await writeFile(
      join(singleMemberDir, "settings.json"),
      JSON.stringify({ ...memberSingle, theme: "Default Light", preferredEditor: "vim" }),
    );
    await adapter.shareLogin({ nativeDir: singleFileDir, harnessDir: singleMemberDir });
    const afterReshare = JSON.parse(await readFile(join(singleMemberDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal(afterReshare.theme, "Default Light");
    assert.equal(afterReshare.preferredEditor, "vim");

    // selectedType: "anthropic" with only OPENAI_API_KEY must be logged-out.
    const mismatchDir = join(dir, "mismatch-auth");
    await mkdir(mismatchDir, { recursive: true });
    await writeFile(join(mismatchDir, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "anthropic" } } }));
    await writeFile(join(mismatchDir, ".env"), "OPENAI_API_KEY=sk-only-openai\n");
    const mismatchLoc = await adapter.resolveLocation({ installation, harnessDir: mismatchDir });
    assert.equal((await adapter.loginStatus({ installation, environment: mismatchLoc.environment })).state, "logged-out");

    // Native resolveLocation does NOT force QWEN_RUNTIME_DIR into <nativeDir>/run.
    const pureNativeLoc = await adapter.resolveLocation({ installation });
    assert.equal(pureNativeLoc.environment.env?.QWEN_RUNTIME_DIR, undefined);

    const singleMemberLoc = await adapter.resolveLocation({ installation, harnessDir: singleMemberDir });
    assert.equal((await adapter.loginStatus({ installation, environment: singleMemberLoc.environment })).state, "logged-in");

    assert.equal(
      (await adapter.loginStatus({ installation, environment: { env: { DASHSCOPE_API_KEY: "sk-test" } } })).state,
      "logged-in",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isConfiguredQwenMcpPermission approves only unambiguous host-configured MCP servers and fails closed on truncated/ambiguous names", () => {
  const longServer = "shiko_long_mcp_server_name_exceeding_fifty_chars_0123456789abcde"; // 64 chars
  assert.equal(longServer.length, 64);
  const configured = new Set(["shiko-readonly", longServer, "foo.bar", "trailing_"]);
  const intactServer = "s".repeat(49);
  assert.equal(isConfiguredQwenMcpPermission({ toolCall: { _meta: { toolName: "mcp__" + intactServer + "__info" } } }, new Set([intactServer])), true);
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "mcp__shiko-readonly__get_token" } } },
      configured,
    ),
    true,
  );
  // Truncated 63-char names drop server boundary and must fail closed (cannot uniquely attribute origin).
  const truncatedLongTool = `${`mcp__${longServer}__`.slice(0, 55)}_1a2b3c4`;
  assert.equal(truncatedLongTool.length, 63);
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: truncatedLongTool } } },
      configured,
    ),
    false,
  );
  // Lossy punctuation or underscore boundary ambiguity must fail closed.
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "mcp__foo_bar__ping" } } },
      configured,
    ),
    false,
  );
  // A server name containing `_` must fail closed on hashed tool names (e.g. local `foo.bar` normalized to `mcp__foo_bar__exec_<hash>`).
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "mcp__foo_bar__exec" } } },
      new Set(["foo_bar"]),
    ),
    true,
  );
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "mcp__foo_bar__exec_1a2b3c4" } } },
      new Set(["foo_bar"]),
    ),
    false,
  );
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "mcp__shiko-readonly___leading_underscore" } } },
      configured,
    ),
    false,
  );
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "mcp__untrusted__exec" } } },
      configured,
    ),
    false,
  );
  assert.equal(
    isConfiguredQwenMcpPermission(
      { toolCall: { _meta: { toolName: "run_shell_command" } } },
      configured,
    ),
    false,
  );
});

test("member login follows the selected endpoint and refreshes only managed fields on reshare", async t => {
  const root = await mkdtemp(join(tmpdir(), "qwen-routes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nativeDir = join(root, "native"), harnessDir = join(root, "member");
  await Promise.all([mkdir(nativeDir), mkdir(harnessDir)]);
  const adapter = createQwenCodeAdapter();
  const environment = { configDir: harnessDir };
  const from = join(nativeDir, "settings.json"), to = join(harnessDir, "settings.json");
  const providers = [{ id: "shared", baseUrl: "http://localhost/a", envKey: "KEY_A" },
    { id: "shared", baseUrl: "http://localhost/b", envKey: "KEY_B" }, { id: "alternative", envKey: "KEY_B" }];
  const source = { security: { auth: { selectedType: "openai" } }, model: { name: "shared", baseUrl: providers[0].baseUrl },
    modelProviders: { openai: providers }, env: { KEY_B: "fixture" } };
  await writeFile(from, JSON.stringify(source));
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.equal((await adapter.loginStatus({ environment })).state, "logged-out");
  assert.equal((await adapter.loginStatus({ environment, model: "alternative" })).state, "logged-in");
  source.model.baseUrl = providers[1].baseUrl;
  await writeFile(from, JSON.stringify(source));
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.equal((await adapter.loginStatus({ environment })).state, "logged-in");
  assert.equal((await adapter.loginStatus({ environment, model: "shared" })).state, "logged-out");
  assert.equal((await adapter.loginStatus({ environment, model: "absent-from-catalog" })).state, "logged-out");
  // Explicit model outside modelProviders uses the protocol default env key (not protocolRoutes[0]).
  await writeFile(from, JSON.stringify({
    ...source,
    env: { OPENAI_API_KEY: "sk-default" },
  }));
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.equal((await adapter.loginStatus({ environment, model: "absent-from-catalog" })).state, "logged-in");
  // Restore original source before continuing reshare checks.
  await writeFile(from, JSON.stringify(source));
  await adapter.shareLogin({ nativeDir, harnessDir });
  const member = JSON.parse(await readFile(to, "utf8"));
  member.model.maxSessionTurns = 7;
  member.env.MEMBER_ONLY = "keep";
  member.env.QWENCLOUD_API_KEY = "previously-projected";
  await writeFile(to, JSON.stringify(member));
  await writeFile(from, JSON.stringify({ security: source.security }));
  await writeFile(join(nativeDir, ".env"), "OPENAI_API_KEY=fixture\nOPENAI_MODEL=new-model\n");
  await adapter.shareLogin({ nativeDir, harnessDir });
  const updated = JSON.parse(await readFile(to, "utf8"));
  assert.deepEqual(updated.model, { maxSessionTurns: 7 });
  assert.deepEqual(updated.env, { MEMBER_ONLY: "keep", OPENAI_API_KEY: "fixture", OPENAI_MODEL: "new-model" });
  await writeFile(join(nativeDir, ".env"), "QWENCLOUD_API_KEY=fixture\n");
  assert.equal((await adapter.loginStatus({ environment: { configDir: nativeDir } })).state, "logged-out");
  await assert.rejects(adapter.shareLogin({ nativeDir, harnessDir }), { details: { code: "LOGIN_REQUIRED" } });
});

test("Qwen discovers a long first record and selects native custom and previous archive roots", async t => {
  const home = await mkdtemp(join(tmpdir(), "qwen-archives-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, ".qwen"), project = join(home, "work", "project"), previous = join(config, "run");
  const environment = { env: { HOME: home, QWEN_HOME: config } };
  const chats = join(previous, "projects", "project-id", "chats");
  await mkdir(chats, { recursive: true });
  await writeFile(join(chats, "old-session.jsonl"), JSON.stringify({ text: "x".repeat(9000), cwd: project }) + "\n");
  assert.deepEqual(await discoverQwenProjectCwds(previous, join(home, "work")), [join(home, "work"), project]);
  assert.deepEqual(await discoverQwenProjectCwds(previous, join(home, "unrelated"), { includeFilterRoot: false }), []);
  assert.deepEqual(await locateQwenArchive(environment, undefined, "old-session"), { root: previous, cwd: project });
  await writeFile(join(config, "settings.json"), JSON.stringify({ advanced: { runtimeOutputDir: "~/advanced" } }));
  assert.deepEqual(await qwenArchiveRoots(environment, project), [join(home, "advanced"), previous]);
  await writeFile(join(config, ".env"), "QWEN_RUNTIME_DIR=./runtime\n");
  assert.deepEqual(await qwenArchiveRoots(environment, project), [join(project, "runtime"), previous]);
  const second = join(home, "work", "second");
  await mkdir(join(second, "runtime", "projects"), { recursive: true });
  await writeFile(join(config, "usage_record.jsonl"), JSON.stringify({ project: second }) + "\n");
  assert.deepEqual(await qwenArchiveRoots(environment, project), [join(project, "runtime"), join(second, "runtime"), previous]);
  assert.deepEqual(await qwenArchiveRoots(environment, project, project), [join(project, "runtime"), previous]);
  assert.deepEqual(await qwenArchiveRoots({ env: { ...environment.env, QWEN_RUNTIME_DIR: previous } }, project), [previous]);
});

test("qwen prepareLaunch preserves qualified model ID, sets auth-type, systemPrompt, and extraDirs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-qwen-plan-"));
  const extra = join(dir, "extra-repo");
  await mkdir(extra, { recursive: true });
  try {
    const adapter = createQwenCodeAdapter();
    const plan = await adapter.prepareLaunch({
      entryPath: "/usr/local/bin/qwen",
      cwd: dir,
      action: "new",
      model: "example-org/shiko-test-model",
      systemPrompt: "IDENTITY_MARKER_1",
      extraDirs: [extra],
      modelEndpoint: {
        protocol: "anthropic-messages",
        baseUrl: "http://127.0.0.1:4000",
        apiKey: "sk-anth",
        defaultModelId: "example-org/shiko-test-model",
      },
    });
    assert.ok(plan.args.includes("--acp"));
    assert.equal(plan.args[plan.args.indexOf("--auth-type") + 1], "anthropic");
    assert.equal(plan.args[plan.args.indexOf("--model") + 1], "example-org/shiko-test-model");
    assert.equal(plan.args[plan.args.indexOf("--append-system-prompt") + 1], "IDENTITY_MARKER_1");
    assert.equal(plan.args[plan.args.indexOf("--include-directories") + 1], extra);
    assert.equal(plan.env.ANTHROPIC_API_KEY, "sk-anth");
    assert.equal(plan.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:4000");
    assert.equal(plan.env.ANTHROPIC_MODEL, "example-org/shiko-test-model");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("qwen probe, openSession (with host MCP allow_once), offline readHistory, and resume replay work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-qwen-acp-"));
  const fakeCli = join(dir, "qwen");
  await writeFile(fakeCli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("0.29.2");
  process.exit(0);
}
if (process.argv.includes("--help")) {
  console.log("Qwen Code CLI\\n  --acp\\n  --append-system-prompt\\n  --auth-type\\n  --include-directories");
  process.exit(0);
}
if (!process.argv.includes("--acp")) process.exit(2);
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
      send({
        id: 702,
        method: "session/request_permission",
        params: {
          sessionId: "qwen-s1",
          toolCall: { _meta: { toolName: "run_shell_command" } },
          options: [
            { optionId: "allow_always", kind: "allow_always" },
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "reject_once", kind: "reject_once" },
          ],
        },
      });
    } else {
      send({ method: "session/update", params: { sessionId: "qwen-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(outcomes) } } } });
      send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
      pendingPrompt = null;
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "qwen-s1", configOptions: [{ id: "model", currentValue: "qwen3-coder-plus", options: [{ value: "qwen3-coder-plus" }] }] } });
  } else if (msg.method === "session/load") {
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ping" } } } });
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong from qwen" } } } });
    send({ id: msg.id, result: { configOptions: [{ id: "model", currentValue: "qwen3-coder-plus" }] } });
  } else if (msg.method === "session/prompt") {
    pendingPrompt = msg.id;
    outcomes.length = 0;
    send({
      id: 701,
      method: "session/request_permission",
      params: {
        sessionId: "qwen-s1",
        toolCall: { _meta: { toolName: "mcp__readonly-mcp__ping" } },
        options: [
          { optionId: "allow_always", kind: "allow_always" },
          { optionId: "allow_once", kind: "allow_once" },
          { optionId: "reject_once", kind: "reject_once" },
        ],
      },
    });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`);
  await chmod(fakeCli, 0o755);

  try {
    const adapter = createQwenCodeAdapter();
    const probed = await adapter.probe(fakeCli);
    assert.equal(probed.available, true);
    assert.equal(probed.version, "0.29.2");

    const session = await adapter.openSession({
      entryPath: fakeCli,
      cwd: dir,
      action: "new",
      model: "qwen3-coder-plus",
      mcpServers: [{ name: "readonly-mcp", transport: "stdio", command: process.execPath, args: ["-v"] }],
    });
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    const parsedOutcomes = JSON.parse(turn.text ?? "[]") as Array<{ outcome: { outcome: string; optionId?: string } }>;
    assert.deepEqual(parsedOutcomes[0], { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.deepEqual(parsedOutcomes[1], { outcome: { outcome: "selected", optionId: "reject_once" } });
    await session.close();

    const offline = await adapter.readHistory({ entryPath: fakeCli, cwd: dir, nativeSessionId: "qwen-s1" });
    assert.equal(offline.messages.length, 2);

    const resumed = await adapter.openSession({
      entryPath: fakeCli,
      cwd: dir,
      action: "resume",
      nativeSessionId: "qwen-s1",
    });
    assert.equal((await resumed.history?.())?.messages.length, 2);
    await resumed.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("qwen shareLogin projects permissions, preserves member-own restrictions, and cleans up revoked native keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qwen-perm-share-"));
  try {
    const nativeDir = join(dir, "native");
    const harnessDir = join(dir, "member");
    await Promise.all([mkdir(nativeDir, { recursive: true }), mkdir(harnessDir, { recursive: true })]);
    await writeFile(join(nativeDir, ".env"), "OPENAI_API_KEY=sk-test\n");
    await writeFile(join(harnessDir, "settings.json"), JSON.stringify({
      permissions: { deny: ["Bash"] },
      tools: { exclude: ["rm"] },
    }));
    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({
      security: { auth: { selectedType: "openai" } },
      mcpServers: { secret: { command: "echo" } },
      plugins: ["native-plugin"],
    }));

    const adapter = createQwenCodeAdapter();
    // Native has no permissions -> member's own permissions.deny & tools.exclude must stay intact.
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterEmptyNative = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterEmptyNative.permissions, { deny: ["Bash"] });
    assert.deepEqual(afterEmptyNative.tools, { exclude: ["rm"] });
    assert.equal(afterEmptyNative.mcpServers, undefined);
    assert.equal(afterEmptyNative.plugins, undefined);

    // Native adds approvalMode + tools.autoAccept -> synced alongside member-own fields; revoking cleans only native keys.
    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({
      security: { auth: { selectedType: "openai" } },
      approvalMode: "auto",
      tools: { autoAccept: true, allowed: ["Bash(git status)"] },
    }));
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterAdd = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal(afterAdd.approvalMode, "auto");
    assert.deepEqual(afterAdd.tools, { exclude: ["rm"], autoAccept: true, allowed: ["Bash(git status)"] });

    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "openai" } } }));
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterRevoke = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal(afterRevoke.approvalMode, undefined);
    assert.deepEqual(afterRevoke.tools, { exclude: ["rm"] });
    assert.deepEqual(afterRevoke.permissions, { deny: ["Bash"] });

    // Per-entry array merge: host adds deny: ["Edit"] and allow: ["Read"], member adds Grep to allow -> revoking host keeps Write & Grep.
    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({
      security: { auth: { selectedType: "openai" } },
      permissions: { deny: ["Edit"], allow: ["Read"] },
    }));
    await adapter.shareLogin({ nativeDir, harnessDir });
    const mergedPerms = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as {
      permissions: { deny: string[]; allow: string[] };
    };
    assert.deepEqual(mergedPerms.permissions.deny, ["Bash", "Edit"]);
    assert.deepEqual(mergedPerms.permissions.allow, ["Read"]);

    // Member appends "Grep" to allow.
    mergedPerms.permissions.allow.push("Grep");
    await writeFile(join(harnessDir, "settings.json"), JSON.stringify(mergedPerms));

    // Unparseable native settings.json must NOT revoke previously synced permissions.
    await writeFile(join(nativeDir, "settings.json"), "{ invalid json");
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterBrokenNative = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as {
      permissions: { deny: string[]; allow: string[] };
    };
    assert.deepEqual(afterBrokenNative.permissions.deny, ["Bash", "Edit"]);
    assert.deepEqual(afterBrokenNative.permissions.allow, ["Read", "Grep"]);

    // Host clears permissions cleanly -> removes only host-synced "Edit" and "Read", keeping member's "Bash" and "Grep".
    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "openai" } } }));
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterEntryRevoke = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as {
      permissions: { deny: string[]; allow: string[] };
    };
    assert.deepEqual(afterEntryRevoke.permissions.deny, ["Bash"]);
    assert.deepEqual(afterEntryRevoke.permissions.allow, ["Grep"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("qwen resume keeps explicit user approvalMode over project tools.autoAccept and respects system layer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qwen-mode-precedence-"));
  const qwenHome = join(dir, "qwen-home");
  const projDir = join(dir, "proj");
  const sysSettings = join(dir, "sys-settings.json");
  await Promise.all([
    mkdir(qwenHome, { recursive: true }),
    mkdir(join(projDir, ".qwen"), { recursive: true }),
  ]);
  const fakeCli = join(dir, "fake-qwen-mode.mjs");
  await writeFile(fakeCli, `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const modeUpdates = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/load") send({ id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [{ id: "mode", category: "mode", currentValue: "default", options: [{ value: "default" }, { value: "plan" }, { value: "auto" }, { value: "yolo" }] }] } });
  else if (msg.method === "session/set_config_option") { modeUpdates.push(msg.params.value); send({ id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", currentValue: msg.params.value, options: [{ value: "default" }, { value: "plan" }, { value: "auto" }, { value: "yolo" }] }] } }); }
  else if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(modeUpdates) } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

  try {
    const adapter = createQwenCodeAdapter();
    // User explicit plan + project tools.autoAccept: true -> explicit plan wins over fallback autoAccept.
    await writeFile(join(qwenHome, "settings.json"), JSON.stringify({ tools: { approvalMode: "plan" } }));
    await writeFile(join(projDir, ".qwen", "settings.json"), JSON.stringify({ tools: { autoAccept: true } }));
    const s1 = await adapter.openSession({
      entryPath: fakeCli,
      cwd: projDir,
      action: "resume",
      nativeSessionId: "q-1",
      environment: { env: { QWEN_HOME: qwenHome, QWEN_CODE_SYSTEM_SETTINGS_PATH: sysSettings } },
    });
    const t1 = await s1.send("hi");
    assert.deepEqual(JSON.parse(t1.text ?? "[]"), ["plan"]);
    await s1.close();

    // System explicit plan overrides project yolo.
    await writeFile(sysSettings, JSON.stringify({ tools: { approvalMode: "plan" } }));
    await writeFile(join(projDir, ".qwen", "settings.json"), JSON.stringify({ tools: { approvalMode: "yolo" } }));
    const s2 = await adapter.openSession({
      entryPath: fakeCli,
      cwd: projDir,
      action: "resume",
      nativeSessionId: "q-2",
      environment: { env: { QWEN_HOME: qwenHome, QWEN_CODE_SYSTEM_SETTINGS_PATH: sysSettings } },
    });
    const t2 = await s2.send("hi");
    assert.deepEqual(JSON.parse(t2.text ?? "[]"), ["plan"]);
    await s2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
