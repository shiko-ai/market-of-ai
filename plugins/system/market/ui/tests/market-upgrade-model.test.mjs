import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyRecommendedSelections,
  bindingChoiceToKey,
  collectUpgradeSummary,
  compatReasonLabel,
  compatStatusBadge,
  countInitialSelectionSlots,
  detectCollisionChanges,
  effectiveFieldChoice,
  executionResultGroups,
  formatFieldPath,
  formatFieldValue,
  formatRecommendationTag,
  isProviderPresetType,
  keyToBindingChoice,
  keyToSupplyChoice,
  previewNeedsOnePageUpgrade,
  splitUpgradeItems,
  supplyChoiceToKey,
} from "../src/components/market-upgrade-model.ts";

function makeBasePreview(overrides = {}) {
  return {
    pin: { id: "group-templates/dev-team", version: "2.0.0", commit: "a".repeat(40) },
    catalog_revision: 12,
    previewId: "b".repeat(64),
    ready: true,
    packages: [
      { id: "identity-templates/coder", version: "2.0.0", commit: "c".repeat(40), content_sha256: "d".repeat(64), dependency_lock: [], type: "identity_template", name: "编码身份", targets: [{ kind: "identity", id: "coder" }] },
      { id: "group-templates/dev-team", version: "2.0.0", commit: "a".repeat(40), content_sha256: "e".repeat(64), dependency_lock: [], type: "group_template", name: "研发项目组", targets: [{ kind: "group-template", id: "dev-team" }] },
    ],
    target: { id: "group-templates/dev-team", version: "2.0.0", commit: "a".repeat(40), content_sha256: "e".repeat(64), dependency_lock: [], type: "group_template", name: "研发项目组", targets: [{ kind: "group-template", id: "dev-team" }] },
    harnesses: [],
    reviews: [],
    changes: [],
    gateways: [],
    issues: [],
    upgrades: [],
    dependencies: [],
    ...overrides,
  };
}

test("deduplicates identities, tracks unresolved conflicts, and blocks confirm until resolved", () => {
  const identityItem = {
    packageId: "identity-templates/coder",
    type: "identity_template",
    name: "编码身份",
    localId: "coder",
    baseVersion: "1.0.0",
    targetVersion: "2.0.0",
    status: "conflicts",
    usedBySeats: ["主程", "审查员"],
    fields: [
      { id: "f-prompt", path: "systemPrompt", kind: "conflict", base: "old", local: "mine", upstream: "new", defaultChoice: null },
      { id: "f-drift", path: "model", kind: "historical-drift", base: "gpt-6.3", local: "gpt-6.2", upstream: "gpt-6.3", defaultChoice: "keep-local" },
    ],
    compatibility: {
      model: { status: "unsupported", reasonCode: "GROUP_VIRTUAL_MISS", currentValue: "gpt-6.2", targetValue: "gpt-6.3", gatewayId: "gw-main", gatewayName: "主力模型组", retainedOldValue: true },
    },
    references: { available: false, items: [] },
  };
  const preview = makeBasePreview({
    upgrades: [identityItem, { ...identityItem }],
  });

  const split = splitUpgradeItems(preview.upgrades);
  assert.equal(split.identities.length, 1);
  assert.equal(split.others.length, 0);

  // Historical drift defaults to keep-local; conflict is unresolved -> blocks confirm.
  assert.equal(effectiveFieldChoice(identityItem.fields[1], undefined), "keep-local");
  const before = collectUpgradeSummary(preview, {}, false);
  assert.equal(before.conflictsUnresolved, 1);
  assert.equal(before.driftTotal, 1);
  assert.equal(before.driftSwitched, 0);
  assert.equal(before.compatUnsupported, 1);
  assert.equal(before.canConfirm, false);

  // Resolving conflict and opting into drift switch enables confirm (unsupported model retains old value without blocking).
  const after = collectUpgradeSummary(
    preview,
    { choices: { "identity-templates/coder": { "f-prompt": "use-upstream", "f-drift": "use-upstream" } } },
    false,
  );
  assert.equal(after.conflictsUnresolved, 0);
  assert.equal(after.driftSwitched, 1);
  assert.equal(after.canConfirm, true);
});

test("self-created name collisions never allow overwrite and block confirm until keepExisting or separate copy", () => {
  const preview = makeBasePreview({
    changes: [
      {
        packageId: "identity-templates/coder",
        target: { kind: "identity", id: "coder" },
        action: "replace",
        fields: [{ path: "name", before: "自建", after: "市场" }],
        confirmed: false,
        canKeepExisting: true,
        suggestedLocalId: "coder-2",
        collision: true,
      },
    ],
  });

  assert.equal(detectCollisionChanges(preview.changes).length, 1);
  assert.equal(previewNeedsOnePageUpgrade(preview), true);
  const summary = collectUpgradeSummary(preview, {}, true);
  assert.equal(summary.collisionsUnresolved, 1);
  assert.equal(summary.canConfirm, false);
});

