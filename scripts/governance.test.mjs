import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { currentApprovers } from "./reviews.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(
  t,
  {
    files,
    author = "submitter",
    admins,
    approvers = "",
    owner = "official",
    manifestPatch,
    custom,
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-governance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resource = "skills/example";
  const candidate = path.join(dir, "candidate");
  const pkg = path.join(candidate, resource);
  fs.mkdirSync(pkg, { recursive: true });
  const manifest = {
    id: resource,
    schema_version: "1.0",
    market_group: "gear",
    type: "skill",
    version: "1.0.0",
    name: "Example Skill",
    summary: "Example summary",
    license: "MIT",
    categories: ["研发"],
    owner_github: owner,
    permissions: { shell: false, network: false, filesystem: "workspace", env: [] },
    entrypoints: { skill: "SKILL.md" },
    ...manifestPatch,
  };
  fs.writeFileSync(path.join(pkg, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(pkg, "readme.md"), "# Example Skill\n");
  fs.writeFileSync(path.join(pkg, "SKILL.md"), "---\nname: example\ndescription: Example skill\n---\n");
  fs.writeFileSync(
    path.join(candidate, "taxonomy.json"),
    JSON.stringify({
      version: "1.0.0",
      officialCategories: ["研发", "秘书", "外部渠道", "Harness 适配器", "模型网关"],
      allowedLicenses: ["MIT", "Apache-2.0"],
    }),
  );
  fs.writeFileSync(path.join(dir, "owners.json"), JSON.stringify({ [resource]: owner }));
  fs.writeFileSync(path.join(dir, "changed"), (files || [resource + "/readme.md"]).join("\0") + "\0");
  custom?.(pkg);
  const args = [
    path.join(root, "scripts/validate.mjs"),
    "--root",
    candidate,
    "--owners-file",
    path.join(dir, "owners.json"),
    "--pr-files",
    path.join(dir, "changed"),
    "--pr-author",
    author,
    "--approvers",
    approvers,
  ];
  if (admins !== undefined) args.push("--admins", admins);
  const res = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { ok: res.status === 0, output: res.stdout + res.stderr };
}

test("only Nakotango, nakodew, and hikoostudioxl are default reviewers; others are rejected", (t) => {
  assert.equal(run(t, { author: "submitter", approvers: "someone-else" }).ok, false);
  assert.equal(run(t, { author: "submitter", approvers: "Xiao-Lu-Liu" }).ok, false);
  assert.equal(run(t, { author: "submitter", approvers: "liuxiaolu-working" }).ok, false);
  assert.equal(run(t, { author: "submitter", approvers: "Nakotango" }).ok, true);
  assert.equal(run(t, { author: "submitter", approvers: "nakodew" }).ok, true);
  assert.equal(run(t, { author: "submitter", approvers: "hikoostudioxl" }).ok, true);
  assert.equal(run(t, { author: "Nakotango", approvers: "Nakotango" }).ok, false);
  assert.equal(run(t, { author: "Nakotango", approvers: "nakodew" }).ok, true);
  assert.equal(run(t, { author: "nakodew", approvers: "hikoostudioxl" }).ok, true);
  assert.equal(run(t, { admins: "", approvers: "Nakotango" }).ok, false);
});

test("ordinary owners and administrators are independently confirmed", (t) => {
  assert.equal(run(t, { owner: "artist", approvers: "Nakotango" }).ok, false);
  assert.equal(run(t, { owner: "artist", approvers: "artist" }).ok, false);
  assert.equal(run(t, { owner: "artist", approvers: "artist,Nakotango" }).ok, true);
  assert.equal(run(t, { owner: "artist", author: "artist", approvers: "nakodew" }).ok, true);
});

test("security checks block rule+content mixing, generated edits, secrets, missing permissions, and symlinks", (t) => {
  assert.equal(
    run(t, { files: ["skills/example/readme.md", ".github/workflows/pr-validate.yml"], approvers: "Nakotango" }).ok,
    false,
  );
  assert.equal(
    run(t, { files: [".github/workflows/pr-validate.yml"], approvers: "Nakotango" }).ok,
    true,
  );
  assert.equal(
    run(t, { files: ["manifest.json"], approvers: "Nakotango" }).ok,
    false,
  );
  const badPerm = run(t, { approvers: "Nakotango", manifestPatch: { permissions: undefined } });
  assert.equal(badPerm.ok, false);
  assert.match(badPerm.output, /permissions/);

  const badSecret = run(t, {
    approvers: "Nakotango",
    custom: (pkg) => fs.writeFileSync(path.join(pkg, "config.json"), '{"api_key":"sk-1234567890abcdefghijklmno"}'),
  });
  assert.equal(badSecret.ok, false);
  assert.match(badSecret.output, /疑似包含敏感密钥/);

  const badLink = run(t, {
    approvers: "Nakotango",
    custom: (pkg) => fs.symlinkSync("../outside", path.join(pkg, "asset")),
  });
  assert.equal(badLink.ok, false);
  assert.match(badLink.output, /符号链接必须位于资源包内/);
});

test("hardened risk controls block .env/key files, extensionless secrets, binaries, and oversized files", (t) => {
  for (const blockedName of [".env", ".env.local", "server.pem", "id_rsa"]) {
    const res = run(t, {
      approvers: "Nakotango",
      custom: (pkg) => fs.writeFileSync(path.join(pkg, blockedName), "placeholder=1\n"),
    });
    assert.equal(res.ok, false, `${blockedName} should be blocked`);
    assert.match(res.output, /禁止提交环境密钥或私钥文件/);
  }

  const allowedExample = run(t, {
    approvers: "Nakotango",
    custom: (pkg) => fs.writeFileSync(path.join(pkg, ".env.example"), "API_KEY=your_api_key_here\n"),
  });
  assert.equal(allowedExample.ok, true, `.env.example should be allowed: ${allowedExample.output}`);

  const extensionlessSecret = run(t, {
    approvers: "Nakotango",
    custom: (pkg) => fs.writeFileSync(path.join(pkg, "credentials"), "AWS_KEY=ASIA1234567890ABCDEF\n"),
  });
  assert.equal(extensionlessSecret.ok, false);
  assert.match(extensionlessSecret.output, /疑似包含敏感密钥/);

  const kvSecret = run(t, {
    approvers: "Nakotango",
    custom: (pkg) => fs.writeFileSync(path.join(pkg, "notes.txt"), "api_key = live_secret_value_987654321\n"),
  });
  assert.equal(kvSecret.ok, false);
  assert.match(kvSecret.output, /疑似包含敏感密钥/);

  for (const binName of ["helper.exe", "bundle.zip"]) {
    const binRes = run(t, {
      approvers: "Nakotango",
      custom: (pkg) => fs.writeFileSync(path.join(pkg, binName), Buffer.from([0x50, 0x4b, 0x03, 0x04])),
    });
    assert.equal(binRes.ok, false, `${binName} should be blocked`);
    assert.match(binRes.output, /不允许在市场声明式目录提交二进制或归档文件/);
  }

  const hugeFile = run(t, {
    approvers: "Nakotango",
    custom: (pkg) => fs.writeFileSync(path.join(pkg, "big.txt"), "a".repeat(2 * 1024 * 1024 + 1)),
  });
  assert.equal(hugeFile.ok, false);
  assert.match(hugeFile.output, /单文件体积/);
});

test("dual-admin whole-package takedown works without owner approval, while single-admin or partial edits stay blocked", (t) => {
  const removePkg = (pkg) => fs.rmSync(pkg, { recursive: true, force: true });

  // Single admin deleting a community package without second admin must fail.
  assert.equal(
    run(t, { owner: "artist", author: "Nakotango", approvers: "", custom: removePkg }).ok,
    false,
  );
  // Non-admin deleting with only 1 admin approval must still require owner approval.
  assert.equal(
    run(t, { owner: "artist", author: "submitter", approvers: "Nakotango", custom: removePkg }).ok,
    false,
  );
  // Two distinct admins (author admin + reviewer admin) removing the whole directory succeeds.
  const takedown = run(t, {
    owner: "artist",
    author: "Nakotango",
    approvers: "nakodew",
    custom: removePkg,
  });
  assert.equal(takedown.ok, true, takedown.output);

  // Two distinct admins modifying an existing community package (not deleting the whole dir) must still fail without owner.
  const modifyByTwoAdmins = run(t, {
    owner: "artist",
    author: "Nakotango",
    approvers: "nakodew",
  });
  assert.equal(modifyByTwoAdmins.ok, false);
  assert.match(modifyByTwoAdmins.output, /必须获得原创建者 @artist/);
});

test("approvals belong to the current head and reflect each reviewer's latest decision", () => {
  const review = (id, login, state, commit_id) => ({ id, user: { login }, state, commit_id });
  const reviews = [
    review(1, "Nakotango", "APPROVED", "old"),
    review(2, "nakodew", "APPROVED", "current"),
    review(3, "nakodew", "DISMISSED", "current"),
    review(4, "Nakotango", "APPROVED", "current"),
    review(5, "Nakotango", "COMMENTED", "current"),
  ];
  assert.deepEqual(currentApprovers(reviews, "current"), ["nakotango"]);
});
