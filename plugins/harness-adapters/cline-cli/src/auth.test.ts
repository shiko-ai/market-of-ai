import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { CLINE_CLI_TARGET_ID, createClineCliAdapter } from "./index.js";

test("cline-cli isolated terminal auth (`cline auth`), hardening, status, and logout work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cline-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const adapter = createClineCliAdapter();
  const installation: HarnessInstallation = {
    targetId: CLINE_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: join(root, "fake-cline"),
    version: "3.0.76",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "terminal");
  assert.deepEqual(started.terminalArgs, ["auth"]);

  const secretsFile = join(accountDir, "data", "secrets.json");
  await writeFile(secretsFile, JSON.stringify({ clineApiKey: "cline-tok", email: "dev@cline.bot" }), { mode: 0o644 });

  await adapter.authStart({ installation, environment: loc.environment });
  if (process.platform !== "win32") {
    assert.equal((await stat(secretsFile)).mode & 0o777, 0o600);
  }
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@cline.bot",
  });

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
