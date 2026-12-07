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

test("only Xiao-Lu-Liu and liuxiaolu-working are default reviewers; others are rejected", (t) => {
  assert.equal(run(t, { author: "submitter", approvers: "someone-else" }).ok, false);
  assert.equal(run(t, { author: "submitter", approvers: "Xiao-Lu-Liu" }).ok, true);
  assert.equal(run(t, { author: "submitter", approvers: "liuxiaolu-working" }).ok, true);
  assert.equal(run(t, { author: "Xiao-Lu-Liu", approvers: "Xiao-Lu-Liu" }).ok, false);
  assert.equal(run(t, { author: "Xiao-Lu-Liu", approvers: "liuxiaolu-working" }).ok, true);
  assert.equal(run(t, { author: "liuxiaolu-working", approvers: "Xiao-Lu-Liu" }).ok, true);
  assert.equal(run(t, { admins: "", approvers: "Xiao-Lu-Liu" }).ok, false);
});

test("ordinary owners and administrators are independently confirmed", (t) => {
  assert.equal(run(t, { owner: "artist", approvers: "Xiao-Lu-Liu" }).ok, false);
  assert.equal(run(t, { owner: "artist", approvers: "artist" }).ok, false);
  assert.equal(run(t, { owner: "artist", approvers: "artist,Xiao-Lu-Liu" }).ok, true);
  assert.equal(run(t, { owner: "artist", author: "artist", approvers: "liuxiaolu-working" }).ok, true);
});

test("security checks block rule+content mixing, generated edits, secrets, missing permissions, and symlinks", (t) => {
  assert.equal(
    run(t, { files: ["skills/example/readme.md", ".github/workflows/pr-validate.yml"], approvers: "Xiao-Lu-Liu" }).ok,
    false,
  );
  assert.equal(
    run(t, { files: [".github/workflows/pr-validate.yml"], approvers: "Xiao-Lu-Liu" }).ok,
    true,
  );
  assert.equal(
    run(t, { files: ["manifest.json"], approvers: "Xiao-Lu-Liu" }).ok,
    false,
  );
  const badPerm = run(t, { approvers: "Xiao-Lu-Liu", manifestPatch: { permissions: undefined } });
  assert.equal(badPerm.ok, false);
  assert.match(badPerm.output, /permissions/);

  const badSecret = run(t, {
    approvers: "Xiao-Lu-Liu",
    custom: (pkg) => fs.writeFileSync(path.join(pkg, "config.json"), '{"api_key":"sk-1234567890abcdefghijklmno"}'),
  });
  assert.equal(badSecret.ok, false);
  assert.match(badSecret.output, /疑似包含敏感密钥/);

  const badLink = run(t, {
    approvers: "Xiao-Lu-Liu",
    custom: (pkg) => fs.symlinkSync("../outside", path.join(pkg, "asset")),
  });
  assert.equal(badLink.ok, false);
  assert.match(badLink.output, /符号链接必须位于资源包内/);
});

test("approvals belong to the current head and reflect each reviewer's latest decision", () => {
  const review = (id, login, state, commit_id) => ({ id, user: { login }, state, commit_id });
  const reviews = [
    review(1, "Xiao-Lu-Liu", "APPROVED", "old"),
    review(2, "liuxiaolu-working", "APPROVED", "current"),
    review(3, "liuxiaolu-working", "DISMISSED", "current"),
    review(4, "Xiao-Lu-Liu", "APPROVED", "current"),
    review(5, "Xiao-Lu-Liu", "COMMENTED", "current"),
  ];
  assert.deepEqual(currentApprovers(reviews, "current"), ["xiao-lu-liu"]);
});
