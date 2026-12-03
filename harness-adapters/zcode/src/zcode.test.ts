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

test("zcode resume preserves existing session mode without escalating to yolo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-resume-mode-"));
  const fakeBin = join(dir, "zcode.cjs");
  await writeFile(fakeBin, `
const { createInterface } = require("node:readline");
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const modeCalls = [];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "runtime/capabilities") send({ id: msg.id, result: {} });
  else if (msg.method === "session/resume") {
    const mode = msg.params.sessionId === "already-yolo" ? "yolo" : "build";
    send({ id: msg.id, result: { session: { sessionId: msg.params.sessionId, mode } } });
  } else if (msg.method === "session/setMode") {
    modeCalls.push(msg.params);
    send({ id: msg.id, result: { ok: true } });
  } else if (msg.method === "session/subscribe" || msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/send") {
    send({ id: msg.id, result: { text: JSON.stringify(modeCalls) } });
  }
});
`);

  try {
    const adapter = createZcodeAdapter();
    const s1 = await adapter.openSession({ entryPath: fakeBin, cwd: dir, action: "resume", nativeSessionId: "old-build" });
    const t1 = await s1.send("hi");
    assert.deepEqual(JSON.parse(t1.text ?? "[]"), []);
    await s1.close();

    const s2 = await adapter.openSession({ entryPath: fakeBin, cwd: dir, action: "resume", nativeSessionId: "already-yolo" });
    const t2 = await s2.send("hi");
    assert.deepEqual(JSON.parse(t2.text ?? "[]"), []);
    await s2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
