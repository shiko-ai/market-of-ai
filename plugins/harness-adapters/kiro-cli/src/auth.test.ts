import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createKiroCliAdapter, KIRO_CLI_TARGET_ID } from "./index.js";

test("kiro-cli isolated device-code login, whoami status, hardening, and logout work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kiro-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeKiro = join(root, "fake-kiro-cli");
  await writeFile(
    fakeKiro,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.KIRO_HOME;
const authFile = path.join(home, "auth.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("Visit https://view.awsapps.com/start and enter code: KIRO-8899\\n");
  setTimeout(() => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ token: "kiro-tok" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "whoami") {
  if (fs.existsSync(authFile)) {
    process.stdout.write("Logged in as builder@aws.example.com\\n");
    process.exit(0);
  }
  process.stdout.write("Not logged in\\n");
  process.exit(1);
} else if (args[0] === "logout") {
  fs.rmSync(authFile, { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeKiro, 0o755);

  const adapter = createKiroCliAdapter();
  const installation: HarnessInstallation = {
    targetId: KIRO_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeKiro,
    version: "1.24.0",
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
  assert.equal(started.verificationUri, "https://view.awsapps.com/start");
  assert.equal(started.userCode, "KIRO-8899");

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "builder@aws.example.com",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "auth.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
