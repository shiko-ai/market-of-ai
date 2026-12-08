import * as assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createMiniMaxCodeAdapter, MINIMAX_CODE_TARGET_ID } from "./index.js";

test("minimax-code isolated device-code auth enforces 0700/0600 permissions and wipes credentials + plaintext config.yaml on logout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "minimax-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeCli = join(root, "fake-mcode");
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dataDir = process.env.MINIMAX_DATA_DIR;
const args = process.argv.slice(2);
if (args[0] === "login" && args.includes("--no-browser")) {
  process.stdout.write("Open: https://account.minimax.cn/oauth-authorize?user_code=MINI-9876\\nCode: MINI-9876\\nWaiting for authorization…\\n");
  setTimeout(() => {
    fs.mkdirSync(path.join(dataDir, "auth"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "auth.json"), JSON.stringify({ access_token: "mm-tok", email: "user@minimax.io" }), { mode: 0o644 });
    fs.writeFileSync(path.join(dataDir, "config.yaml"), "apiKey: sk-plaintext-must-be-removed\\n", { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "logout") {
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeCli, 0o755);

  const adapter = createMiniMaxCodeAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: MINIMAX_CODE_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCli,
    version: "0.8.4",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment, preferDeviceCode: true });
  assert.equal(started.kind, "device-code");
  assert.equal(started.userCode, "MINI-9876");
  assert.equal(started.verificationUri, "https://account.minimax.cn/oauth-authorize?user_code=MINI-9876");

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "user@minimax.io",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(accountDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(accountDir, "auth.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(accountDir, "config.yaml"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
  assert.equal(await lstat(join(accountDir, "auth.json")).catch(() => undefined), undefined);
  assert.equal(await lstat(join(accountDir, "config.yaml")).catch(() => undefined), undefined);
});
