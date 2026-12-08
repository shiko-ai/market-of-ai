import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { COPILOT_CLI_TARGET_ID, createCopilotCliAdapter } from "./index.js";

test("copilot-cli isolated device-code login, permission hardening, status, and logout work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "copilot-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeCopilot = join(root, "fake-copilot");
  await writeFile(
    fakeCopilot,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.COPILOT_HOME;
const hosts = path.join(home, "hosts.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("Open https://github.com/login/device and enter code: ABCD-1234 (expires in 900s)\\n");
  setTimeout(() => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(hosts, JSON.stringify({ "github.com": { user: "octocat", oauth_token: "gho_test" } }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "logout") {
  fs.rmSync(hosts, { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeCopilot, 0o755);

  const adapter = createCopilotCliAdapter();
  const installation: HarnessInstallation = {
    targetId: COPILOT_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCopilot,
    version: "1.0.122",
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
  assert.equal(started.verificationUri, "https://github.com/login/device");
  assert.equal(started.userCode, "ABCD-1234");
  assert.equal(started.expiresInSec, 900);

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "octocat",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "hosts.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
