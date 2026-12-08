import * as assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessAuthEvent } from "@vortex-of-ai/ai-law-contracts";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
  normalizeSafeAuthUrl,
  parseBrowserAuthUrl,
  parseDeviceCodeOutput,
} from "./index.js";

async function tempDir(t: TestContext, prefix = "cli-auth-core-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeFakeNodeScript(dir: string, name: string, body: string): Promise<string> {
  const script = join(dir, name);
  await writeFile(script, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  await chmod(script, 0o700);
  return script;
}

test("parsers extract device codes, expiry, and browser URLs while stripping ANSI and rejecting unsafe schemes", () => {
  const kimiOut = [
    "\x1b[36mOpening browser for Kimi device login:\x1b[0m https://www.kimi.com/code/authorize_device?user_code=FRQC-F6XI",
    "If the browser did not open, paste the URL above and enter code: FRQC-F6XI",
    "Code expires in 1800s.",
  ].join("\n");
  assert.deepEqual(parseDeviceCodeOutput(kimiOut), {
    kind: "device-code",
    verificationUri: "https://www.kimi.com/code/authorize_device?user_code=FRQC-F6XI",
    userCode: "FRQC-F6XI",
    expiresInSec: 1800,
  });

  const mcodeOut = "Open: https://account.minimax.cn/oauth-authorize?user_code=CHSZ-BCPM\nCode: CHSZ-BCPM\n";
  assert.deepEqual(parseDeviceCodeOutput(mcodeOut), {
    kind: "device-code",
    verificationUri: "https://account.minimax.cn/oauth-authorize?user_code=CHSZ-BCPM",
    userCode: "CHSZ-BCPM",
  });

  assert.deepEqual(
    parseBrowserAuthUrl("Open this URL:\nhttps://chat.z.ai/api/oauth/authorize?state=abc.\n"),
    { kind: "browser", authUrl: "https://chat.z.ai/api/oauth/authorize?state=abc" },
  );
  assert.equal(parseBrowserAuthUrl("http://127.0.0.1:60558/?token=abc"), undefined);
  assert.deepEqual(
    parseBrowserAuthUrl("dsh web: http://127.0.0.1:60558/?token=abc\n", { allowHttpLoopback: true }),
    { kind: "browser", authUrl: "http://127.0.0.1:60558/?token=abc" },
  );
  assert.equal(normalizeSafeAuthUrl("https://user:pass@example.com/auth"), undefined);
  assert.equal(normalizeSafeAuthUrl("javascript:alert(1)"), undefined);
});

test("ensureIsolatedAuthDir, hardenSecretFiles, and clearIsolatedAuthArtifacts enforce 0700/0600 and block native/escaping paths", async (t) => {
  const root = await tempDir(t);
  const nativeDir = join(root, "native");
  const accountDir = join(root, "account");
  const outsideFile = join(root, "outside.secret");
  await mkdir(nativeDir, { recursive: true });
  await mkdir(accountDir, { recursive: true });
  await writeFile(outsideFile, "do-not-touch", { mode: 0o644 });

  await assert.rejects(ensureIsolatedAuthDir(nativeDir, nativeDir), /private profile/);

  const verified = await ensureIsolatedAuthDir(accountDir, nativeDir);
  assert.equal(verified, accountDir);
  if (process.platform !== "win32") {
    assert.equal((await stat(accountDir)).mode & 0o777, 0o700);
  }

  await mkdir(join(accountDir, "sub"), { recursive: true });
  await writeFile(join(accountDir, "auth.json"), '{"token":"x"}', { mode: 0o644 });
  await writeFile(join(accountDir, "sub", "cred.json"), '{"token":"y"}', { mode: 0o644 });
  await symlink(outsideFile, join(accountDir, "sym.json"));

  await hardenSecretFiles(accountDir, ["auth.json", "sub", "sym.json", "../outside.secret"]);
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "auth.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(accountDir, "sub"))).mode & 0o777, 0o700);
    assert.equal((await stat(join(accountDir, "sub", "cred.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(outsideFile)).mode & 0o777, 0o644);
  }

  await assert.rejects(
    clearIsolatedAuthArtifacts(accountDir, nativeDir, ["../outside.secret"]),
    /escaped its private profile/,
  );
  await clearIsolatedAuthArtifacts(accountDir, nativeDir, ["auth.json", "sub", "sym.json"]);
  assert.equal(await lstat(join(accountDir, "auth.json")).catch(() => undefined), undefined);
  assert.equal(await lstat(join(accountDir, "sub")).catch(() => undefined), undefined);
  assert.equal(await readFile(outsideFile, "utf8"), "do-not-touch");
});

test("CliAuthManager runs device-code flow, invokes onCompleted, and supports clean process-tree cancellation", async (t) => {
  const root = await tempDir(t);
  const manager = new CliAuthManager();
  t.after(() => manager.dispose());

  const events: HarnessAuthEvent[] = [];
  manager.onEvent((ev) => events.push(ev));

  const doneScript = await writeFakeNodeScript(root, "fake-login-ok.mjs", `
    process.stdout.write("Open: https://example.com/device?user_code=ABCD-1234\\nCode: ABCD-1234\\nCode expires in 600s.\\n");
    setTimeout(() => process.exit(0), 60);
  `);
  let completedHookCalled = false;
  const started = await manager.startProcessFlow({
    command: doneScript,
    args: [],
    env: { ...process.env } as Record<string, string>,
    mode: "device-code",
    parse: (raw) => parseDeviceCodeOutput(raw),
    onCompleted: async () => { completedHookCalled = true; },
  });
  assert.equal(started.kind, "device-code");
  assert.equal(started.userCode, "ABCD-1234");
  assert.equal(started.expiresInSec, 600);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(completedHookCalled, true);
  assert.deepEqual(events, [{ flowId: started.flowId, state: "completed" }]);

  // Cancellation must kill the running process tree cleanly.
  const hangScript = await writeFakeNodeScript(root, "fake-login-hang.mjs", `
    console.log("Open this URL:\\nhttps://example.com/oauth/authorize?state=xyz");
    setInterval(() => {}, 10_000);
  `);
  const browserLog = join(root, "browser.log");
  const fakeBrowser = await writeFakeNodeScript(root, "fake-browser.mjs", `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(browserLog)}, process.argv[2] ?? "");
  `);
  const browserStarted = await manager.startProcessFlow({
    command: hangScript,
    args: [],
    env: { ...process.env } as Record<string, string>,
    mode: "browser",
    parse: (raw) => parseBrowserAuthUrl(raw),
    browserLauncherPath: fakeBrowser,
    openCapturedUrl: true,
  });
  assert.equal(browserStarted.kind, "browser");
  assert.equal(browserStarted.authUrl, "https://example.com/oauth/authorize?state=xyz");
  assert.equal(await readFile(browserLog, "utf8"), "https://example.com/oauth/authorize?state=xyz");
  assert.deepEqual(await manager.cancel(browserStarted.flowId), { cancelled: true });
  assert.deepEqual(await manager.cancel(browserStarted.flowId), { cancelled: false });
  assert.equal(events.at(-1)?.state, "cancelled");
});

test("CliAuthManager web-watcher mode completes and stops server as soon as credentials appear", async (t) => {
  const root = await tempDir(t);
  const marker = join(root, ".credentials.yaml");
  const manager = new CliAuthManager();
  t.after(() => manager.dispose());
  const events: HarnessAuthEvent[] = [];
  manager.onEvent((ev) => events.push(ev));

  const webScript = await writeFakeNodeScript(root, "fake-web.mjs", `
    console.log("dsh web: http://127.0.0.1:43210/?token=test-token");
    setInterval(() => {}, 10_000);
  `);
  const started = await manager.startProcessFlow({
    command: webScript,
    args: [],
    env: { ...process.env } as Record<string, string>,
    mode: "web-watcher",
    parse: (raw) => parseBrowserAuthUrl(raw, { allowHttpLoopback: true }),
    pollIntervalMs: 30,
    isAuthenticated: async () => Boolean(await stat(marker).catch(() => undefined)),
  });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "http://127.0.0.1:43210/?token=test-token");
  await writeFile(marker, "version: 1\nrecords:\n  deepseek-account-platform:default:\n    token: ok\n", { mode: 0o600 });
  for (let i = 0; i < 40 && !events.length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(events, [{ flowId: started.flowId, state: "completed" }]);
});

test("CliAuthManager ACP auth flow captures authUrl notification and completes cleanly", async (t) => {
  const root = await tempDir(t);
  const manager = new CliAuthManager();
  t.after(() => manager.dispose());
  const events: HarnessAuthEvent[] = [];
  manager.onEvent((ev) => events.push(ev));

  const acpScript = await writeFakeNodeScript(root, "fake-acp-auth.mjs", `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "external", name: "Login" }] } }));
      } else if (msg.method === "authenticate") {
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "_codebuddy.ai/authUrl", params: { authUrl: "https://copilot.tencent.com/login?state=123" } }));
        setTimeout(() => {
          console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { _meta: {} } }));
        }, 80);
      }
    });
  `);
  const started = await manager.startAcpAuthFlow({
    command: acpScript,
    args: [],
    cwd: root,
    env: { ...process.env } as Record<string, string>,
    label: "FakeCodeBuddy",
    methodId: "external",
    authUrlNotification: "_codebuddy.ai/authUrl",
  });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "https://copilot.tencent.com/login?state=123");
  for (let i = 0; i < 40 && !events.length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(events, [{ flowId: started.flowId, state: "completed" }]);
});
