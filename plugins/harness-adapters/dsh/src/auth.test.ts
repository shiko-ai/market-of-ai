import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createDshAdapter, DSH_TARGET_ID } from "./index.js";

test("dsh isolated web-watcher auth launches isolated browser, watches .credentials.yaml, hardens 0600, and logs out", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dsh-auth-test-"));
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

  const fakeDsh = join(root, "fake-dsh");
  await writeFile(
    fakeDsh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const home = process.env.DSH_HOME;
if (process.argv.includes("--profile") && process.argv.includes("web")) {
  // Write an empty stub first to ensure watcher ignores empty YAML.
  fs.writeFileSync(path.join(home, ".credentials.yaml"), "version: 1\\nrecords: {}\\n", { mode: 0o644 });
  process.stdout.write("dsh web: http://127.0.0.1:43210/?token=test-tok\\n");
  setTimeout(() => {
    fs.writeFileSync(
      path.join(home, ".credentials.yaml"),
      "version: 1\\nrecords:\\n  deepseek-account-platform:default:\\n    token: ok\\n",
      { mode: 0o644 },
    );
  }, 150);
  setInterval(() => {}, 1000);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeDsh, 0o755);

  const adapter = createDshAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: DSH_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeDsh,
    version: "0.2.2-rc.5",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");

  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment, browserLauncherPath: fakeBrowser });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "http://127.0.0.1:43210/?token=test-tok");
  assert.equal(await readFile(browserLog, "utf8"), started.authUrl);

  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !events.some((e) => e.flowId === started.flowId)) {
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, ".credentials.yaml"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");
});
