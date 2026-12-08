import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createQwenCodeAdapter, QWEN_CODE_TARGET_ID } from "./index.js";

test("qwen-code supports terminal account auth, v0.29.5 subscription_credentials.json (0600 copy, non-symlink), and clean logout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qwen-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createQwenCodeAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: QWEN_CODE_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "qwen"),
    version: "0.29.5",
    available: true,
  };

  const accountDir = join(root, "account-a");
  const sessionDir = join(root, "session-a");
  await mkdir(accountDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, []);
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");

  // Simulate Qwen 0.29.5 /auth subscription login output.
  await writeFile(
    join(accountDir, "subscription_credentials.json"),
    JSON.stringify({ access_token: "sub-tok", refresh_token: "sub-ref" }),
    { mode: 0o600 },
  );
  await writeFile(
    join(accountDir, "settings.json"),
    JSON.stringify({ security: { auth: { selectedType: "qwen-subscription" } }, theme: "dark" }),
    { mode: 0o600 },
  );

  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");

  // Sharing login must copy subscription_credentials.json as a regular 0600 file (O_NOFOLLOW compatible).
  await adapter.shareLogin({ nativeDir: join(root, "native"), harnessDir: sessionDir, identityProfileDir: accountDir });
  const sharedSub = join(sessionDir, "subscription_credentials.json");
  const sharedStat = await lstat(sharedSub);
  assert.equal(sharedStat.isFile(), true);
  assert.equal(sharedStat.isSymbolicLink(), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(sharedSub)).mode & 0o777, 0o600);
  }
  const sessionLoc = await adapter.resolveLocation({ installation, harnessDir: sessionDir, identityProfileDir: accountDir });
  assert.equal((await adapter.loginStatus({ installation, environment: sessionLoc.environment })).state, "logged-in");

  // Logout removes subscription credentials and auth settings while keeping non-auth settings safe.
  await adapter.authLogout({ installation, environment: loc.environment });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");
});
