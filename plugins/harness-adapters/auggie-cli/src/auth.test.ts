import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { AUGGIE_CLI_TARGET_ID, createAuggieCliAdapter } from "./index.js";

test("auggie-cli isolated browser login, hardening, status, and logout work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "auggie-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeAuggie = join(root, "fake-auggie");
  await writeFile(
    fakeAuggie,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const sessionFile = path.join(process.env.HOME, ".augment", "session.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("Open https://auth.augmentcode.com/authorize?state=123\\n");
  setTimeout(() => {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, JSON.stringify({ accessToken: "aug-tok", email: "dev@augmentcode.com" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "logout") {
  fs.rmSync(sessionFile, { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeAuggie, 0o755);

  const adapter = createAuggieCliAdapter();
  const installation: HarnessInstallation = {
    targetId: AUGGIE_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeAuggie,
    version: "1.2.3",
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
  assert.equal(started.authUrl, "https://auth.augmentcode.com/authorize?state=123");

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@augmentcode.com",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, ".augment", "session.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
