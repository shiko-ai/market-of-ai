import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { ANTIGRAVITY_CLI_TARGET_ID, createAntigravityCliAdapter } from "./index.js";

test("antigravity-cli supports isolated terminal acp --login flow, detects isolated credentials, and logs out cleanly (without launching real agy)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createAntigravityCliAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  assert.equal(adapter.capabilities.quotaMode, "manual-online");
  const installation: HarnessInstallation = {
    targetId: ANTIGRAVITY_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "fake-agy"),
    version: "1.5.25",
    available: true,
  };

  // Native profile remains honest unknown; isolated account profile reports exact logged-out/logged-in.
  assert.deepEqual(await adapter.loginStatus({}), { state: "unknown" });

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, ["acp", "--login", "--gemini-dir", ".gemini", "--app-data-dir", "antigravity-cli"]);

  // Simulate agy acp --login saving isolated token storage.
  await mkdir(join(accountDir, ".gemini", "antigravity-cli"), { recursive: true });
  await writeFile(join(accountDir, ".gemini", "antigravity-cli", "auth_token.json"), '{"token":"ok"}', { mode: 0o600 });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
