import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeResource } from "../../../vortex-of-ai/packages/ai-scroll-spec/dist/index.js";
import { PluginInstaller } from "../../../vortex-of-ai/packages/ai-throne-runtime/dist/installer.js";
import { ThroneRuntime } from "../../../vortex-of-ai/packages/ai-throne-runtime/dist/runtime.js";
import library from "../../../library-of-ai/dist/index.js";
import { localId, packageAt, plugins, resolveGroup } from "./adopt.mjs";

const previous = await realpath(process.argv[2] ?? fileURLToPath(new URL(
  "../../../dist-release/local-dev/plugins/shiko.as-ai-has-written-0.3.0-any/shiko.as-ai-has-written-0.3.0-any.tar.gz", import.meta.url,
)));
const app = fileURLToPath(new URL("../../../as-ai-has-written/", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "shiko-m1-patrol-install-"));
const home = join(root, "home");
process.env.SHIKO_HOME = home;
const expected = new Map([["multi-line-fe-be-delivery-team", 17], ["six-line-large-scale-dev-team", 28]]);
const patrol = { enabled: true, memberId: "flash", intervalMinutes: 2 };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const json = async file => JSON.parse(await readFile(file, "utf8"));
const runtime = new ThroneRuntime({ rootDir: home });
const installer = new PluginInstaller(runtime, join(root, "private"), publicKey.export({ type: "spki", format: "pem" }).toString());
const call = (method, input = {}) => runtime.call(plugins.groups, method, input, { callerKind: "ui", callerId: plugins.groups });
const emit = event => console.log(JSON.stringify(event));

try {
  const key = join(root, "test-key.pem");
  await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const pack = join(app, "node_modules/@vortex-of-ai/ai-tide-core/scripts/pack-release.mjs");
  const candidate = execFileSync(process.execPath, [pack, "--out", join(root, "archives"), "--key", key],
    { cwd: app, encoding: "utf8" }).trim();
  const candidateSignature = await json(candidate + ".signature.json");

  const old = await json(previous + ".signature.json");
  const statement = { pluginId: old.pluginId, version: old.version, target: old.target,
    sha256: createHash("sha256").update(await readFile(previous)).digest("hex") };
  assert.equal(statement.pluginId, plugins.groups);
  assert.equal(statement.version, "0.3.0");
  assert.equal(statement.sha256, old.sha256);
  const baselineSignature = { ...statement, signature: sign(null, Buffer.from(JSON.stringify(statement)), privateKey).toString("base64") };

  await runtime.init();
  await installer.load();
  runtime.registerModule(library);
  const templatesDir = join(home, "templates", "groups");
  await mkdir(templatesDir, { recursive: true });
  for (const [id, seats] of expected) {
    const { document } = await packageAt("group-templates/" + id, "group");
    const group = resolveGroup(document, localId, id => id);
    assert.equal(group.members.length, seats);
    assert.deepEqual(group.patrol, patrol);
    await writeFile(join(templatesDir, id + ".json"), JSON.stringify(group), { mode: 0o600 });
  }
  for (const id of ["astra", "neon", "sol", "deepseek-flash"]) {
    const { document } = await packageAt("identity-templates/" + id, "identity");
    await writeResource(home, "identity", id, document);
  }

  await installer.install(previous, baselineSignature);
  const baseline = await call("templates.list");
  assert.deepEqual(baseline.issues, []);
  assert.equal(baseline.templates.length, expected.size);
  assert.ok(baseline.templates.every(template => template.patrol === undefined));
  emit({ stage: "baseline", version: old.version, patrolFields: 0 });

  const verified = await installer.verify({ source: candidate, signature: candidateSignature });
  assert.equal(verified.ok, true);
  const installed = await installer.install(candidate, candidateSignature);
  const active = (await installer.inventory()).plugins.find(p => p.id === plugins.groups);
  assert.equal(active.activeVersion, installed.version);
  assert.equal(active.signatureStatus, "verified");
  assert.equal(active.state, "running");
  emit({ stage: "installed", version: active.activeVersion, sha256: installed.sha256, signature: active.signatureStatus });

  const upgraded = await call("templates.list");
  assert.deepEqual(upgraded.issues, []);
  assert.equal(upgraded.templates.length, expected.size);
  for (const template of upgraded.templates) {
    assert.deepEqual(template.patrol, patrol);
    assert.equal(template.members.length, expected.get(template.id));
    const { template: saved } = await call("templates.save", { id: template.id, description: template.description, group: template });
    const cleanupRoot = join(root, template.id);
    await mkdir(cleanupRoot);
    const created = await call("groups.create", { workspace: { id: template.id, name: template.name, rootPath: cleanupRoot }, group: saved });
    const { group } = await call("groups.get", { workspaceId: created.workspaceId, includeWorktrees: false });
    assert.deepEqual(group.patrol, patrol);
    assert.equal(group.members.length, expected.get(template.id));
    emit({ stage: "group", id: created.workspaceId, seats: group.members.length, patrol: group.patrol });
  }
  emit({ stage: "passed", environment: "isolated-install", signing: "test-key" });
} finally {
  await runtime.stopAll();
  await rm(root, { recursive: true, force: true });
}
