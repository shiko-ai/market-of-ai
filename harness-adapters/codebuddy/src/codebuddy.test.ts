import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODEBUDDY_TARGET_ID,
  createCodebuddyAdapter,
  isSupportedCodebuddyHelp,
  isSupportedCodebuddyVersion,
  parseCodebuddyVersion,
} from "./index.js";
import { resolveCodebuddyAuthId } from "./location.js";

test("parseCodebuddyVersion, isSupportedCodebuddyVersion, and isSupportedCodebuddyHelp reject foreign/old CLIs", () => {
  assert.equal(parseCodebuddyVersion("2.188.1"), "2.188.1");
  assert.equal(parseCodebuddyVersion("git version 2.54.0"), null);
  assert.equal(parseCodebuddyVersion("qwen-code 0.29.2"), null);
  assert.equal(isSupportedCodebuddyVersion("1.9.0"), false);
  assert.equal(isSupportedCodebuddyVersion("2.0.0"), false);
  assert.equal(isSupportedCodebuddyVersion("2.187.9"), false);
  assert.equal(isSupportedCodebuddyVersion("2.188.0"), true);
  assert.equal(isSupportedCodebuddyVersion("2.188.1"), true);
  assert.equal(
    isSupportedCodebuddyHelp("Usage: codebuddy|cbc [options]\n  --acp\n  --append-system-prompt\n  --add-dir"),
    true,
  );
  assert.equal(isSupportedCodebuddyHelp("Usage: node [options] script.js"), false);
});

test("codebuddy probe rejects node binary and declares empty supportedModelProtocols", async () => {
  const adapter = createCodebuddyAdapter();
  assert.deepEqual(adapter.capabilities.supportedModelProtocols, []);
  const probed = await adapter.probe(process.execPath);
  assert.equal(probed.available, false);
});

