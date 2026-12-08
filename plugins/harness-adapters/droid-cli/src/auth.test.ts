import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createDroidCliAdapter, DROID_CLI_TARGET_ID } from "./index.js";

test("droid-cli isolated browser login, hardening, status, and logout work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "droid-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeDroid = join(root, "fake-droid");
  await writeFile(
    fakeDroid,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const authFile = path.join(process.env.HOME, ".factory", "auth.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("Sign in at https://app.factory.ai/auth/cli?code=xyz\\n");
  setTimeout(() => {
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ accessToken: "fac-tok", email: "eng@factory.ai" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "logout") {
  fs.rmSync(authFile, { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeDroid, 0o755);

  const adapter = createDroidCliAdapter();
  const installation: HarnessInstallation = {
    targetId: DROID_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeDroid,
    version: "0.14.2",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "https://app.factory.ai/auth/cli?code=xyz");

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "eng@factory.ai",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, ".factory", "auth.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
