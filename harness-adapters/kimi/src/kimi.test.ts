import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKimiAdapter, KIMI_TARGET_ID, parseKimiVersion } from "./index.js";

test("parseKimiVersion extracts Kimi CLI versions and rejects other tools", () => {
  assert.deepEqual(["kimi 1.2.3\n", "v2.4.1", "opencode v2.3.2"].map(parseKimiVersion), ["1.2.3", "2.4.1", null]);
});

test("kimi probe recognizes CLI, daimon bundle, and arbitrary Kimi.app paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-probe-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cliBin = join(dir, "kimi"), daimonBin = join(dir, "daimon-bundle", "bin", "kimi-daimon");
  const daimonPkg = join(dir, "daimon-bundle", "app", "daimon"), app = join(dir, "vol", "Kimi.app"), badApp = join(dir, "Bad.app");
  const appRes = join(app, "Contents", "Resources", "resources"), appBin = join(appRes, "daimon-bundle", "bin", "kimi-daimon");
  const appPkg = join(appRes, "daimon-bundle", "app", "daimon");
  await Promise.all([join(dir, "daimon-bundle", "bin"), daimonPkg, join(appRes, "daimon-bundle", "bin"), appPkg, badApp].map((p) => mkdir(p, { recursive: true })));
  await Promise.all([
    writeFile(cliBin, "#!/bin/sh\necho 'kimi 2.4.1'\n"), writeFile(daimonBin, "#!/bin/sh\nexit 0\n"), writeFile(appBin, "#!/bin/sh\nexit 0\n"),
    writeFile(join(daimonPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" })),
    writeFile(join(appPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" })),
  ]);
  await Promise.all([cliBin, daimonBin, appBin].map((p) => chmod(p, 0o755)));
  const adapter = createKimiAdapter();
  const [cli, daimon, fromApp, bad] = await Promise.all([adapter.probe(cliBin), adapter.probe(daimonBin), adapter.probe(app), adapter.probe(badApp)]);
  assert.deepEqual([cli.targetId, cli.version, cli.available], [KIMI_TARGET_ID, "2.4.1", true]);
  assert.deepEqual([daimon.version, daimon.available], ["1.0.14", true]);
  const launch = await adapter.prepareLaunch({ entryPath: app, cwd: dir, action: "new" });
  assert.deepEqual([fromApp.available, fromApp.version, fromApp.entryPath, launch.command, launch.args], [true, "1.0.14", appBin, appBin, ["run"]]);
  assert.deepEqual([bad.available, bad.reason], [false, "ENTRY_NOT_EXECUTABLE"]);
});

test("kimi location and loginStatus detect config.toml and API key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-loc-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nativeDir = join(dir, "native"), harnessDir = join(dir, "member"), adapter = createKimiAdapter();
  await Promise.all([mkdir(nativeDir, { recursive: true }), mkdir(harnessDir, { recursive: true })]);
  await writeFile(join(nativeDir, "config.toml"), "default_model = \"kimi-k2\"\n", { mode: 0o600 });
  const installation = { targetId: KIMI_TARGET_ID, displayName: "Kimi (Desktop / CLI)", kind: "cli" as const, entryPath: "/usr/local/bin/kimi", version: "2.4.1", available: true };
  const loc = await adapter.resolveLocation({ installation, harnessDir });
  assert.equal(loc.environment.env?.KIMI_SHARE_DIR, harnessDir);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
});
