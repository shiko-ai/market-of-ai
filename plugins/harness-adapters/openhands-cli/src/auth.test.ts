import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createOpenHandsCliAdapter, OPENHANDS_CLI_TARGET_ID } from "./index.js";

test("openhands-cli isolated login, hardening, status, and logout work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "openhands-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeBin = join(root, "fake-openhands");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.OPENHANDS_PERSISTENCE_DIR;
const authFile = path.join(dir, "auth.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("Visit https://app.all-hands.dev/device and enter code: HAND-4321\\n");
  setTimeout(() => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ access_token: "oh-tok", email: "dev@openhands.dev" }), { mode: 0o644 });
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
  await chmod(fakeBin, 0o755);

  const adapter = createOpenHandsCliAdapter();
  const installation: HarnessInstallation = {
    targetId: OPENHANDS_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeBin,
    version: "0.52.0",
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
  assert.equal(started.kind, "device-code");
  assert.equal(started.verificationUri, "https://app.all-hands.dev/device");
  assert.equal(started.userCode, "HAND-4321");

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@openhands.dev",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "auth.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
