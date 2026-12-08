import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createZcodeAdapter, ZCODE_TARGET_ID } from "./index.js";

test("zcode isolated browser OAuth captures URL, launches isolated browser, hardens credentials, and logs out cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zcode-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const browserLog = join(root, "opened-url.txt");
  const fakeBrowser = join(root, "fake-browser");
  await writeFile(
    fakeBrowser,
    `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(browserLog)}, process.argv[2] || "");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBrowser, 0o755);

  const fakeCli = join(root, "fake-zcode.cjs");
  await writeFile(
    fakeCli,
    `const fs = require("node:fs");
const path = require("node:path");
const storageDir = process.env.ZCODE_STORAGE_DIR;
if (process.argv[2] === "login" && process.argv.includes("--no-browser")) {
  process.stdout.write("Open this URL to sign in:\\nhttps://chat.z.ai/api/oauth/authorize?client_id=zcode&state=ok\\n");
  setTimeout(() => {
    fs.mkdirSync(path.join(storageDir, "v2"), { recursive: true });
    fs.writeFileSync(
      path.join(storageDir, "v2", "credentials.json"),
      JSON.stringify({ "oauth:z:token": { access_token: "tok" }, "oauth:z:user_info": { email: "dev@z.ai" } }),
      { mode: 0o644 },
    );
    process.exit(0);
  }, 50);
} else if (process.argv[2] === "logout") {
  fs.rmSync(path.join(storageDir, "v2", "credentials.json"), { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeCli, 0o755);

  const adapter = createZcodeAdapter();
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: ZCODE_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCli,
    version: "0.16.5",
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
  assert.equal(started.authUrl, "https://chat.z.ai/api/oauth/authorize?client_id=zcode&state=ok");
  assert.equal(await readFile(browserLog, "utf8"), started.authUrl);

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), {
    state: "logged-in",
    accountLabel: "dev@z.ai",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, ".zcode", "v2", "credentials.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");
});