test("provider_preset never triggers one-page upgrade and is filtered out of upgrade lists", () => {
  assert.equal(isProviderPresetType("provider_preset"), true);
  assert.equal(isProviderPresetType("group_template"), false);
  const presetPreview = makeBasePreview({
    target: { id: "provider-presets/acme", version: "2.0.0", commit: "a".repeat(40), content_sha256: "e".repeat(64), dependency_lock: [], type: "provider_preset", name: "Acme", targets: [{ kind: "gateway", id: "acme" }] },
    upgrades: [
      { packageId: "provider-presets/acme", type: "provider_preset", name: "Acme", localId: "acme", targetVersion: "2.0.0", status: "fast-forward", fields: [] },
    ],
  });
  assert.equal(previewNeedsOnePageUpgrade(presetPreview), false);
  assert.equal(splitUpgradeItems(presetPreview.upgrades).others.length, 0);
});

test("formats nested paths, base64 skill files, compat reasons, and split execution results", () => {
  assert.match(formatFieldPath("members[lead].role", false), /lead.*岗位职责/);
  assert.match(formatFieldPath("sharedTools[skill:notes]", true), /Shared tools.*skill:notes/);
  assert.equal(
    formatFieldValue({ contentBase64: Buffer.from("hello skill\n").toString("base64"), mode: "100644" }, false),
    "hello skill\n",
  );
  assert.equal(compatStatusBadge("unsupported", false, false).label, "不兼容 · 保留旧值");
  assert.equal(compatStatusBadge("unsupported", false, true).label, "不兼容");
  // R10: EN mode must ignore Chinese backend `message`, use real backend reasonCodes, and distinguish install vs upgrade.
  assert.match(
    compatReasonLabel(
      { status: "unsupported", reasonCode: "PROVIDER_DECLARED_MISS", targetValue: "gpt-9.9", gatewayName: "Strict GW", message: "网关不支持" },
      "model",
      true,
      true,
    ),
    /Strict GW does not include gpt-9\.9.*Pick another model/i,
  );
  assert.match(
    compatReasonLabel(
      { status: "supported", reasonCode: "PROVIDER_DECLARED_MATCH", targetValue: "gpt-6.2", gatewayName: "Strict GW" },
      "model",
      false,
      true,
    ),
    /直接安装使用/,
  );
  assert.match(
    compatReasonLabel(
      { status: "unsupported", reasonCode: "HARNESS_REASONING_EFFORT_MISS", targetValue: "xhigh", supportedValues: ["low", "high"], message: "中文提示" },
      "reasoningEffort",
      true,
      false,
    ),
    /does not support reasoning effort.*low, high/i,
  );
  assert.match(
    compatReasonLabel(
      { status: "unsupported", reasonCode: "GATEWAY_PROTOCOL_MISMATCH", targetValue: "gpt-6.3", gatewayName: "GW" },
      "model",
      true,
      true,
    ),
    /no compatible model protocol/i,
  );
  assert.match(
    compatReasonLabel({ status: "unknown", reasonCode: "GATEWAY_PENDING_INSTALL", targetValue: "gpt-6.3", gatewayName: "主力网关" }, "model", true),
    /after gateway.*created/i,
  );
  assert.match(
    compatReasonLabel({ status: "unknown", reasonCode: "GROUP_FLAT_PASSTHROUGH_UNKNOWN", targetValue: "gpt-6.3", gatewayName: "透传组" }, "model", false),
    /透传\/订阅路线.*gpt-6\.3/,
  );

  const groups = executionResultGroups({
    ok: false,
    error: { code: "CONFLICT", message: "revision mismatch", retryable: true },
    succeeded: [{ packageId: "skills/a", type: "skill", name: "A", localId: "a", action: "upgrade", status: "succeeded" }],
    failed: { packageId: "identity-templates/coder", type: "identity_template", name: "Coder", localId: "coder", action: "upgrade", status: "failed", reason: "CONFLICT" },
    skipped: [{ packageId: "group-templates/dev-team", type: "group_template", name: "Team", localId: "dev-team", action: "skip", status: "skipped" }],
  });
  assert.equal(groups.succeeded.length, 1);
  assert.equal(groups.failed?.localId, "coder");
  assert.equal(groups.skipped.length, 1);
});

