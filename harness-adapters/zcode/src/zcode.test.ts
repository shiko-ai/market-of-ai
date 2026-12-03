import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createZcodeAdapter, isSupportedZcodeVersion, parseZcodeVersion, ZCODE_TARGET_ID } from "./index.js";

test("parseZcodeVersion and isSupportedZcodeVersion validate ZCode versions", () => {
  assert.equal(parseZcodeVersion("0.16.9\n"), "0.16.9");
  assert.equal(parseZcodeVersion("zcode 1.0.0"), "1.0.0");
  assert.equal(parseZcodeVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedZcodeVersion("0.16.9"), true);
  assert.equal(isSupportedZcodeVersion("1.0.0"), true);
  assert.equal(isSupportedZcodeVersion("0.15.9"), false);
});

test("zcode probe validates supported and unsupported executables", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-probe-test-"));
  try {
    const okBin = join(dir, "zcode-ok");
    const oldBin = join(dir, "zcode-old");
    await writeFile(okBin, "#!/bin/sh\necho '0.16.9'\n");
    await writeFile(oldBin, "#!/bin/sh\necho '0.12.0'\n");
    await chmod(okBin, 0o755);
    await chmod(oldBin, 0o755);

    const adapter = createZcodeAdapter();
    const ok = await adapter.probe(okBin);
    assert.equal(ok.targetId, ZCODE_TARGET_ID);
    assert.equal(ok.version, "0.16.9");
    assert.equal(ok.available, true);

    const old = await adapter.probe(oldBin);
    assert.equal(old.version, "0.12.0");
    assert.equal(old.available, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("zcode location, shareLogin and loginStatus isolate ZCODE_DATA_BASE_DIR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-loc-test-"));
  try {
    const nativeDir = join(dir, "native-zcode");
    const harnessDir = join(dir, "member");
    await mkdir(join(nativeDir, "cli"), { recursive: true });
    await mkdir(harnessDir, { recursive: true });
    await writeFile(join(nativeDir, "cli", "config.json"), "{\"token\":\"demo\"}\n", { mode: 0o600 });

    const adapter = createZcodeAdapter();
    const installation = {
      targetId: ZCODE_TARGET_ID,
      displayName: "ZCode (Desktop / CLI)",
      kind: "cli" as const,
      entryPath: "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
      version: "0.16.9",
      available: true,
    };

    const loc = await adapter.resolveLocation({ installation, harnessDir });
    assert.equal(loc.environment.env?.ZCODE_DATA_BASE_DIR, harnessDir);
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });

    await adapter.shareLogin({ nativeDir, harnessDir });
    assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
