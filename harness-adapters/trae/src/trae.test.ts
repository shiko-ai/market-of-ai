import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { traeArchiveHomes, withTraeArchiveCopy } from "./archive.js";
import { createTraeAdapter, isSupportedTraeHelp, isSupportedTraeVersion, parseTraeVersion, TRAE_TARGET_ID } from "./index.js";

test("parseTraeVersion, isSupportedTraeVersion, and isSupportedTraeHelp enforce >=0.218.0 and acp subcommand", () => {
  assert.equal(parseTraeVersion("traecli 0.218.0\ninstallation: public"), "0.218.0");
  assert.equal(parseTraeVersion("1.2.0"), null);
  assert.equal(parseTraeVersion("git version 2.54.0"), null);
  assert.equal(parseTraeVersion("v23.11.0"), null);
  assert.equal(isSupportedTraeVersion("0.217.9"), false);
  assert.equal(isSupportedTraeVersion("0.218.0"), true);
  assert.equal(isSupportedTraeVersion("1.0.0"), true);
  assert.equal(isSupportedTraeHelp("Start the ACP server over stdio\nUsage: traecli acp serve [OPTIONS]"), true);
  assert.equal(isSupportedTraeHelp("Usage: node [options] script.js"), false);
});

test("trae probe rejects node binary", async () => {
  const adapter = createTraeAdapter();
  const probed = await adapter.probe(process.execPath);
  assert.equal(probed.available, false);
});

