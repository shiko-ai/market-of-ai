import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthEvent, HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { createTraeAdapter, TRAE_TARGET_ID } from "./index.js";

test("trae international isolated browser auth uses file store, keeps detect/launch false, hardens 0600, and logs out", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "trae-intl-auth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeCli = join(root, "fake-traecli");
  await writeFile(
    fakeCli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const cliHome = process.env.TRAECLI_HOME;
const args = process.argv.slice(2);
if (args.includes("login") && args.includes('cli_auth_credentials_store="file"')) {
  process.stdout.write("Authorize in browser:\\nhttps://trae.ai/authorization?state=intl\\n");
  setTimeout(() => {
    fs.mkdirSync(cliHome, { recursive: true });
    fs.writeFileSync(path.join(cliHome, "auth.json"), JSON.stringify({ access_token: "trae-intl-tok" }), { mode: 0o644 });
    process.exit(0);
  }, 50);
} else if (args.includes("logout")) {
  fs.rmSync(path.join(cliHome, "auth.json"), { force: true });
  process.exit(0);
} else {
  process.exit(1);
}
`,
    { mode: 0o755 },
  );
  await chmod(fakeCli, 0o755);

  const adapter = createTraeAdapter();
  assert.equal(adapter.capabilities.detect, false);
  assert.equal(adapter.capabilities.launch, false);
  assert.equal(adapter.capabilities.identityLogin, true);
  const installation: HarnessInstallation = {
    targetId: TRAE_TARGET_ID,
    displayName: adapter.displayName,
    kind: "cli",
    entryPath: fakeCli,
    version: "0.219.0",
    available: true,
  };

  const accountDir = join(root, "account-a");
  await mkdir(accountDir, { recursive: true });
  const loc = await adapter.resolveLocation({ installation, identityProfileDir: accountDir });
  const events: HarnessAuthEvent[] = [];
  const off = adapter.onAuthEvent((ev) => events.push(ev));
  t.after(off);

  const started = await adapter.authStart({ installation, environment: loc.environment });
  assert.equal(started.kind, "browser");
  assert.equal(started.authUrl, "https://trae.ai/authorization?state=intl");

  await new Promise((r) => setTimeout(r, 250));
  assert.equal(events.find((e) => e.flowId === started.flowId)?.state, "completed");
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-in");
  if (process.platform !== "win32") {
    assert.equal((await stat(join(accountDir, "cli", "auth.json"))).mode & 0o777, 0o600);
  }

  await adapter.authLogout({ installation, environment: loc.environment });
  assert.equal((await adapter.loginStatus({ installation, environment: loc.environment })).state, "logged-out");
});
