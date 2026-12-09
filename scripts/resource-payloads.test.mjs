import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeCatalog, sha256 } from "./catalog.mjs";
import { readSnapshot } from "./catalog-source.mjs";
import { validatePayload } from "./resource-payloads.mjs";

const validator = fileURLToPath(new URL("./validate.mjs", import.meta.url));
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const native = { specVersion: "1", name: "Example", description: "Example package" };
const permissions = { shell: true, network: false, filesystem: "none", env: [] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-payload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  json(path.join(root, "taxonomy.json"), { officialCategories: ["研发"], allowedLicenses: ["MIT"] });
  function pack(id, type, market_group, patch, payloads = {}) {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    json(path.join(dir, "manifest.json"), {
      id, type, market_group, schema_version: "1.0", version: "1.0.0", name: "Example", summary: "Example package",
      license: "MIT", categories: ["研发"], owner_github: "official", ...patch,
    });
    fs.writeFileSync(path.join(dir, "readme.md"), "# Example");
    for (const [file, value] of Object.entries(payloads)) {
      if (typeof value === "string") fs.writeFileSync(path.join(dir, file), value);
      else json(path.join(dir, file), value);
    }
    return dir;
  }
  return {
    pack, root,
    validate(pattern) {
      const { status, stderr, stdout } = spawnSync(process.execPath, [validator, "--root", root, "--all"], { encoding: "utf8" });
      if (pattern) {
        assert.equal(status, 1, stdout + stderr);
        assert.match(stderr, pattern);
      } else {
        assert.equal(status, 0, stdout + stderr);
      }
    },
  };
}

test("rejects missing native entry files and old MCP wrappers", t => {
  const f = fixture(t);
  const dir = f.pack("mcps/clock", "mcp", "gear", { permissions, entrypoints: { mcp: "mcp.json" } });
  f.validate(/entrypoints\.mcp.*不存在/);
  json(path.join(dir, "mcp.json"), { mcpServers: { clock: { command: "clock" } } });
  f.validate(/原生格式.*mcpServers/);
  json(path.join(dir, "mcp.json"), {
    ...native, type: "http", url: "https://example.test/mcp", headers: { Authorization: { $secret: "mcp/clock/Authorization" } },
  });
  f.validate();
});

test("target recommendations follow the adapter registry and dependencies use full market IDs", t => {
  const f = fixture(t);
  const pack = (target, deps = {}) => f.pack("identity-templates/example", "identity_template", "people", {
    compat: { target_id: target }, entrypoints: { identity: "identity.json" }, dependencies: deps,
  }, { "identity.json": { ...native, harness: target, tools: [] } });
  pack("codex");
  f.validate(/无适配器能力来源 \(codex\)/);
  pack("codex-cli", { provider_presets: ["generic-openai"] });
  f.validate(/完整市场 ID/);
  pack("codex-cli", { provider_presets: ["provider-presets/generic-openai"] });
  f.validate(/依赖的内部资源.*不存在/);
  for (const target of ["codex-cli", "claude-code-cli", "antigravity-desktop", "opencode-cli"]) {
    pack(target);
    f.validate();
  }
  f.pack("group-templates/bad-ref", "group_template", "people", {
    entrypoints: { group: "group.json" },
    dependencies: { identity_templates: ["identity-templates/example"] },
  }, {
    "group.json": {
      ...native, updatedAt: "2026-11-30T00:00:00.000Z", leadMemberId: "lead", rules: "rules",
      members: [{ id: "lead", name: "Lead", role: "Lead", identity: "identity-templates/example" }],
    },
  });
  f.validate(/原生本地 ID/);
});

test("identity avatars follow the native HTTPS and canonical raster data URI rules", t => {
  const f = fixture(t);
  const data = "data:image/png;base64,";
  const examples = [
    ["avatar://sol.png", true], ["https://example.test/sol.png", true],
    [data + "iVBORw0KGgo=", true], [data + Buffer.alloc(65536).toString("base64"), true],
    ["photo/sol.png", false], ["HTTPS://example.test/sol.png", false],
    [data + "iVBORw0KGgo", false], [data + "Zh==", false],
    [data + Buffer.alloc(65537).toString("base64"), false],
  ];
  for (const [avatar, valid] of examples) {
    f.pack("identity-templates/avatar", "identity_template", "people", {
      compat: { target_id: "codex-cli" }, entrypoints: { identity: "identity.json" },
    }, { "identity.json": { ...native, harness: "codex-cli", avatar } });
    f.validate(valid ? undefined : /identity\.avatar/);
  }
});

