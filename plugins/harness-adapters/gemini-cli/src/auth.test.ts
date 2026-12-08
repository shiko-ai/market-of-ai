import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createGeminiCliAdapter, GEMINI_CLI_TARGET_ID } from "./index.js";

test("gemini-cli isolated identityLogin terminal flow, status detection, permission hardening, and logout work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemini-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createGeminiCliAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: GEMINI_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "fake-gemini"),
    version: "0.72.1",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  // API key environment variable is detected as logged-in without writing disk credentials.
  assert.deepEqual(
    await adapter.loginStatus({
      installation,
      environment: { ...loc.environment, env: { ...loc.environment.env, GEMINI_API_KEY: "test-key" } },
    }),
    { state: "logged-in" },
  );

  // Start terminal auth flow on isolated directory.
  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, []);

  // Simulate OAuth completion in isolated $GEMINI_CLI_HOME/.gemini
  const dotGemini = join(accountDir, ".gemini");
  await writeFile(join(dotGemini, "oauth_creds.json"), JSON.stringify({ access_token: "tok-1", refresh_token: "ref-1" }), { mode: 0o644 });
  await writeFile(join(dotGemini, "google_accounts.json"), JSON.stringify({ active: "dev@example.com" }), { mode: 0o644 });

  // Starting again hardens existing secret files to 0600 on POSIX.
  await adapter.authStart({ installation, environment: loc.environment });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(dotGemini, "oauth_creds.json"))).mode & 0o777, 0o600);
  }
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@example.com",
  });

  // Logout clears isolated OAuth artifacts.
  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
