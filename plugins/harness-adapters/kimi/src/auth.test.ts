import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createKimiAdapter, KIMI_TARGET_ID } from "./index.js";

test("kimi isolated device-code auth hardens credentials, detects OAuth status, shares login, and logs out cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kimi-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeCli = join(root, "fake-kimi");
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const shareDir = process.env.KIMI_SHARE_DIR;
if (process.argv[2] === "login") {
  process.stdout.write("Open: https://www.kimi.com/code/authorize_device?user_code=KIMI-1234\\nCode expires in 1800s\\n");
  setTimeout(() => {
    fs.mkdirSync(path.join(shareDir, "credentials"), { recursive: true });
    fs.writeFileSync(path.join(shareDir, "credentials", "kimi-code.json"), JSON.stringify({ access_token: "tok_kimi" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeCli, 0o755);

  const adapter = createKimiAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: KIMI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCli,
    version: "2.0.1",
    available: true,
  };

  const accountDir = join(root, "account-a");
  const sessionDir = join(root, "session-a");
  await mkdir(accountDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment, preferDeviceCode: true });
  assert.equal(started.kind, "device-code");
  assert.equal(started.userCode, "KIMI-1234");
  assert.equal(started.expiresInSec, 1800);

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "credentials", "kimi-code.json"))).mode & 0o777, 0o600);
  }

  await adapter.shareLogin({ nativeDir: join(root, "native"), harnessDir: sessionDir, identityProfileDir: accountDir, installation });
  const sessionLoc = await adapter.resolveLocation({ installation, harnessDir: sessionDir, identityProfileDir: accountDir });
  assert.equal((await adapter.loginStatus({ installation, environment: sessionLoc.environment })).state, "logged-in");

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");

  // Desktop daimon entry rejects managed CLI account login.
  const daimonInstall: HarnessInstallation = {
    ...installation,
    entryPath: join(root, "Kimi.app", "Contents", "Resources", "resources", "daimon-bundle", "bin", "kimi-daimon"),
  };
  await assert.rejects(
    adapter.authStart({ installation: daimonInstall, environment: loc.environment }),
    /Kimi Code CLI/,
  );
});
