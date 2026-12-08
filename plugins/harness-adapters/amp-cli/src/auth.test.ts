import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { AMP_CLI_TARGET_ID, createAmpCliAdapter } from "./index.js";

test("amp-cli isolated browser login, hardening, status, and logout work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "amp-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeAmp = join(root, "fake-amp");
  await writeFile(
    fakeAmp,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const secretsFile = path.join(process.env.XDG_DATA_HOME, "amp", "secrets.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("Open https://ampcode.com/auth/cli?token=abc to log in\\n");
  setTimeout(() => {
    fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
    fs.writeFileSync(secretsFile, JSON.stringify({ "apiKey@https://ampcode.com/": "amp_tok_1", email: "dev@ampcode.com" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "logout") {
  fs.rmSync(secretsFile, { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeAmp, 0o755);

  const adapter = createAmpCliAdapter();
  const installation: HarnessInstallation = {
    targetId: AMP_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeAmp,
    version: "0.0.1796702438-g53683a",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  await mkdir(loc.environment.dataDir!, { recursive: true });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "https://ampcode.com/auth/cli?token=abc");

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@ampcode.com",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "data", "amp", "secrets.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
