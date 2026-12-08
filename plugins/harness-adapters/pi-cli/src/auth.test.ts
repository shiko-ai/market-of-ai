import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createPiCliAdapter, PI_CLI_TARGET_ID } from "./index.js";

test("pi-cli isolated terminal auth, auth.json hardening, status, and logout work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createPiCliAdapter();
  const installation: HarnessInstallation = {
    targetId: PI_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "fake-pi"),
    version: "0.73.1",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, ["--agent-dir", accountDir]);

  const authFile = join(accountDir, "auth.json");
  await writeFile(authFile, JSON.stringify({ anthropic: { type: "oauth", access: "tok-1" } }), { mode: 0o644 });

  await adapter.authStart({ installation, environment: loc.environment });
  if (process.platform !== "win32") {
    assert.equal((await stat(authFile)).mode & 0o777, 0o600);
  }
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "anthropic",
  });

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
