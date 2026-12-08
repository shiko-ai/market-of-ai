import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createVibeCliAdapter, VIBE_CLI_TARGET_ID } from "./index.js";

test("vibe-cli isolated terminal auth, hardening, status, and logout work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vibe-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createVibeCliAdapter();
  const installation: HarnessInstallation = {
    targetId: VIBE_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "vibe-acp"),
    version: "1.3.0",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, ["--setup"]);

  const envFile = join(accountDir, ".env");
  await writeFile(envFile, "MISTRAL_API_KEY=mistral-test-tok\n", { mode: 0o644 });

  await adapter.authStart({ installation, environment: loc.environment });
  if (process.platform !== "win32") {
    assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  }
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