test("checks skill frontmatter and local attachments", t => {
  const f = fixture(t);
  const dir = f.pack("skills/example", "skill", "gear", { permissions, entrypoints: { skill: "SKILL.md" } }, {
    "SKILL.md": "---\nname: example\n---\n[Guide](guide.md)\n",
  });
  f.validate(/frontmatter\.description/);
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: example\ndescription: >\n  Example description\n---\n[Guide](guide.md)\n");
  f.validate(/附件 guide.md.*不存在/);
  fs.writeFileSync(path.join(dir, "guide.md"), "# Guide");
  f.validate();
});

test("refuses to change sealed payload bytes or dependency locks", t => {
  const f = fixture(t);
  const id = "skills/example";
  const dir = f.pack(id, "skill", "gear", { permissions, entrypoints: { skill: "SKILL.md" } }, {
    "SKILL.md": "---\nname: example\ndescription: Example skill\n---\n",
  });
  const index = makeCatalog(readSnapshot(f.root, null));
  json(path.join(f.root, "manifest.json"), index);
  f.validate();
  const payload = path.join(dir, "SKILL.md");
  const original = fs.readFileSync(payload);
  fs.appendFileSync(payload, "# Changed\n");
  f.validate(/已发布.*不可覆盖/);
  fs.writeFileSync(payload, original);
  index.releases[0].dependency_lock.push({ id: "mcps/example", version: "1.0.0" });
  json(path.join(f.root, "manifest.json"), index);
  f.validate(/已发布.*不可覆盖/);
});

test("README-only packages fail and signed adapter and channel archives pass", t => {
  const f = fixture(t);
  const plugin = (category, type, kind, capability) => {
    const id = category + "/example";
    const dir = f.pack(id, type, "infra", { permissions, entrypoints: { readme: "readme.md" } });
    f.validate(/缺少 entrypoints\.plugin/);
    const entrypoints = { plugin: "adapter.tar.gz", signature: "adapter.tar.gz.signature.json", publisher_key: "publisher.pem" };
    f.pack(id, type, "infra", { version: "0.2.9", permissions, entrypoints });
    const staging = fs.mkdtempSync(path.join(f.root, "plugin-"));
    const pluginId = (type === "channel" ? "shiko.channel-" : "vortex.adapter.") + "example";
    const version = "0.2.9";
    json(path.join(staging, "plugin.json"), {
      id: pluginId, version, kind, manifestVersion: 1, protocolMajor: 1,
      capabilities: [{ name: capability, version: 1, methods: [] }], entry: { module: "./index.js" },
    });
    fs.writeFileSync(path.join(staging, "index.js"), "export default {};\n");
    const archive = path.join(dir, entrypoints.plugin);
    execFileSync("tar", ["-czf", archive, "-C", staging, "plugin.json", "index.js"]);
    const statement = { pluginId, version, target: "any", sha256: sha256(fs.readFileSync(archive)) };
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const signature = sign(null, Buffer.from(JSON.stringify(statement)), privateKey).toString("base64");
    const file = path.join(dir, entrypoints.signature);
    json(file, { ...statement, signature });
    fs.writeFileSync(path.join(dir, entrypoints.publisher_key), publicKey.export({ format: "pem", type: "spki" }));
    f.validate();
    f.pack(id, type, "infra", { version: "0.2.10", permissions, entrypoints });
    f.validate(/签名元数据或摘要不匹配/);
    f.pack(id, type, "infra", { version, permissions, entrypoints });
    json(file, { ...statement, signature: Buffer.alloc(64).toString("base64") });
    f.validate(/Ed25519 签名无效/);
    json(file, { ...statement, signature });
  };
  plugin("harness-adapters", "harness_adapter", "harness-adapter", "harness.adapter");
  plugin("channels", "channel", "capability", "channel.provider");
});

test("template purpose counts trimmed Unicode code points and matches the native text", t => {
  const f = fixture(t);
  const check = (summary, description, failure) => {
    f.pack("identity-templates/example", "identity_template", "people", {
      summary, compat: { target_id: "codex-cli" }, entrypoints: { identity: "identity.json" },
    }, { "identity.json": { ...native, harness: "codex-cli", description } });
    f.validate(failure);
  };
  for (const size of [0, 7, 8, 240, 241]) {
    const text = "🧭".repeat(size);
    check(text, text, size < 8 || size > 240 ? /8–240/ : undefined);
  }
  check("\u0085\uFEFF" + "🧭".repeat(7) + "\u3000", "🧭".repeat(7), /8–240/);
  check("记录接口并  核对回执", "记录接口并 核对回执", /逐字一致/);
});

