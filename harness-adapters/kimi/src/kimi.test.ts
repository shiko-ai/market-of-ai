import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createKimiAdapter, KIMI_TARGET_ID, parseKimiVersion } from "./index.js";

test("parseKimiVersion extracts Kimi CLI versions and rejects other tools", () => {
  assert.equal(parseKimiVersion("kimi 1.2.3\n"), "1.2.3");
  assert.equal(parseKimiVersion("v2.4.1"), "2.4.1");
  assert.equal(parseKimiVersion("opencode v2.3.2"), null);
});

test("kimi probe recognizes both standalone CLI and daimon bundle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-probe-test-"));
  try {
    const cliBin = join(dir, "kimi");
    await writeFile(cliBin, "#!/bin/sh\necho 'kimi 2.4.1'\n");
    await chmod(cliBin, 0o755);

    const daimonBinDir = join(dir, "daimon-bundle", "bin");
    const daimonPkgDir = join(dir, "daimon-bundle", "app", "daimon");
    await mkdir(daimonBinDir, { recursive: true });
    await mkdir(daimonPkgDir, { recursive: true });
    const daimonBin = join(daimonBinDir, "kimi-daimon");
    await writeFile(daimonBin, "#!/bin/sh\nexit 0\n");
    await chmod(daimonBin, 0o755);
    await writeFile(join(daimonPkgDir, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" }));

    const adapter = createKimiAdapter();
    const cli = await adapter.probe(cliBin);
    assert.equal(cli.targetId, KIMI_TARGET_ID);
    assert.equal(cli.version, "2.4.1");
    assert.equal(cli.available, true);

    const daimon = await adapter.probe(daimonBin);
    assert.equal(daimon.version, "1.0.14");
    assert.equal(daimon.available, true);

    const app = join(dir, "custom-vol", "Kimi.app"), appRes = join(app, "Contents", "Resources", "resources");
    const appBin = join(appRes, "daimon-bundle", "bin", "kimi-daimon"), appPkg = join(appRes, "daimon-bundle", "app", "daimon");
    await Promise.all([mkdir(join(appRes, "daimon-bundle", "bin"), { recursive: true }), mkdir(appPkg, { recursive: true })]);
    await writeFile(appBin, "#!/bin/sh\nexit 0\n"); await chmod(appBin, 0o755);
    await writeFile(join(appPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" }));
    const fromApp = await adapter.probe(app);
    assert.deepEqual([fromApp.available, fromApp.version, fromApp.entryPath], [true, "1.0.14", appBin]);
    const launch = await adapter.prepareLaunch({ entryPath: app, cwd: dir, action: "new" });
    assert.deepEqual([launch.command, launch.args], [appBin, ["run"]]);
    const badApp = join(dir, "Broken.app"); await mkdir(badApp);
    assert.deepEqual([(await adapter.probe(badApp)).available, (await adapter.probe(badApp)).reason], [false, "ENTRY_NOT_EXECUTABLE"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("kimi location and loginStatus detect config.toml and API key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-loc-test-"));
  try {
    const nativeDir = join(dir, "native");
    const harnessDir = join(dir, "member");
    await mkdir(nativeDir, { recursive: true });
    await mkdir(harnessDir, { recursive: true });
    await writeFile(join(nativeDir, "config.toml"), "default_model = \"kimi-k2\"\n", { mode: 0o600 });

    const adapter = createKimiAdapter();
    const installation = {
      targetId: KIMI_TARGET_ID,
      displayName: "Kimi (Desktop / CLI)",
      kind: "cli" as const,
      entryPath: "/usr/local/bin/kimi",
      version: "2.4.1",
      available: true,
    };

    const loc = await adapter.resolveLocation({ installation, harnessDir });
    assert.equal(loc.environment.env?.KIMI_SHARE_DIR, harnessDir);
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
    await adapter.shareLogin({ nativeDir, harnessDir });
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
