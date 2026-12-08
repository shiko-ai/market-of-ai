import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createQoderCnAdapter, QODER_CN_TARGET_ID } from "./index.js";

test("qoder-cn isolated browser auth uses QODERCN_CONFIG_DIR, hardens .auth, queries status -o json, and logs out", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qoder-cn-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const browserLog = join(root, "browser.txt");
  const fakeBrowser = join(root, "fake-browser");
  await writeFile(
    fakeBrowser,
    `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(browserLog)}, process.argv[2] || "");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBrowser, 0o755);

  const fakeCli = join(root, "fake-qoderclicn");
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const idx = args.indexOf("--config-dir");
const cfgDir = idx >= 0 ? args[idx + 1] : process.env.QODERCN_CONFIG_DIR;
const authDir = path.join(cfgDir, ".auth");
const tokenFile = path.join(authDir, "token.json");
if (args.includes("login")) {
  process.stdout.write("Open URL: https://qoder.cn/device/selectAccounts?sourceType=CLI&code=cn1\\n");
  setTimeout(() => {
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(tokenFile, JSON.stringify({ token: "qoder-cn-tok" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args.includes("status") && args.includes("json")) {
  if (fs.existsSync(tokenFile)) {
    process.stdout.write(JSON.stringify({ logged_in: true, username: "cn_dev", version: "1.1.106" }));
  } else {
    process.stdout.write(JSON.stringify({ logged_in: false, version: "1.1.106" }));
  }
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeCli, 0o755);

  const adapter = createQoderCnAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: QODER_CN_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCli,
    version: "1.1.106",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment, browserLauncherPath: fakeBrowser });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "https://qoder.cn/device/selectAccounts?sourceType=CLI&code=cn1");
  assert.equal(await readFile(browserLog, "utf8"), started.authUrl);

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "cn_dev",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, ".auth"))).mode & 0o777, 0o700);
    assert.equal((await stat(join(accountDir, ".auth", "token.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