test("public group and secretary templates accept optional fallback identities without dependency locks", t => {
  const f = fixture(t);
  f.pack("identity-templates/primary", "identity_template", "people", {
    compat: { target_id: "codex-cli" }, entrypoints: { identity: "identity.json" },
  }, { "identity.json": { ...native, harness: "codex-cli" } });
  const candidate = {
    fallbackIdentities: ["optional-backup"],
    fallbackIdentityHints: { "optional-backup": { name: "Backup", harness: "codex-cli", model: "openai/gpt-5", reasoningEffort: "high" } },
  };
  for (const owner_github of ["official", "example-author"]) {
    f.pack(`group-templates/${owner_github}`, "group_template", "people", {
      owner_github, entrypoints: { group: "group.json" }, dependencies: { identity_templates: ["identity-templates/primary"] },
    }, { "group.json": {
      ...native, updatedAt: "2026-11-30T00:00:00.000Z", leadMemberId: "lead", rules: "", fallback: { mode: "auto" },
      members: [{ id: "lead", name: "Lead {identity}", overrideName: "架构{identity}", role: "Lead", identity: "primary", identityHint: { model: "gpt-5" }, ...candidate }],
    } });
    f.pack(`secretary-templates/${owner_github}`, "secretary_template", "people", {
      owner_github, entrypoints: { secretary: "secretary.json" }, dependencies: { identity_templates: ["identity-templates/primary"] },
    }, { "secretary.json": {
      ...native, identity: "primary", bio: "", soul: "", memory: "", identityHint: { harness: "codex-cli" },
      fallback: { maxWaitHours: 720 }, ...candidate,
    } });
  }
  f.pack("group-templates/harness-seat", "group_template", "people", { entrypoints: { group: "group.json" } }, {
    "group.json": {
      ...native, updatedAt: "2026-11-30T00:00:00.000Z", leadMemberId: "lead", rules: "", fallback: { maxWaitHours: 0 },
      members: [{ id: "lead", name: "Lead", role: "Lead", harness: "codex-cli", fallbackIdentities: ["codex-cli"] }],
    },
  });
  f.validate();
  const groupFile = path.join(f.root, "group-templates", "example-author", "group.json");
  const doc = JSON.parse(fs.readFileSync(groupFile, "utf8"));
  for (const overrideName of [" ", "架构\n{identity}", "{identity}" + "名".repeat(71)]) {
    json(groupFile, { ...doc, members: [{ ...doc.members[0], overrideName }] });
    f.validate(/group\.members\.overrideName/);
  }
});

test("rejects invalid fallback policies, references and non-public identity hints", t => {
  const entrypoints = { secretary: "secretary.json" };
  const dependencies = { identity_templates: ["identity-templates/primary"] };
  const document = { ...native, identity: "primary", bio: "", soul: "", memory: "", fallbackIdentities: ["backup"] };
  const dir = fixture(t).pack("secretary-templates/policy", "secretary_template", "people", { entrypoints, dependencies });
  const item = { slug: "policy", absDir: dir, expected: { type: "secretary_template" } };
  const manifest = { entrypoints, dependencies, summary: native.description, owner_github: "example-author" };
  const check = (patch, message) => {
    json(path.join(dir, "secretary.json"), { ...document, ...patch });
    assert.throws(() => validatePayload(item, manifest), message);
  };
  check({ fallback: { unknown: true } }, /fallback.*mode.*maxWaitHours/);
  check({ fallback: { mode: "silent" } }, /fallback\.mode/);
  for (const maxWaitHours of [-1, 721, "10", null]) check({ fallback: { maxWaitHours } }, /fallback\.maxWaitHours/);
  check({ fallbackIdentities: ["backup", "backup"] }, /fallbackIdentities.*重复/);
  check({ fallbackIdentities: ["primary"] }, /fallbackIdentities.*主身份/);
  check({ fallbackIdentities: ["identity-templates/backup"] }, /fallbackIdentities.*原生/);
  check({ fallbackIdentities: Array.from({ length: 9 }, (_, index) => `backup-${index}`) }, /fallbackIdentities.*8/);
  for (const fallbackIdentities of [undefined, []]) check({ fallbackIdentities, fallbackIdentityHints: {} }, /fallbackIdentityHints.*非空/);
  check({ fallbackIdentityHints: { other: { model: "gpt-5" } } }, /fallbackIdentityHints.*未声明/);
  for (const hint of [{}, { gateway: "local-gateway" }, { accountId: "local-account" }, { name: "/private/profile" },
    { model: "file:///models/chat" }, { model: "home/../private" }, { model: "https://user:secret@host.test" },
    { reasoningEffort: "Bearer secret-token" }, { reasoningEffort: "high\nextra" }]) {
    check({ fallbackIdentityHints: { backup: hint } }, /fallbackIdentityHints\.backup/);
  }
  check({ identityHint: { model: "/private/model" } }, /identityHint\.model/);
});