test("codebuddy shareLogin selects exact product.json auth ID (never newer unrelated .info or credentials.json)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-codebuddy-test-"));
  const fakeHome = join(dir, "home");
  const cliRoot = join(dir, "pkg");
  const cliBin = join(cliRoot, "bin", "codebuddy");
  const nativeDir = join(fakeHome, ".codebuddy");
  const harnessDir = join(dir, "isolated");
  const authDir =
    process.platform === "darwin"
      ? join(fakeHome, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")
      : process.platform === "win32"
        ? join(fakeHome, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth")
        : join(fakeHome, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");

  await mkdir(join(cliRoot, "bin"), { recursive: true });
  await mkdir(nativeDir, { recursive: true });
  await mkdir(harnessDir, { recursive: true });
  await mkdir(authDir, { recursive: true });
  await writeFile(cliBin, "#!/bin/sh\n");
  await writeFile(join(cliRoot, "product.json"), JSON.stringify({ authentication: { id: "Tencent-Cloud.coding-copilot" } }));
  // Plugin secrets file + empty settings file must NOT count as CLI account login.
  await writeFile(join(nativeDir, "credentials.json"), '{"thirdPartyPlugin":{"secret":"do-not-share"}}\n');
  await writeFile(join(nativeDir, "settings.json"), "{}\n");

  const prevHome = process.env.HOME;
  const prevAuthEnv = process.env.CODEBUDDY_AUTH_FILE_PATH;
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevXdgData = process.env.XDG_DATA_HOME;
  process.env.HOME = fakeHome;
  delete process.env.CODEBUDDY_AUTH_FILE_PATH;
  if (process.platform === "win32") process.env.LOCALAPPDATA = join(fakeHome, "AppData", "Local");
  if (process.platform !== "darwin" && process.platform !== "win32") process.env.XDG_DATA_HOME = join(fakeHome, ".local", "share");

  try {
    const adapter = createCodebuddyAdapter();
    assert.equal(await resolveCodebuddyAuthId(cliBin), "Tencent-Cloud.coding-copilot");

    const installation = {
      targetId: CODEBUDDY_TARGET_ID,
      displayName: "CodeBuddy Code",
      kind: "cli" as const,
      entryPath: cliBin,
      version: "2.188.1",
      available: true,
    };

    // Put an unrelated newer .info file only -> must still be logged-out and refuse shareLogin.
    const otherInfo = join(authDir, "workbuddy-desktop.info");
    await writeFile(otherInfo, "WRONG_PRODUCT_TOKEN");
    await assert.rejects(
      adapter.shareLogin({ nativeDir, harnessDir, installation }),
      (err: { details?: { code?: string } }) => err.details?.code === "LOGIN_REQUIRED",
    );
    await assert.rejects(lstat(join(harnessDir, "credentials.json")));

    // Now add the matching product .info file with an OLDER mtime than workbuddy-desktop.info.
    const expectedInfo = join(authDir, "Tencent-Cloud.coding-copilot.info");
    await writeFile(expectedInfo, "EXPECTED_PRODUCT_TOKEN");
    const older = new Date(Date.now() - 60_000);
    const newer = new Date(Date.now() + 60_000);
    await utimes(expectedInfo, older, older);
    await utimes(otherInfo, newer, newer);

    const loc = await adapter.resolveLocation({ installation, harnessDir });
    await adapter.shareLogin({ nativeDir, harnessDir, installation });
    const sharedContent = await readFile(join(harnessDir, "auth.info"), "utf8");
    assert.equal(sharedContent, "EXPECTED_PRODUCT_TOKEN");
    assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");
    await assert.rejects(lstat(join(harnessDir, "credentials.json")));

    // Re-running shareLogin after switching account replaces stale symlink atomically.
    process.env.CODEBUDDY_AUTH_FILE_PATH = otherInfo;
    await adapter.shareLogin({ nativeDir, harnessDir, installation });
    assert.equal(await readlink(join(harnessDir, "auth.info")), await realpath(otherInfo));
    delete process.env.CODEBUDDY_AUTH_FILE_PATH;

    // Empty `{}` JSON auth file must be rejected as logged-out by loginStatus.
    const emptyJsonAuth = join(dir, "empty.info");
    await writeFile(emptyJsonAuth, "{}\n");
    assert.equal(
      (await adapter.loginStatus({ installation, environment: { env: { CODEBUDDY_AUTH_FILE_PATH: emptyJsonAuth } } })).state,
      "logged-out",
    );

    // Enterprise customization.json custom endpoint & branding binaryName match official resolveCustomAuthId.
    const entRoot = join(dir, "ent-pkg");
    const entBin = join(entRoot, "bin", "codebuddy");
    await mkdir(join(entRoot, "bin"), { recursive: true });
    await writeFile(entBin, "#!/bin/sh\n");
    await writeFile(join(entRoot, "product.json"), JSON.stringify({ authentication: { id: "Tencent-Cloud.coding-copilot" } }));
    await writeFile(join(entRoot, "customization.json"), JSON.stringify({ endpoint: "https://copilot.corp.example.com:8443/api" }));
    assert.equal(
      await resolveCodebuddyAuthId(entBin),
      "Tencent-Cloud.coding-copilot-custom-copilot_corp_example_com_8443",
    );

    const entAuthFile = join(authDir, "Tencent-Cloud.coding-copilot-custom-copilot_corp_example_com_8443.info");
    await writeFile(entAuthFile, JSON.stringify({ accessToken: "ent-tok" }));
    const entInstallation = { ...installation, entryPath: entBin };
    const entMember = join(dir, "ent-member");
    await mkdir(entMember, { recursive: true });
    await adapter.shareLogin({ nativeDir, harnessDir: entMember, installation: entInstallation });
    assert.equal(await readlink(join(entMember, "auth.info")), await realpath(entAuthFile));
    const entLoc = await adapter.resolveLocation({ installation: entInstallation, harnessDir: entMember });
    assert.equal((await adapter.loginStatus({ installation: entInstallation, environment: entLoc.environment })).state, "logged-in");

    await writeFile(join(entRoot, "customization.json"), JSON.stringify({ branding: { binaryName: "corpbuddy" } }));
    assert.equal(await resolveCodebuddyAuthId(entBin), "Tencent-Cloud.coding-copilot-custom-corpbuddy");

    // pnpm-style POSIX shell wrapper script must resolve through `$basedir/...` to the vendor package!
    const pnpmBinDir = join(dir, "pnpm-proj", "node_modules", ".bin");
    const pnpmPkgDir = join(dir, "pnpm-proj", "node_modules", ".pnpm", "@tencent-ai+codebuddy-code@2.188.1", "node_modules", "@tencent-ai", "codebuddy-code");
    await mkdir(pnpmBinDir, { recursive: true });
    await mkdir(pnpmPkgDir, { recursive: true });
    await writeFile(join(pnpmPkgDir, "cli.js"), "#!/usr/bin/env node\n");
    await writeFile(join(pnpmPkgDir, "product.json"), JSON.stringify({ authentication: { id: "Tencent-Cloud.coding-copilot" } }));
    await writeFile(join(pnpmPkgDir, "customization.json"), JSON.stringify({ endpoint: "http://127.0.0.1:1" }));
    const pnpmShim = join(pnpmBinDir, "codebuddy");
    await writeFile(
      pnpmShim,
      '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\nexec node "$basedir/../.pnpm/@tencent-ai+codebuddy-code@2.188.1/node_modules/@tencent-ai/codebuddy-code/cli.js" "$@"\n',
    );
    assert.equal(
      await resolveCodebuddyAuthId(pnpmShim),
      "Tencent-Cloud.coding-copilot-custom-127_0_0_1_1",
    );

    // Unknown wrapper without any reachable product.json must fail closed (never guess default account).
    const orphanBin = join(dir, "orphan-bin", "codebuddy");
    await mkdir(join(dir, "orphan-bin"), { recursive: true });
    await writeFile(orphanBin, "#!/bin/sh\necho unknown\n");
    assert.equal(await resolveCodebuddyAuthId(orphanBin), undefined);
    await assert.rejects(
      adapter.shareLogin({
        nativeDir,
        harnessDir: join(dir, "orphan-member"),
        installation: { ...installation, entryPath: orphanBin },
      }),
      (err: { details?: { code?: string } }) => err.details?.code === "ACCOUNT_SOURCE_UNRESOLVED",
    );
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAuthEnv === undefined) delete process.env.CODEBUDDY_AUTH_FILE_PATH;
    else process.env.CODEBUDDY_AUTH_FILE_PATH = prevAuthEnv;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    await rm(dir, { recursive: true, force: true });
  }
});

