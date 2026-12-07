import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCommunityBuildLock } from "./community-build.mjs";

const settings = "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n";

test("pnpm's ordinary lockfile setting is accepted with and without registry packages", () => {
  assert.doesNotThrow(() => validateCommunityBuildLock(settings));
  const registryPackage = "packages:\n  is-number@7.0.0:\n    resolution: {integrity: sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==}\n";
  assert.doesNotThrow(() => validateCommunityBuildLock(settings + registryPackage));
});

test("source restrictions and the registry integrity requirement still apply", () => {
  for (const entry of ["specifier: file:../local", "specifier: link:../local",
    "specifier: workspace:*", "specifier: https://example.invalid/package.tgz",
    "resolution: {directory: ../local}", "resolution: {}"]) {
    assert.throws(() => validateCommunityBuildLock(settings + entry), /integrity/);
  }
});
