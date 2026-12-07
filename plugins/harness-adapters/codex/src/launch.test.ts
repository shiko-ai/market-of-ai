import { strict as assert } from "node:assert";
import { lstat, mkdir, readlink, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "./index.js";
import { mountAssessmentSkills } from "./launch.js";
import { temporary } from "./test/fixture.js";

test("Codex makes the sealed assessment skill readable without installing it to the login profile", async t => {
  const workspace = await realpath(await temporary(t));
  const directory = join(workspace, "sealed"), configDir = join(workspace, "profile");
  const skill = { name: "fixture", dirPath: directory, entryFile: join(directory, "SKILL.md") };
  await mkdir(directory);
  await writeFile(skill.entryFile, "sealed original\n");
  const options = { action: "new" as const, entryPath: join(workspace, "codex"), cwd: workspace,
    environment: { configDir }, assessmentWorkspace: true as const, skills: [skill] };
  const launch = await new CodexAdapter().prepareLaunch(options);
  assert.ok(launch.args.some(arg => arg.includes(JSON.stringify(directory) + '="read"')));
  await assert.rejects(lstat(join(configDir, "skills")), { code: "ENOENT" });
  const [link] = await mountAssessmentSkills(workspace, [skill]);
  assert.equal(await readlink(link), directory);
  assert.deepEqual(await mountAssessmentSkills(workspace, [{ ...skill, dirPath: configDir }]), []);
  assert.equal(await readlink(link), directory);
});