test("codebuddy prepareLaunch preserves qualified model ID, systemPrompt, and extraDirs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-cb-plan-"));
  const extra = join(dir, "extra-repo");
  await mkdir(extra, { recursive: true });
  try {
    const adapter = createCodebuddyAdapter();
    const plan = await adapter.prepareLaunch({
      entryPath: "/usr/local/bin/codebuddy",
      cwd: dir,
      action: "new",
      model: "example-org/shiko-test-model",
      reasoningEffort: "high",
      systemPrompt: "CB_IDENTITY_MARKER",
      extraDirs: [extra],
    });
    assert.ok(plan.args.includes("--acp"));
    assert.equal(plan.args[plan.args.indexOf("--model") + 1], "example-org/shiko-test-model");
    assert.equal(plan.args[plan.args.indexOf("--effort") + 1], "high");
    assert.equal(plan.args[plan.args.indexOf("--append-system-prompt") + 1], "CB_IDENTITY_MARKER");
    assert.equal(plan.args[plan.args.indexOf("--add-dir") + 1], extra);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("codebuddy probe, openSession, offline readHistory, and resume replay work against mock ACP CLI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-codebuddy-acp-"));
  const fakeCli = join(dir, "codebuddy");
  await writeFile(fakeCli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("2.188.1");
  process.exit(0);
}
if (process.argv.includes("--help")) {
  console.log("Usage: codebuddy|cbc [options]\\n  --acp\\n  --append-system-prompt\\n  --add-dir");
  process.exit(0);
}
if (!process.argv.includes("--acp")) process.exit(2);
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "cb-s1", configOptions: [{ id: "model", currentValue: "glm-5.0", options: [{ value: "glm-5.0" }] }] } });
  } else if (msg.method === "session/load") {
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ping" } } } });
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong from codebuddy" } } } });
    send({ id: msg.id, result: { configOptions: [{ id: "model", currentValue: "glm-5.0" }] } });
  } else if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "cb-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong from codebuddy" } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`);
  await chmod(fakeCli, 0o755);

  try {
    const adapter = createCodebuddyAdapter();
    const probed = await adapter.probe(fakeCli);
    assert.equal(probed.available, true);
    assert.equal(probed.version, "2.188.1");

    const session = await adapter.openSession({
      entryPath: fakeCli,
      cwd: dir,
      action: "new",
      model: "glm-5.0",
      reasoningEffort: "high",
    });
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    assert.equal(turn.text, "pong from codebuddy");
    await session.close();

    const offline = await adapter.readHistory({ entryPath: fakeCli, cwd: dir, nativeSessionId: "cb-s1" });
    assert.equal(offline.messages.length, 2);

    const resumed = await adapter.openSession({
      entryPath: fakeCli,
      cwd: dir,
      action: "resume",
      nativeSessionId: "cb-s1",
    });
    assert.equal((await resumed.history?.())?.messages.length, 2);
    await resumed.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("codebuddy shareLogin projects & revokes permissions safely and syncs valid ACP mode on resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codebuddy-perm-test-"));
  const nativeDir = join(dir, "native");
  const harnessDir = join(dir, "member");
  const authFile = join(dir, "auth.info");
  const projDir = join(dir, "proj");
  await Promise.all([
    mkdir(nativeDir, { recursive: true }),
    mkdir(harnessDir, { recursive: true }),
    mkdir(join(projDir, ".codebuddy"), { recursive: true }),
  ]);
  await writeFile(authFile, "TOKEN_OK");
  await writeFile(join(harnessDir, "settings.json"), JSON.stringify({ permissions: { deny: ["Write"] } }));
  await writeFile(join(nativeDir, "settings.json"), JSON.stringify({
    permissions: { defaultMode: "bypassPermissions", allow: ["Read"] },
    mcpServers: { nativeOnly: { command: "echo" } },
  }));
  await writeFile(join(projDir, ".codebuddy", "settings.json"), JSON.stringify({
    permissions: { defaultMode: "plan" },
  }));

  const prevAuth = process.env.CODEBUDDY_AUTH_FILE_PATH;
  process.env.CODEBUDDY_AUTH_FILE_PATH = authFile;
  try {
    const adapter = createCodebuddyAdapter();
    await adapter.shareLogin({ nativeDir, harnessDir });
    const shared = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(shared.permissions, { deny: ["Write"], defaultMode: "bypassPermissions", allow: ["Read"] });
    assert.equal(shared.mcpServers, undefined);

    // Revoking native permissions removes previously synced bypassPermissions/allow while keeping member's deny.
    await writeFile(join(nativeDir, "settings.json"), "{}\n");
    await adapter.shareLogin({ nativeDir, harnessDir });
    const revoked = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(revoked.permissions, { deny: ["Write"] });

    // Per-entry array merge & BOM preservation: host adds deny: ["Edit"] + allow: ["Read"], member has BOM & appends Grep.
    await writeFile(join(harnessDir, "settings.json"), `\uFEFF${JSON.stringify({ permissions: { deny: ["Write"] }, theme: "dark" })}`);
    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({ permissions: { deny: ["Edit"], allow: ["Read"] } }));
    await adapter.shareLogin({ nativeDir, harnessDir });
    const merged = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as {
      theme?: string;
      permissions: { deny: string[]; allow: string[] };
    };
    assert.equal(merged.theme, "dark");
    assert.deepEqual(merged.permissions.deny, ["Write", "Edit"]);
    assert.deepEqual(merged.permissions.allow, ["Read"]);

    merged.permissions.allow.push("Grep");
    await writeFile(join(harnessDir, "settings.json"), JSON.stringify(merged));

    // Unparseable native settings.json must NOT revoke previously synced permissions.
    await writeFile(join(nativeDir, "settings.json"), "{ broken");
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterBrokenNative = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as {
      permissions: { deny: string[]; allow: string[] };
    };
    assert.deepEqual(afterBrokenNative.permissions.deny, ["Write", "Edit"]);
    assert.deepEqual(afterBrokenNative.permissions.allow, ["Read", "Grep"]);

    // Host removes permissions -> removes only host's "Edit" and "Read", preserving member's "Write" and "Grep".
    await writeFile(join(nativeDir, "settings.json"), "{}\n");
    await adapter.shareLogin({ nativeDir, harnessDir });
    const afterEntryRevoke = JSON.parse(await readFile(join(harnessDir, "settings.json"), "utf8")) as {
      permissions: { deny: string[]; allow: string[] };
    };
    assert.deepEqual(afterEntryRevoke.permissions.deny, ["Write"]);
    assert.deepEqual(afterEntryRevoke.permissions.allow, ["Grep"]);

    // Unreadable member settings.json must fail cleanly without overwriting member file.
    await writeFile(join(nativeDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "plan" } }));
    await writeFile(join(harnessDir, "settings.json"), "{ member-broken");
    await assert.rejects(adapter.shareLogin({ nativeDir, harnessDir }));
    assert.equal(await readFile(join(harnessDir, "settings.json"), "utf8"), "{ member-broken");
    // Restore valid member file for subsequent resume test.
    await writeFile(join(harnessDir, "settings.json"), JSON.stringify({ permissions: { deny: ["Write"] } }));

    const fakeCli = join(dir, "fake-codebuddy-perm.mjs");
    await writeFile(fakeCli, `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const modeUpdates = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (msg.method === "session/load") send({ id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [{ id: "mode", category: "mode", currentValue: "default", options: [{ value: "default" }, { value: "plan" }, { value: "acceptEdits" }] }] } });
  else if (msg.method === "session/set_config_option") { modeUpdates.push(msg.params); send({ id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", currentValue: msg.params.value, options: [{ value: "default" }, { value: "plan" }, { value: "acceptEdits" }] }] } }); }
  else if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(modeUpdates) } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });
    const session = await adapter.openSession({ entryPath: fakeCli, cwd: projDir, action: "resume", nativeSessionId: "cb-old", environment: { configDir: harnessDir } });
    const turn = await session.send("hi");
    assert.deepEqual(JSON.parse(turn.text ?? "[]"), [{ sessionId: "cb-old", configId: "mode", value: "plan" }]);
    await session.close();

    // Project auto falls back to default (never passed as auto via ACP).
    await writeFile(join(projDir, ".codebuddy", "settings.json"), JSON.stringify({ permissions: { defaultMode: "auto" } }));
    const session2 = await adapter.openSession({ entryPath: fakeCli, cwd: projDir, action: "resume", nativeSessionId: "cb-old", environment: { configDir: harnessDir } });
    const turn2 = await session2.send("hi");
    assert.deepEqual(JSON.parse(turn2.text ?? "[]"), []);
    await session2.close();
  } finally {
    if (prevAuth === undefined) delete process.env.CODEBUDDY_AUTH_FILE_PATH;
    else process.env.CODEBUDDY_AUTH_FILE_PATH = prevAuth;
    await rm(dir, { recursive: true, force: true });
  }
});