test("trae location, shareLogin and loginStatus reject empty {} config.json and support cli/auth.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-trae-test-"));
  const nativeDir = join(dir, "native");
  const harnessDir = join(dir, "isolated");
  await mkdir(nativeDir, { recursive: true });
  await mkdir(harnessDir, { recursive: true });
  await writeFile(join(nativeDir, "config.json"), "{}\n");

  try {
    const adapter = createTraeAdapter();
    const installation = {
      targetId: TRAE_TARGET_ID,
      displayName: "Trae CLI",
      kind: "cli" as const,
      entryPath: "/usr/local/bin/traecli",
      version: "0.218.0",
      available: true,
    };
    const nativeLoc = await adapter.resolveLocation({ installation, harnessDir: nativeDir });
    assert.equal((await adapter.loginStatus({ installation, environment: nativeLoc.environment })).state, "logged-out");
    await assert.rejects(adapter.shareLogin({ nativeDir, harnessDir }), (err: { details?: { code?: string } }) => err.details?.code === "LOGIN_REQUIRED");

    // auth_mode-only auth.json without any token/credential keys must NOT count as logged-in.
    await mkdir(join(nativeDir, "cli"), { recursive: true });
    await writeFile(join(nativeDir, "cli", "auth.json"), '{"auth_mode":"account"}\n');
    assert.equal((await adapter.loginStatus({ installation, environment: nativeLoc.environment })).state, "logged-out");
    await assert.rejects(adapter.shareLogin({ nativeDir, harnessDir }), (err: { details?: { code?: string } }) => err.details?.code === "LOGIN_REQUIRED");

    // Official Trae 0.218.0 account storage layout: $TRAE_HOME/cli/auth.json
    await writeFile(join(nativeDir, "cli", "auth.json"), '{"auth_mode":"account","access_token":"tok-123"}\n');

    const loc = await adapter.resolveLocation({ installation, harnessDir });
    assert.equal(loc.environment.env?.TRAE_HOME, harnessDir);
    assert.equal(loc.environment.env?.TRAECLI_HOME, join(harnessDir, "cli"));
    await adapter.shareLogin({ nativeDir, harnessDir });
    assert.equal((await stat(join(harnessDir, "cli", "auth.json"))).isFile(), true);
    assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");

    // Native resolveLocation keeps TRAE_HOME and TRAECLI_HOME independent (default native omits TRAECLI_HOME).
    const prevTraeHome = process.env.TRAE_HOME;
    const prevTraeCliHome = process.env.TRAECLI_HOME;
    process.env.TRAE_HOME = nativeDir;
    delete process.env.TRAECLI_HOME;
    try {
      const defaultNativeLoc = await adapter.resolveLocation({ installation });
      assert.equal(defaultNativeLoc.nativeDir, nativeDir);
      assert.equal(defaultNativeLoc.environment.env?.TRAE_HOME, nativeDir);
      assert.equal(defaultNativeLoc.environment.env?.TRAECLI_HOME, undefined);
      assert.equal((await adapter.loginStatus({ installation, environment: defaultNativeLoc.environment })).state, "logged-in");

      // Explicit TRAECLI_HOME override points directly at the CLI dir (where auth.json lives).
      const customCliDir = join(dir, "custom-trae-cli");
      await mkdir(customCliDir, { recursive: true });
      await writeFile(join(customCliDir, "auth.json"), '{"access_token":"tok-cli"}\n');
      process.env.TRAECLI_HOME = customCliDir;
      const envNativeLoc = await adapter.resolveLocation({ installation });
      assert.equal(envNativeLoc.environment.env?.TRAECLI_HOME, customCliDir);
      assert.equal((await adapter.loginStatus({ installation, environment: envNativeLoc.environment })).state, "logged-in");
    } finally {
      if (prevTraeHome === undefined) delete process.env.TRAE_HOME;
      else process.env.TRAE_HOME = prevTraeHome;
      if (prevTraeCliHome === undefined) delete process.env.TRAECLI_HOME;
      else process.env.TRAECLI_HOME = prevTraeCliHome;
    }

    assert.equal(
      (await adapter.loginStatus({ installation, environment: { env: { DOUBAO_API_KEY: "ark-test" } } })).state,
      "logged-in",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("trae prepareLaunch emits -c custom provider overrides for openai-chat and anthropic-messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-trae-plan-"));
  try {
    const adapter = createTraeAdapter();
    const oai = await adapter.prepareLaunch({
      entryPath: "/usr/local/bin/traecli",
      cwd: dir,
      action: "new",
      model: "example-org/shiko-test-model",
      modelEndpoint: {
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:4001/v1",
        apiKey: "sk-oai",
        defaultModelId: "example-org/shiko-test-model",
      },
    });
    assert.deepEqual(oai.args.slice(0, 2), ["acp", "serve"]);
    assert.ok(oai.args.includes('model="example-org/shiko-test-model"'));
    assert.ok(oai.args.includes('model_providers.shiko_gateway.wire_api="chat_completions"'));
    assert.ok(oai.args.includes('model_providers.shiko_gateway.base_url="http://127.0.0.1:4001/v1"'));
    assert.equal(oai.env.VORTEX_TRAE_MODEL_KEY, "sk-oai");

    const anth = await adapter.prepareLaunch({
      entryPath: "/usr/local/bin/traecli",
      cwd: dir,
      action: "new",
      model: "example-org/shiko-test-model",
      modelEndpoint: {
        protocol: "anthropic-messages",
        baseUrl: "http://127.0.0.1:4002",
        apiKey: "sk-anth",
        defaultModelId: "example-org/shiko-test-model",
      },
    });
    assert.ok(anth.args.includes('model_providers.shiko_gateway.wire_api="anthropic_messages"'));
    assert.equal(anth.env.VORTEX_TRAE_MODEL_KEY, "sk-anth");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("trae probe, openSession (with systemPrompt + extraDirs), offline readHistory, and resume replay work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-trae-acp-"));
  const extra = join(dir, "extra-repo");
  await mkdir(extra, { recursive: true });
  const fakeCli = join(dir, "traecli");
  await writeFile(fakeCli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("traecli 0.218.0\\ninstallation: public");
  process.exit(0);
}
if (process.argv.includes("--help")) {
  console.log("Start the ACP server over stdio\\nUsage: traecli acp serve [OPTIONS]");
  process.exit(0);
}
const isAppServer = process.argv[2] === "app-server";
if (!isAppServer && (process.argv[2] !== "acp" || process.argv[3] !== "serve")) process.exit(2);
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let seenSystemPrompt = null;
let seenExtraDirs = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (isAppServer && msg.method === "initialize") {
    send({ id: msg.id, result: {} });
  } else if (isAppServer && msg.method === "thread/read") {
    send({ id: msg.id, result: { thread: { id: msg.params.threadId, cwd: ${JSON.stringify(dir)}, path: null } } });
  } else if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {}, systemPrompt: {}, additionalDirectories: {} },
        },
      },
    });
  } else if (msg.method === "session/new") {
    seenSystemPrompt = msg.params.systemPrompt;
    seenExtraDirs = msg.params.additionalDirectories;
    send({ id: msg.id, result: { sessionId: "trae-s1", configOptions: [{ id: "model", currentValue: "doubao-seed-1.6", options: [{ value: "doubao-seed-1.6" }] }] } });
  } else if (msg.method === "session/load") {
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ping" } } } });
    send({ method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong from trae" } } } });
    send({ id: msg.id, result: { configOptions: [{ id: "model", currentValue: "doubao-seed-1.6" }] } });
  } else if (msg.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "trae-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ seenSystemPrompt, seenExtraDirs }) } } } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});

`);
  await chmod(fakeCli, 0o755);

  try {
    const adapter = createTraeAdapter();
    const probed = await adapter.probe(fakeCli);
    assert.equal(probed.available, true);
    assert.equal(probed.version, "0.218.0");

    const session = await adapter.openSession({
      entryPath: fakeCli,
      cwd: dir,
      action: "new",
      model: "doubao-seed-1.6",
      systemPrompt: "TRAE_ID_MARK",
      extraDirs: [extra],
    });
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    const body = JSON.parse(turn.text ?? "{}") as {
      seenSystemPrompt: { mode: string; content: Array<{ text: string }> };
      seenExtraDirs: string[];
    };
    assert.equal(body.seenSystemPrompt.mode, "append");
    assert.equal(body.seenSystemPrompt.content[0]?.text, "TRAE_ID_MARK");
    assert.deepEqual(body.seenExtraDirs, [extra]);
    await session.close();

    const offline = await adapter.readHistory({ entryPath: fakeCli, cwd: dir, nativeSessionId: "trae-s1" });
    assert.equal(offline.messages.length, 2);

    const resumed = await adapter.openSession({
      entryPath: fakeCli,
      cwd: dir,
      action: "resume",
      nativeSessionId: "trae-s1",
    });
    assert.equal((await resumed.history?.())?.messages.length, 2);
    await resumed.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Trae finds both generations of history and replays a moved project's rollout in a disposable profile", async t => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-trae-rollout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, ".trae"), current = join(home, "cli"), custom = join(dir, "separate");
  const env = { TRAE_HOME: home };
  const subdir = join("sessions", "2026", "12", "01");
  await mkdir(join(home, subdir), { recursive: true });
  assert.deepEqual(await traeArchiveHomes(env), [home]);
  await mkdir(join(current, "sessions"), { recursive: true });
  assert.deepEqual(await traeArchiveHomes(env), [current, home]);
  assert.deepEqual(await traeArchiveHomes({ ...env, TRAECLI_HOME: custom }), [custom]);
  const rollout = join(home, subdir, "rollout-1.jsonl");
  await writeFile(rollout, "archived conversation\n");
  let temporaryHome: string | undefined;
  await assert.rejects(withTraeArchiveCopy({ home, rollout, cwd: join(dir, "old-project") }, async (environment, cwd) => {
    temporaryHome = environment.homeDir;
    const copy = join(environment.env!.TRAECLI_HOME, subdir, "rollout-1.jsonl");
    assert.equal(await readFile(copy, "utf8"), "archived conversation\n");
    assert.equal((await stat(cwd)).isDirectory(), true);
    await writeFile(copy, "vendor replay metadata\n");
    throw new Error("replay stopped");
  }), /replay stopped/);
  await assert.rejects(stat(temporaryHome!), { code: "ENOENT" });
  assert.equal(await readFile(rollout, "utf8"), "archived conversation\n");

  // Legacy Round-3 member profile with rollouts directly under <profile>/sessions also gets <profile>/auth.json on shareLogin.
  const nativeAuthDir = join(dir, "native-trae");
  const legacyMember = join(dir, "legacy-member");
  await mkdir(join(nativeAuthDir, "cli"), { recursive: true });
  await mkdir(join(legacyMember, "sessions"), { recursive: true });
  await writeFile(join(nativeAuthDir, "cli", "auth.json"), '{"access_token":"tok-legacy"}\n');
  const adapter = createTraeAdapter();
  const prevTraeHome = process.env.TRAE_HOME;
  const prevTraeCliHome = process.env.TRAECLI_HOME;
  process.env.TRAE_HOME = nativeAuthDir;
  delete process.env.TRAECLI_HOME;
  try {
    await adapter.shareLogin({ nativeDir: nativeAuthDir, harnessDir: legacyMember });
    assert.equal((await stat(join(legacyMember, "cli", "auth.json"))).isFile(), true);
    assert.equal((await stat(join(legacyMember, "auth.json"))).isFile(), true);

    // Both dotfile sources and links recorded by the old adapter become independent files.
    const dotfilesToml = join(dir, "dotfiles-traecli.toml");
    await writeFile(dotfilesToml, 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n');
    await symlink(dotfilesToml, join(nativeAuthDir, "traecli.toml"));
    const oldTarget = await realpath(dotfilesToml);
    await symlink(oldTarget, join(legacyMember, "traecli.toml"));
    await writeFile(join(legacyMember, ".shiko-shared-config.json"), JSON.stringify({ "traecli.toml": oldTarget }));
    await adapter.shareLogin({ nativeDir: nativeAuthDir, harnessDir: legacyMember });
    assert.ok((await lstat(join(legacyMember, "traecli.toml"))).isFile());
    assert.deepEqual(await readFile(join(legacyMember, "traecli.toml")), await readFile(dotfilesToml));

    // Member with its own traecli.toml file is never overwritten.
    const memberOwnFile = join(dir, "member-own-file");
    await mkdir(memberOwnFile, { recursive: true });
    await writeFile(join(memberOwnFile, "traecli.toml"), 'approval_policy = "on-request"\n');
    await adapter.shareLogin({ nativeDir: nativeAuthDir, harnessDir: memberOwnFile });
    assert.equal((await lstat(join(memberOwnFile, "traecli.toml"))).isSymbolicLink(), false);
    assert.equal(await readFile(join(memberOwnFile, "traecli.toml"), "utf8"), 'approval_policy = "on-request"\n');

    // Even a link to the exact same dotfile belongs to the member when it has no ownership record.
    const memberOwnLink = join(dir, "member-own-link");
    const memberCliLink = join(memberOwnLink, "cli", "traecli.toml");
    const customToml = join(dir, "member-custom.toml");
    await writeFile(customToml, 'model = "custom"\n');
    await mkdir(join(memberOwnLink, "cli"), { recursive: true });
    await symlink(oldTarget, join(memberOwnLink, "traecli.toml"));
    await symlink(oldTarget, join(nativeAuthDir, "cli", "traecli.toml"));
    await symlink(customToml, memberCliLink);
    await adapter.shareLogin({ nativeDir: nativeAuthDir, harnessDir: memberOwnLink });
    assert.equal(await readlink(join(memberOwnLink, "traecli.toml")), oldTarget);
    assert.equal(await readlink(memberCliLink), customToml);

    // Removing the native alias removes the clean copy and preserves the member's own link.
    await rm(join(nativeAuthDir, "traecli.toml"));
    await rm(join(nativeAuthDir, "cli", "traecli.toml"));
    await adapter.shareLogin({ nativeDir: nativeAuthDir, harnessDir: legacyMember });
    await adapter.shareLogin({ nativeDir: nativeAuthDir, harnessDir: memberOwnLink });
    await assert.rejects(lstat(join(legacyMember, "traecli.toml")), { code: "ENOENT" });
    assert.equal(await readlink(join(memberOwnLink, "traecli.toml")), oldTarget);
    assert.equal(await readlink(memberCliLink), customToml);
  } finally {
    if (prevTraeHome === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = prevTraeHome;
    if (prevTraeCliHome === undefined) delete process.env.TRAECLI_HOME;
    else process.env.TRAECLI_HOME = prevTraeCliHome;
  }
});

test("Trae refreshes untouched native config copies and keeps member edits local", async t => {
  const root = await mkdtemp(join(tmpdir(), "shiko-trae-config-"));
  const nativeDir = join(root, "native"), cliHome = join(root, "custom-cli"), harnessDir = join(root, "member");
  const previousCliHome = process.env.TRAECLI_HOME;
  t.after(async () => {
    if (previousCliHome === undefined) delete process.env.TRAECLI_HOME;
    else process.env.TRAECLI_HOME = previousCliHome;
    await rm(root, { recursive: true, force: true });
  });
  process.env.TRAECLI_HOME = cliHome;
  await Promise.all([mkdir(nativeDir), mkdir(cliHome)]);
  await writeFile(join(cliHome, "auth.json"), '{"access_token":"fixture"}');
  const nativeRoot = join(nativeDir, "traecli.toml"), memberRoot = join(harnessDir, "traecli.toml");
  const nativeCli = join(cliHome, "traecli.toml"), memberCli = join(harnessDir, "cli", "traecli.toml");
  const rootConfig = '# preferences\r\nmodel = "first"\r\n';
  const cliConfig = 'model_reasoning_effort = "low"\n';
  const localEdit = 'model_reasoning_effort = "high"\n';
  await Promise.all([writeFile(nativeRoot, rootConfig), writeFile(nativeCli, cliConfig)]);
  const adapter = createTraeAdapter();
  const share = () => adapter.shareLogin({ nativeDir, harnessDir });

  await Promise.all([share(), share()]);
  assert.deepEqual(await Promise.all([readFile(memberRoot, "utf8"), readFile(memberCli, "utf8")]), [rootConfig, cliConfig]);
  assert.ok((await lstat(memberCli)).isFile());
  await writeFile(memberCli, localEdit);
  assert.equal(await readFile(nativeCli, "utf8"), cliConfig);

  const updatedRoot = 'model = "second"\n';
  await Promise.all([writeFile(nativeRoot, updatedRoot), writeFile(nativeCli, 'model_reasoning_effort = "medium"\n')]);
  await share();
  assert.equal(await readFile(memberRoot, "utf8"), updatedRoot);
  assert.equal(await readFile(memberCli, "utf8"), localEdit);
  await Promise.all([rm(nativeRoot), rm(nativeCli)]);
  await share();
  await assert.rejects(lstat(memberRoot), { code: "ENOENT" });
  assert.equal(await readFile(memberCli, "utf8"), localEdit);
});