test("initial install explicit slots stay empty until selected and fill-recommended only fills non-null recommendations", () => {
  const initialSelections = {
    identityBindings: [
      {
        depMarketId: "identity-templates/coder",
        name: "编码身份",
        usedBySeats: ["主程"],
        slot: {
          slotKey: "template:identity-templates/coder:binding",
          required: true,
          selected: null,
          recommended: { value: { mode: "install-new" }, label: "模板推荐：新建副本" },
        },
        localIdentityOptions: [{ localId: "coder-local", name: "本机编码", harness: "claude-1" }],
      },
    ],
    identities: [
      {
        packageId: "identity-templates/coder",
        name: "编码身份",
        localId: "coder",
        harnessKey: "identity:identity-templates/coder:harness",
        harness: {
          slotKey: "identity:identity-templates/coder:harness",
          required: true,
          selected: null,
          recommended: { value: "claude-1", label: "claude-code-cli" },
          matches: [{ id: "claude-1", targetId: "claude-code-cli", name: "Claude Code" }],
          alternatives: [],
        },
        supply: {
          slotKey: "identity:identity-templates/coder:supply",
          required: true,
          selected: null,
          recommended: { value: null, label: "无可用默认网关" },
          allowNative: true,
          gateways: [],
          accounts: [],
        },
        model: {
          slotKey: "identity:identity-templates/coder:model",
          required: true,
          selected: null,
          recommended: { value: { mode: "explicit", model: "claude-sonnet-4-6" }, label: "claude-sonnet-4-6" },
          canOverrideModel: true,
          allowEngineDefault: true,
        },
        reasoningEffort: {
          slotKey: "identity:identity-templates/coder:reasoningEffort",
          required: true,
          selected: null,
          recommended: { value: "high", label: "high" },
          supportedValues: ["low", "medium", "high"],
        },
      },
    ],
    directSeats: [],
  };

  const preview = makeBasePreview({
    ready: false,
    issues: [{ code: "EXPLICIT_SELECTION_REQUIRED", message: "请先完成显式选择", retryable: true }],
    initialSelections,
  });

  const stats = countInitialSelectionSlots(initialSelections);
  assert.equal(stats.total, 5);
  assert.equal(stats.filled, 0);
  assert.equal(stats.missing, 5);
  assert.equal(stats.fillableByRecommendation, 4);
  assert.equal(stats.unrecommendedMissing, 1);

  const beforeSummary = collectUpgradeSummary(preview, {}, false);
  assert.equal(beforeSummary.canConfirm, false);
  assert.equal(beforeSummary.explicitMissing, 5);

  const filled = applyRecommendedSelections(initialSelections, {}, false);
  assert.equal(filled.filledCount, 4);
  assert.equal(filled.unrecommendedMissing, 1);
  assert.deepEqual(filled.next.identityBindings?.["identity-templates/coder"], { mode: "install-new" });
  assert.equal(filled.next.harnesses?.["identity:identity-templates/coder:harness"], "claude-1");
  assert.equal(filled.next.identities?.["identity-templates/coder"]?.supply, undefined);
  assert.deepEqual(filled.next.identities?.["identity-templates/coder"]?.modelChoice, {
    mode: "explicit",
    model: "claude-sonnet-4-6",
  });
  assert.equal(filled.next.identities?.["identity-templates/coder"]?.reasoningEffortChoice, "high");

  assert.equal(formatRecommendationTag("claude-sonnet-4-6", false), "模板推荐：claude-sonnet-4-6");
  assert.equal(formatRecommendationTag("模板推荐：新建副本", false), "模板推荐：新建副本");
  assert.equal(formatRecommendationTag("模板推荐：特大龙女", true), "Recommended: 特大龙女");
  assert.equal(formatRecommendationTag("模板推荐：原生登录", true), "Recommended: Native login");
  assert.equal(formatRecommendationTag("模板推荐：由引擎决定", true), "Recommended: Engine default");
  assert.equal(formatRecommendationTag("模板推荐：安装新身份", true), "Recommended: Install new identity");
  assert.deepEqual(keyToSupplyChoice(supplyChoiceToKey({ mode: "gateway", gatewayId: "gw-1" })), {
    mode: "gateway",
    gatewayId: "gw-1",
  });
  assert.deepEqual(keyToBindingChoice(bindingChoiceToKey({ mode: "use-existing", localId: "coder-local" })), {
    mode: "use-existing",
    localId: "coder-local",
  });

  // When a template identity binding recommends reusing an existing local identity, do not populate new-identity slots.
  const reusedFill = applyRecommendedSelections(
    {
      ...initialSelections,
      identityBindings: [
        {
          ...initialSelections.identityBindings[0],
          slot: {
            ...initialSelections.identityBindings[0].slot,
            recommended: { value: { mode: "use-existing", localId: "coder-local" }, label: "模板推荐：本机编码" },
          },
        },
      ],
    },
    {},
    false,
  );
  assert.deepEqual(reusedFill.next.identityBindings?.["identity-templates/coder"], { mode: "use-existing", localId: "coder-local" });
  assert.equal(reusedFill.next.identities?.["identity-templates/coder"], undefined);
});
