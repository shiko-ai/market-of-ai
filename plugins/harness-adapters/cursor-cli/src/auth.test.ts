import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createCursorCliAdapter, CURSOR_CLI_TARGET_ID } from "./index.js";

test("cursor-cli isolated browser auth with NO_OPEN_BROWSER, hardening, status, and logout work cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const browserLog = join(root, "browser.txt");
  const fakeBrowser = join(root, "fake-browser");
  await writeFile(
    fakeBrowser,
    `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(browserLog)}, process.argv[2] || "");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBrowser, 0o755);

  const fakeCursor = join(root, "fake-cursor-agent");
  await writeFile(
    fakeCursor,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.HOME;
const authFile = path.join(home, ".cursor", "auth.json");
const args = process.argv.slice(2);
if (args[0] === "login") {
  if (process.env.NO_OPEN_BROWSER !== "1") process.exit(2);
  process.stdout.write("Open https://cursor.com/loginDeepControl?challenge=xyz to sign in\\n");
  setTimeout(() => {
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ accessToken: "cur-tok", email: "dev@cursor.sh" }), { mode: 0o644 });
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
  await chmod(fakeCursor, 0o755);

  const adapter = createCursorCliAdapter();
  const installation: HarnessInstallation = {
    targetId: CURSOR_CLI_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCursor,
    version: "2026.03.11-6dfa30c",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment, browserLauncherPath: fakeBrowser });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "https://cursor.com/loginDeepControl?challenge=xyz");
  assert.equal(await readFile(browserLog, "utf8"), started.authUrl);

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@cursor.sh",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, ".cursor", "auth.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
});
