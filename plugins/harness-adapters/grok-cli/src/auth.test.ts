import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createGrokAdapter, GROK_TARGET_ID } from "./index.js";
import { parseGrokQuota } from "./quota.js";

test("grok-cli isolated browser auth, whoami status, logout, and manual usage --json quota work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "grok-auth-test-"));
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

  const fakeGrok = join(root, "fake-grok");
  await writeFile(
    fakeGrok,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.GROK_HOME;
const authFile = path.join(home, "auth.json");
const args = process.argv.slice(2);
if (args[0] === "login" && args.includes("--device-auth")) {
  process.stdout.write("Open this URL in a browser to sign in:\\n  https://cursor.com/loginDeepControl?challenge=abc&surface=grok-build\\nWaiting...\\n");
  setTimeout(() => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ accessToken: "grok-tok", email: "dev@x.ai" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args[0] === "whoami") {
  if (fs.existsSync(authFile)) {
    process.stdout.write(JSON.stringify({ status: "authenticated", isAuthenticated: true, email: "dev@x.ai" }));
  } else {
    process.stdout.write(JSON.stringify({ status: "unauthenticated", isAuthenticated: false }));
  }
  process.exit(0);
} else if (args[0] === "logout") {
  fs.rmSync(authFile, { force: true });
  process.exit(0);
} else if (args[0] === "usage" && args.includes("--json")) {
  process.stdout.write(JSON.stringify({
    planName: "SuperGrok",
    planUsage: { usedPercent: 42.5, usedCents: 425, limitCents: 1000, period: "monthly", resetsAtMs: 1800000000000 },
  }));
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeGrok, 0o755);

  const adapter = createGrokAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  assert.equal(adapter.capabilities.quotaMode, "manual-online");
  const installation: HarnessInstallation = {
    targetId: GROK_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeGrok,
    version: "2.0.13",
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
  assert.equal(started.authUrl, "https://cursor.com/loginDeepControl?challenge=abc&surface=grok-build");
  assert.equal(await readFile(browserLog, "utf8"), started.authUrl);

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@x.ai",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "auth.json"))).mode & 0o777, 0o600);
  }

  // Quota manual-online query
  assert.equal(await adapter.readQuotaOffline({ entryPath: fakeGrok, environment: loc.environment }), null);
  const quota = await adapter.readQuotaOffline({ entryPath: fakeGrok, environment: loc.environment, manual: true });
  assert.equal(quota?.state, "ok");
  assert.equal(quota?.planLabel, "SuperGrok");
  assert.equal(quota?.remaining, 5.75);
  assert.equal(quota?.limit, 10);
  assert.equal(quota?.unit, "usd");
  assert.equal(quota?.windows?.[0]?.key, "30d");
  assert.equal(quota?.windows?.[0]?.usedPercent, 42.5);

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

  // Parser returns null on unparseable or metric-free payloads.
  assert.equal(parseGrokQuota("{}", "2026-01-01T00:00:00.000Z"), null);
  assert.equal(parseGrokQuota("not json", "2026-01-01T00:00:00.000Z"), null);
});
