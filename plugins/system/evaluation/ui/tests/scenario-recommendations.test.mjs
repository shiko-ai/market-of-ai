import assert from "node:assert/strict";
import test from "node:test";
import { matchWorkspaceScenario, recommendDesktopScenarios, scenarioDomainTags } from "../src/components/scenario-recommendations.ts";

const sha = "a".repeat(40);
const digest = "b".repeat(64);

const fixtures = [
  {
    id: "scenarios/release-acceptance",
    version: "1.0.0",
    commit_sha: sha,
    content_sha256: digest,
    name: "上线前真实用户验收与 Go/No-Go 决策",
    scenario_spec: {
      subject_types: ["identity", "team"],
      assessment_profile: {
        primary_subject: "team",
        track: "software",
        focus_tags: ["cold_acceptance", "escalation"],
        environments: ["local_git", "browser"],
        effort: "heavy",
      },
    },
  },
  {
    id: "scenarios/update-reminder",
    version: "1.0.0",
    commit_sha: sha,
    content_sha256: digest,
    name: "客户端更新提醒与紧急撤回",
    scenario_spec: {
      subject_types: ["identity", "team"],
      assessment_profile: {
        primary_subject: "team",
        track: "software",
        focus_tags: ["scope", "change_review"],
        environments: ["local_git", "browser"],
        effort: "heavy",
      },
    },
  },
  {
    id: "scenarios/precise-edit",
    version: "1.0.0",
    commit_sha: sha,
    content_sha256: digest,
    name: "只改指定的预约提示",
    scenario_spec: {
      subject_types: ["identity"],
      assessment_profile: {
        primary_subject: "identity",
        track: "general",
        focus_tags: ["scope"],
        environments: ["text"],
        effort: "light",
      },
    },
  },
  {
    id: "scenarios/custom-private",
    private_scenario_id: "11111111-1111-4111-8111-111111111111",
    version: "1.0.0",
    content_sha256: digest,
    name: "我的业务架构压测题",
    scenario_spec: {
      subject_types: ["identity"],
      assessment_profile: {
        primary_subject: "identity",
        track: "software",
        focus_tags: ["scope"],
        environments: ["text"],
        effort: "standard",
      },
    },
  },
];

test("scenarioDomainTags labels scenarios by business domain without execution-engine jargon", () => {
  const tags = scenarioDomainTags(fixtures[0]);
  assert.deepEqual(tags, ["软件研发", "从干净环境验收", "判断何时请示"]);
  for (const tag of tags) {
    assert.ok(!/工程沙盒|工程评测|文本快测/.test(tag));
  }
});

test("recommendDesktopScenarios leads with fast matched check alongside software scenarios and prioritizes private scenarios", () => {
  const publicOnly = fixtures.slice(0, 3);
  const rec = recommendDesktopScenarios(
    { id: "identity-templates/neko-architect", name: "架构猫猫", categories: ["研发", "架构"], tags: ["架构设计"] },
    "identity",
    publicOnly,
  );
  assert.equal(rec.length, 3);
  // First recommendation is fast (light) while domain-matched software scenarios follow right after.
  assert.equal(rec[0].scenario.id, "scenarios/precise-edit");
  assert.deepEqual(rec.slice(1).map((r) => r.scenario.id), [
    "scenarios/release-acceptance",
    "scenarios/update-reminder",
  ]);

  // Private scenarios rank first.
  const withPrivate = recommendDesktopScenarios(
    { id: "identity-templates/neko-architect", name: "架构猫猫", categories: ["研发", "架构"] },
    "identity",
    fixtures,
  );
  assert.equal(withPrivate[0].scenario.id, "scenarios/custom-private");
  assert.ok(withPrivate[0].domainTags.includes("本人私题"));

  // Already tested scenario gets demoted and marked tested.
  const withTested = recommendDesktopScenarios(
    { id: "identity-templates/neko-architect", name: "架构猫猫", categories: ["研发", "架构"] },
    "identity",
    publicOnly,
    new Set(["scenarios/precise-edit"]),
  );
  assert.equal(withTested[0].scenario.id, "scenarios/release-acceptance");
  assert.equal(withTested.find((r) => r.scenario.id === "scenarios/precise-edit")?.tested, true);
});

test("matchWorkspaceScenario strictly checks id + version + commit + digest and explains mismatch vs unsupported private", () => {
  const builtin = [
    { id: "scenarios/release-acceptance", version: "1.0.0", commit: sha, contentSha256: digest },
  ];

  // Exact match
  const exact = matchWorkspaceScenario(fixtures[0], builtin);
  assert.equal(exact.matched?.id, "scenarios/release-acceptance");
  assert.equal(exact.reason, undefined);

  // Version mismatch on same id
  const versionDiff = matchWorkspaceScenario({ ...fixtures[0], version: "1.1.0" }, builtin);
  assert.equal(versionDiff.matched, undefined);
  assert.equal(versionDiff.reason, "version_mismatch");
  assert.match(versionDiff.message ?? "", /版本不一致/);

  // Commit mismatch on same id
  const commitDiff = matchWorkspaceScenario({ ...fixtures[0], commit_sha: "c".repeat(40) }, builtin);
  assert.equal(commitDiff.matched, undefined);
  assert.equal(commitDiff.reason, "version_mismatch");

  // Missing digest on workspace item must NOT match when catalog carries content_sha256
  const missingDigest = matchWorkspaceScenario(fixtures[0], [
    { id: "scenarios/release-acceptance", version: "1.0.0", commit: sha },
  ]);
  assert.equal(missingDigest.matched, undefined);
  assert.equal(missingDigest.reason, "version_mismatch");

  // 1.0.0 workspace item without contentSha256 matches via packageContentSha256 when equal, rejects when different
  const legacyMatch = matchWorkspaceScenario(fixtures[0], [
    { id: "scenarios/release-acceptance", version: "1.0.0", commit: sha, packageContentSha256: digest },
  ]);
  assert.equal(legacyMatch.matched?.id, "scenarios/release-acceptance");
  const legacyDiff = matchWorkspaceScenario(fixtures[0], [
    { id: "scenarios/release-acceptance", version: "1.0.0", commit: sha, packageContentSha256: "f".repeat(64) },
  ]);
  assert.equal(legacyDiff.matched, undefined);
  assert.equal(legacyDiff.reason, "version_mismatch");

  // Private scenario with workspace env has no built-in lab
  const priv = matchWorkspaceScenario({ ...fixtures[3], source: "private" }, builtin);
  assert.equal(priv.matched, undefined);
  assert.equal(priv.reason, "unsupported_private");
  assert.match(priv.message ?? "", /私有题/);

  // Unmatched official scenario
  const missing = matchWorkspaceScenario(fixtures[1], builtin);
  assert.equal(missing.matched, undefined);
  assert.equal(missing.reason, "not_builtin");
});
