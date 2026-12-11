import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: `
      export { createElement } from "react";
      export { renderToStaticMarkup } from "react-dom/server";
      export { i18n } from "@vortex-of-ai/ai-weaver-ui";
      export { MarketSupplyPanel, MarketSupplyRefreshBar } from "./src/components/MarketSupplyPanel.tsx";
      export { MarketThreeWayDiff, formatFieldPathLabel, partitionDiffFields } from "./src/components/MarketThreeWayDiff.tsx";
      export { MarketAdopted, adoptedCategoryCounts, filterAdoptedCopies } from "./src/components/MarketAdopted.tsx";
      export { MarketFieldLifecycle } from "./src/components/MarketFieldLifecycle.tsx";
      export { MarketInstallPanel } from "./src/components/MarketInstallPanel.tsx";
      export {
        areMergeFieldsResolved,
        isDependencyDeltaSatisfied,
        isManualScaffoldCopy,
        isSupplyPlanSatisfied,
        renderedInlineSupplyConfirmId,
        shouldRenderInlineDeltaConfirm,
        syncSupplyChoiceWithFieldUpdates,
      } from "./src/market-supply-contract.ts";
      export {
        formatMarketIssueText,
        formatMarketReviewText,
        formatSupplyGuardDetail,
        formatUpgradeWarningText,
      } from "./src/identity-model.ts";
    `,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  write: false,
  alias: {
    react: fileURLToPath(new URL("../../node_modules/react", import.meta.url)),
    "react-dom": fileURLToPath(new URL("../../node_modules/react-dom", import.meta.url)),
  },
  define: { "process.env.NODE_ENV": '"production"' },
  banner: {
    js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(fileURLToPath(new URL("../../package.json", import.meta.url)))});`,
  },
});
const ui = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const {
  createElement,
  renderToStaticMarkup,
  i18n,
  MarketSupplyPanel,
  MarketSupplyRefreshBar,
  MarketThreeWayDiff,
  formatFieldPathLabel,
  partitionDiffFields,
  MarketAdopted,
  adoptedCategoryCounts,
  filterAdoptedCopies,
  MarketFieldLifecycle,
  MarketInstallPanel,
  areMergeFieldsResolved,
  isDependencyDeltaSatisfied,
  isManualScaffoldCopy,
  isSupplyPlanSatisfied,
  renderedInlineSupplyConfirmId,
  shouldRenderInlineDeltaConfirm,
  syncSupplyChoiceWithFieldUpdates,
  formatMarketIssueText,
  formatMarketReviewText,
  formatSupplyGuardDetail,
  formatUpgradeWarningText,
} = ui;

const sampleRefreshSummary = {
  refreshedAt: "2026-12-11T08:00:00.000Z",
  totalProbed: 4,
  liveCount: 1,
  cachedCount: 1,
  passthroughCount: 1,
  failedCount: 1,
  sources: [
    {
      sourceKey: "gateway:openai-api:openai-responses",
      kind: "gateway",
      id: "openai-api",
      name: "OpenAI Direct API",
      protocol: "openai-responses",
      freshness: "live",
      modelCount: 28,
      latencyMs: 312,
    },
    {
      sourceKey: "gateway:slow-relay:openai-chat",
      kind: "gateway",
      id: "slow-relay",
      name: "Slow Relay Gateway",
      protocol: "openai-chat",
      freshness: "cached-fallback",
      reason: "timeout",
      modelCount: 12,
      latencyMs: 4000,
      cachedAt: "2026-12-10T10:00:00.000Z",
    },
    {
      sourceKey: "gateway:open-proxy:openai-responses",
      kind: "gateway",
      id: "open-proxy",
      name: "Transparent Relay",
      protocol: "openai-responses",
      freshness: "passthrough",
    },
    {
      sourceKey: "gateway:sub-acct:openai-responses",
      kind: "gateway",
      id: "sub-acct",
      name: "Official Sub Gateway",
      protocol: "openai-responses",
      freshness: "unsupported",
      reason: "unsupported",
    },
  ],
};

function makeCandidate(overrides = {}) {
  return {
    id: "gateway:codex-cli:openai-api:openai-responses",
    mode: "gateway",
    harnessId: "codex-cli",
    harnessName: "Codex CLI",
    targetId: "codex-cli",
    gatewayId: "openai-api",
    gatewayName: "OpenAI Direct API",
    gatewayEntryKind: "provider",
    authMode: "api-key",
    protocol: "openai-responses",
    verdict: "supported-live",
    freshness: "live",
    isCurrentBinding: true,
    matchesRecommendedEngine: true,
    matchedModelId: "gpt-5.3",
    confirmed: true,
    ...overrides,
  };
}

test("MarketSupplyRefreshBar renders 4-state badges, loading state, and zero raw reason codes", () => {
  i18n.set("zh-CN");
  const html = renderToStaticMarkup(
    createElement(MarketSupplyRefreshBar, {
      summary: sampleRefreshSummary,
      refreshing: false,
      onForceRefresh: () => {},
    }),
  );
  assert.match(html, /远端模型列表实况/);
  assert.match(html, /实时 1/);
  assert.match(html, /缓存 1/);
  assert.match(html, /透传 1/);
  assert.match(html, /未就绪\/不支持 1/);
  assert.match(html, /刷新模型列表/);
  assert.match(html, /探测超时，已退化参考缓存/);
  assert.doesNotMatch(html, /network-error|cached-fallback/);
  assert.doesNotMatch(html, /<select\b|<datalist\b/i);

  const loadingHtml = renderToStaticMarkup(
    createElement(MarketSupplyRefreshBar, {
      summary: sampleRefreshSummary,
      refreshing: true,
      onForceRefresh: () => {},
    }),
  );
  assert.match(loadingHtml, /正在并发刷新本机供给的远端模型列表/);
});

test("MarketSupplyPanel renders green-reuse, confirm-degraded, no-supply, WP1 alias/ambiguous details, and WP2 M-06/M-07 fixes", () => {
  i18n.set("zh-CN");
  const greenPlan = {
    subjectId: "identity-templates/coder",
    targetModel: "gpt-5.3",
    targetReasoningEffort: "high",
    recommendedTargetId: "codex-cli",
    requiredProtocol: "openai-responses",
    status: "green-reuse",
    selectedCandidateId: "gateway:codex-cli:openai-api:openai-responses",
    keepLocalModelAllowed: true,
    summaryMessage: "当前供给实时支持 gpt-5.3，可直接复用。",
    candidates: [
      makeCandidate(),
      makeCandidate({
        id: "gateway:codex-cli:open-proxy:openai-responses",
        gatewayId: "open-proxy",
        gatewayName: "Transparent Relay",
        verdict: "passthrough-unverified",
        freshness: "passthrough",
        isCurrentBinding: false,
        confirmationId: "conf-pass-1",
        confirmed: false,
      }),
    ],
    refreshSummary: sampleRefreshSummary,
  };
  const greenHtml = renderToStaticMarkup(
    createElement(MarketSupplyPanel, {
      plan: greenPlan,
      onSelectCandidate: () => {},
      onForceRefresh: () => {},
    }),
  );
  assert.match(greenHtml, /data-status="green-reuse"/);
  assert.match(greenHtml, /绿灯复用/);
  assert.match(greenHtml, /当前已绑/);
  assert.match(greenHtml, /切换其他本机供给（2）/);
  assert.doesNotMatch(greenHtml, /<select\b|<datalist\b/i);

  // P3 regression: canonical English backend summaryMessage renders localized Chinese in zh-CN
  const backendEnglishSummaries = [
    { status: "green-reuse", summaryMessage: "The selected supply is compatible.", expect: /实时验证支持目标模型/ },
    { status: "green-reuse", keepLocalModelSelected: true, summaryMessage: "Keep the local model and its supply.", expect: /已选择保留本机模型与原供给/ },
    { status: "green-reuse", keepLocalModelSelected: true, choice: { keepLocalModel: false }, summaryMessage: "Keep the local model and its supply.", expect: /已保留本机模型与原供给/ },
    { status: "confirm-degraded", summaryMessage: "Confirm the selected model supply to continue.", expect: /请核对下方排序后的可用本机供给/ },
    { status: "no-supply", summaryMessage: "Configure a compatible engine or gateway and refresh.", expect: /本机暂未检测到支持目标模型的已就绪供给/ },
  ];
  for (const { choice, expect: expectRe, ...overrides } of backendEnglishSummaries) {
    const zhHtml = renderToStaticMarkup(
      createElement(MarketSupplyPanel, {
        plan: { ...greenPlan, ...overrides },
        choice,
        onSelectCandidate: () => {},
      }),
    );
    assert.match(zhHtml, expectRe);
    assert.doesNotMatch(zhHtml, /The selected supply is compatible\.|Keep the local model and its supply\.|Confirm the selected model supply to continue\.|Configure a compatible engine or gateway and refresh\./);
  }

  // WP1 M-04 alias outbound model notice + WP1 M-05 ambiguous routes
  const aliasPlan = {
    ...greenPlan,
    status: "confirm-degraded",
    selectedCandidateId: "gateway:codex-cli:group-alias:openai-responses",
    candidates: [
      makeCandidate({
        id: "gateway:codex-cli:group-alias:openai-responses",
        gatewayId: "group-alias",
        gatewayName: "Alias Router Group",
        gatewayEntryKind: "group",
        verdict: "passthrough-unverified",
        freshness: "live",
        matchedModelId: "gpt-5.3",
        guardDetail: {
          code: "MODEL_GROUP_MODEL_ALIAS",
          params: { model: "gpt-5.3", upstreamModel: "gpt-5.2", routes: [{ gatewayId: "gw-old", model: "gpt-5.2" }] },
        },
        confirmationId: "conf-alias-1",
        confirmed: false,
      }),
    ],
  };
  const aliasZh = renderToStaticMarkup(
    createElement(MarketSupplyPanel, {
      plan: aliasPlan,
      onSelectCandidate: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(aliasZh, /出站模型别名提示/);
  assert.match(aliasZh, /gpt-5\.2/);
  assert.doesNotMatch(aliasZh, /MODEL_GROUP_MODEL_ALIAS|\[object Object\]/);

  i18n.set("en");
  const aliasEn = renderToStaticMarkup(
    createElement(MarketSupplyPanel, {
      plan: aliasPlan,
      onSelectCandidate: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(aliasEn, /Outbound Model Alias Notice/);
  assert.match(aliasEn, /gpt-5\.2/);
  assert.doesNotMatch(aliasEn, /[\u4e00-\u9fff]|MODEL_GROUP_MODEL_ALIAS/);

  // WP2 M-07: SUPPLY_LOGIN_UNVERIFIED renders clear sign-in verification notice
  const unverifiedLoginPlan = {
    ...greenPlan,
    targetModel: undefined,
    status: "confirm-degraded",
    selectedCandidateId: "native:codex-cli",
    candidates: [
      makeCandidate({
        id: "native:codex-cli",
        mode: "native",
        gatewayId: undefined,
        gatewayName: undefined,
        verdict: "passthrough-unverified",
        freshness: "passthrough",
        matchedModelId: undefined,
        guardDetail: { code: "SUPPLY_LOGIN_UNVERIFIED" },
        confirmationId: "conf-login-1",
        confirmed: false,
      }),
    ],
  };
  const loginEn = renderToStaticMarkup(
    createElement(MarketSupplyPanel, {
      plan: unverifiedLoginPlan,
      onSelectCandidate: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(loginEn, /Engine Sign-In Unverified/);
  assert.match(loginEn, /sign-in/i);
  assert.doesNotMatch(loginEn, /[\u4e00-\u9fff]|SUPPLY_LOGIN_UNVERIFIED/);
  i18n.set("zh-CN");

  // WP2 M-06: no-supply must NOT disable compatible candidates
  const noSupplyWithFallback = {
    ...greenPlan,
    status: "no-supply",
    selectedCandidateId: undefined,
    guardCode: "MODEL_GROUP_VIRTUAL_MISMATCH",
    candidates: [
      makeCandidate({
        id: "gateway:codex-cli:virt-group:openai-responses",
        gatewayId: "virt-group",
        gatewayName: "Virtual Model Group",
        gatewayEntryKind: "group",
        verdict: "unsupported",
        guardCode: "MODEL_GROUP_VIRTUAL_MISMATCH",
        guardDetail: { code: "MODEL_GROUP_VIRTUAL_MISMATCH", params: { model: "gpt-5.3" } },
        confirmed: false,
      }),
      makeCandidate({
        id: "gateway:codex-cli:direct-live:openai-responses",
        gatewayId: "direct-live",
        gatewayName: "Direct Live API",
        verdict: "supported-live",
        isCurrentBinding: false,
        confirmed: false,
      }),
    ],
  };
  const noSupplyHtml = renderToStaticMarkup(
    createElement(MarketSupplyPanel, {
      plan: noSupplyWithFallback,
      onSelectCandidate: () => {},
      onKeepLocalModel: () => {},
      onOpenGateOfAi: () => {},
      onForceRefresh: () => {},
    }),
  );
  assert.match(noSupplyHtml, /data-status="no-supply"/);
  assert.match(noSupplyHtml, /<input[^>]*disabled=""[^>]*value="gateway:codex-cli:virt-group:openai-responses"/);
  const directInput = noSupplyHtml.match(/<input[^>]*value="gateway:codex-cli:direct-live:openai-responses"[^>]*>/)?.[0] ?? "";
  assert.ok(directInput.length > 0, "expected direct-live radio input");
  assert.doesNotMatch(directInput, /\bdisabled\b/);
  assert.doesNotMatch(directInput, /\bchecked\b/);
  assert.doesNotMatch(noSupplyHtml, /MODEL_GROUP_VIRTUAL_MISMATCH/);

  const keptLocalHtml = renderToStaticMarkup(
    createElement(MarketSupplyPanel, {
      plan: { ...noSupplyWithFallback, keepLocalModelSelected: true },
      onKeepLocalModel: () => {},
    }),
  );
  assert.match(keptLocalHtml, /已选择保留本机模型与原供给/);
});

test("WP3 M-11: keep-existing, save-as-new, and DEPENDENCY_TARGET_CONFLICT render checkable confirmations without deadlock", () => {
  i18n.set("zh-CN");
  const collidingToolDelta = {
    marketId: "mcps/shared-tool",
    kind: "mcp",
    action: "add",
    name: "Shared Tool MCP",
    referencedBy: ["alpha", "beta"],
    targetLocalId: "shared-tool",
    versionTo: "2.0.0",
    collision: {
      existingLocalId: "shared-tool",
      suggestedLocalId: "shared-tool-2",
      canKeepExisting: true,
    },
    confirmationId: "conf-tool-keep-1",
    confirmed: false,
  };
  const matchingReview = {
    confirmationId: "conf-tool-keep-1",
    packageId: "mcps/shared-tool",
    kind: "tools",
    label: "确认挂载工具",
    value: "shared-tool (stdio: npx @acme/shared-tool)",
    confirmed: false,
  };

  // M-11: keep-existing MUST require and render inline confirmation checkbox
  assert.equal(shouldRenderInlineDeltaConfirm(collidingToolDelta, { action: "keep-existing", localId: "shared-tool" }), true);
  assert.equal(isDependencyDeltaSatisfied(collidingToolDelta, { action: "keep-existing", localId: "shared-tool" }, []), false);
  assert.equal(isDependencyDeltaSatisfied(collidingToolDelta, { action: "keep-existing", localId: "shared-tool" }, ["conf-tool-keep-1"]), true);

  const keepExistingHtml = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields: [],
      choices: {},
      dependencyDeltas: [collidingToolDelta],
      dependencyOptions: { "mcps/shared-tool": { action: "keep-existing", localId: "shared-tool" } },
      reviews: [matchingReview],
      confirmations: [],
      onChoiceChange: () => {},
      onDependencyChange: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(keepExistingHtml, /type="checkbox"/);
  assert.match(keepExistingHtml, /确认挂载本机已有资源「shared-tool」/);
  assert.match(keepExistingHtml, /npx @acme\/shared-tool/);

  // M-11: save-as-new with confirmationId also renders a visible checkbox
  assert.equal(shouldRenderInlineDeltaConfirm(collidingToolDelta, { action: "save-as-new", localId: "shared-tool-2" }), true);
  const saveNewHtml = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields: [],
      choices: {},
      dependencyDeltas: [collidingToolDelta],
      dependencyOptions: { "mcps/shared-tool": { action: "save-as-new", localId: "shared-tool-2" } },
      reviews: [matchingReview],
      confirmations: [],
      onChoiceChange: () => {},
      onDependencyChange: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(saveNewHtml, /type="checkbox"/);
  assert.match(saveNewHtml, /确认另存挂载「shared-tool-2」/);

  // Unchosen collision does NOT suppress standalone reviews via shouldRenderInlineDeltaConfirm
  assert.equal(shouldRenderInlineDeltaConfirm(collidingToolDelta, undefined), false);

  // Path conflict (canKeepExisting = false) hides keep-existing/overwrite and highlights remap
  const pathConflictDelta = {
    marketId: "mcps/other-tool",
    kind: "mcp",
    action: "add",
    name: "Other Tool",
    collision: {
      existingLocalId: "shared-tool",
      suggestedLocalId: "shared-tool-2",
      canKeepExisting: false,
    },
    confirmationId: "conf-remap-1",
    confirmed: false,
  };
  const conflictHtml = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields: [],
      choices: {},
      dependencyDeltas: [pathConflictDelta],
      dependencyOptions: {},
      confirmations: [],
      onChoiceChange: () => {},
      onDependencyChange: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(conflictHtml, /多个依赖竞争同一目标路径「shared-tool」/);
  assert.match(conflictHtml, /另存「shared-tool-2」并自动重映射/);
  assert.doesNotMatch(conflictHtml, /保留本机现有/);
  assert.doesNotMatch(conflictHtml, /显式覆盖本机/);

  // Remove delta without versionTo has no dangling arrow
  const removeHtml = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields: [],
      choices: {},
      dependencyDeltas: [
        { marketId: "identity-templates/base-member", kind: "identity", action: "remove", name: "Base Member", versionFrom: "1.0.0", confirmed: true },
      ],
      onChoiceChange: () => {},
    }),
  );
  assert.match(removeHtml, />v1\.0\.0</);
  assert.doesNotMatch(removeHtml, /v1\.0\.0 →\s*</);
});

test("WP5 M-13: keepLocalModel only binds to model row and stays independent of reasoningEffort across single and bulk updates", () => {
  const fields = [
    { id: "f-model", path: ["model"], base: "gpt-5.2", local: "gpt-5.2-local", upstream: "gpt-5.3", kind: "conflict" },
    { id: "f-effort", path: ["reasoningEffort"], base: "medium", local: "low", upstream: "high", kind: "conflict" },
  ];

  // keepLocalModelActive resolves model conflict ONLY, NOT reasoningEffort
  assert.equal(areMergeFieldsResolved(fields, {}, true), false);
  assert.equal(areMergeFieldsResolved(fields, { "f-effort": "use-upstream" }, true), true);

  // Single-row reasoningEffort update does NOT flip keepLocalModel
  const kept = syncSupplyChoiceWithFieldUpdates(true, fields, { "f-model": "keep-local" }, undefined);
  assert.deepEqual(kept, { keepLocalModel: true });
  const afterEffortUpstream = syncSupplyChoiceWithFieldUpdates(true, fields, { "f-effort": "use-upstream" }, kept);
  assert.deepEqual(afterEffortUpstream, { keepLocalModel: true });

  // Bulk choice update syncs model -> keepLocalModel identically to single-row update
  const afterBulkUpstream = syncSupplyChoiceWithFieldUpdates(
    true,
    fields,
    { "f-model": "use-upstream", "f-effort": "use-upstream" },
    kept,
  );
  assert.deepEqual(afterBulkUpstream, { keepLocalModel: false });
  const afterBulkLocal = syncSupplyChoiceWithFieldUpdates(
    true,
    fields,
    { "f-model": "keep-local", "f-effort": "keep-local" },
    afterBulkUpstream,
  );
  assert.deepEqual(afterBulkLocal, { keepLocalModel: true });
});

test("MarketThreeWayDiff groups 9-seat members by member.id, folds clean seats, and renders deduplicated collision dependency cards", () => {
  i18n.set("zh-CN");
  const fields = [
    { id: "f-lead-dispatch", path: ["leadDispatchOnly"], base: false, local: false, upstream: true, kind: "upstream" },
    { id: "f-shared-tools", path: ["sharedTools"], base: [], local: [{ kind: "combination", id: "ui-polish-kit" }], upstream: [{ kind: "skill", id: "review" }], kind: "conflict" },
    { id: "m-lead-inst", path: ["members", "lead", "instructions"], base: "old", local: "local-lead", upstream: "upstream-lead", kind: "conflict" },
    { id: "m-fe-tools", path: ["members", "fe", "tools"], base: [], local: [], upstream: [{ kind: "combination", id: "ui-polish-kit" }], kind: "upstream" },
    { id: "m-be-fb", path: ["members", "be", "fallbackIdentities"], base: [], local: [], upstream: ["dragon-sol"], kind: "upstream" },
    { id: "m-qa-add", path: ["members", "qa-1"], base: null, local: null, upstream: { id: "qa-1", name: "QA 审查席", identity: "neko" }, kind: "upstream" },
    { id: "m-old-rm", path: ["members", "legacy"], base: { id: "legacy", name: "旧席位" }, local: { id: "legacy", name: "旧席位" }, upstream: null, kind: "upstream" },
  ];

  const { scalarFields, memberGroups } = partitionDiffFields(fields);
  assert.equal(scalarFields.length, 2);
  assert.equal(memberGroups.length, 5);
  assert.equal(memberGroups[0].memberId, "lead");
  assert.equal(memberGroups[0].conflictCount, 1);
  assert.equal(memberGroups[3].status, "added");
  assert.equal(memberGroups[3].displayName, "QA 审查席");
  assert.equal(memberGroups[4].status, "removed");
  assert.equal(formatFieldPathLabel(["members", "be", "fallbackIdentities"]), "岗位候补链");
  assert.equal(formatFieldPathLabel(["members", "fe", "harness"]), "绑定引擎");

  const dependencyDeltas = [
    {
      marketId: "identity-templates/dragon-sol",
      kind: "identity",
      action: "add",
      name: "Dragon Sol",
      referencedBy: ["后端-A", "后端-B", "后端-C"],
      versionTo: "2.0.0",
      collision: {
        existingLocalId: "dragon-sol",
        suggestedLocalId: "dragon-sol-2",
        canKeepExisting: true,
      },
      supplyPlan: {
        subjectId: "identity-templates/dragon-sol",
        targetModel: "gpt-5.3",
        status: "confirm-degraded",
        selectedCandidateId: "gateway:codex-cli:openai-api:openai-responses",
        keepLocalModelAllowed: false,
        summaryMessage: "可用 API Key 候选",
        candidates: [
          makeCandidate({
            verdict: "passthrough-unverified",
            freshness: "passthrough",
            confirmationId: "conf-dep-supply",
            confirmed: false,
          }),
        ],
        refreshSummary: sampleRefreshSummary,
      },
      confirmationId: "conf-overwrite-dragon",
      confirmed: false,
    },
    {
      marketId: "combination:ui-polish-kit",
      kind: "combination",
      action: "missing-local",
      name: "ui-polish-kit",
      referencedBy: ["前端-neko"],
      confirmed: false,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields,
      choices: {},
      dependencyDeltas,
      dependencyOptions: {},
      confirmations: [],
      onChoiceChange: () => {},
      onDependencyChange: () => {},
      onToggleConfirm: () => {},
    }),
  );

  assert.match(html, /负责人仅统筹不亲自执行/);
  assert.match(html, /全组共享工具/);
  assert.match(html, /封存基线/);
  assert.match(html, /本机当前/);
  assert.match(html, /上游新版/);
  assert.match(html, /成员岗位逐席差异（5 席）/);
  assert.match(html, /QA 审查席/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /引用席位（3）/);
  assert.match(html, /保留本机现有/);
  assert.match(html, /另存「dragon-sol-2」并自动重映射/);
  assert.match(html, /显式覆盖本机/);
  assert.match(html, /保留引用（稍后在 AI之手 创建）/);
  assert.doesNotMatch(html, /<select\b|<datalist\b/i);
});

test("MarketAdopted displays all resource types, filters by category, drops needsRebind lock, and closes provider_preset", () => {
  i18n.set("zh-CN");
  const copies = [
    {
      type: "identity_template",
      localId: "neko",
      name: "Neko",
      base: { id: "identity-templates/neko", version: "1.0.0", commit: "aaaa111" },
      update: { id: "identity-templates/neko", version: "1.1.0", commit: "bbbb222" },
      needsRebind: true,
    },
    {
      type: "group_template",
      localId: "market-upgrade-squad",
      name: "市集升级专项组模板",
      base: { id: "group-templates/market-upgrade-squad", version: "1.0.0", commit: "cccc333" },
      update: { id: "group-templates/market-upgrade-squad", version: "2.0.0", commit: "dddd444" },
    },
    {
      type: "secretary_template",
      localId: "chief-secretary",
      name: "首席秘书",
      base: { id: "secretary-templates/chief-secretary", version: "1.0.0", commit: "eeee555" },
      update: { id: "secretary-templates/chief-secretary", version: "1.2.0", commit: "ffff666" },
    },
    {
      type: "skill",
      localId: "emil-design-eng",
      name: "Emil Design Eng",
      base: { id: "skills/emil-design-eng", version: "1.0.0", commit: "1111aaa" },
    },
    {
      type: "provider_preset",
      localId: "openai-official",
      name: "OpenAI 预设",
      upgradePolicy: "manual-scaffold",
      base: { id: "provider-presets/openai-official", version: "1.0.0", commit: "2222bbb" },
      update: { id: "provider-presets/openai-official", version: "1.1.0", commit: "3333ccc" },
    },
  ];

  assert.equal(isManualScaffoldCopy(copies[4]), true);
  assert.equal(isManualScaffoldCopy(copies[1]), false);
  const counts = adoptedCategoryCounts(copies);
  assert.equal(counts.all.total, 5);
  assert.equal(counts.all.updates, 3);
  assert.equal(counts.provider_preset.updates, 0);
  assert.equal(filterAdoptedCopies(copies, "tools").length, 1);
  assert.equal(filterAdoptedCopies(copies, "group_template").length, 1);

  const html = renderToStaticMarkup(
    createElement(MarketAdopted, {
      adopted: { copies, loading: false, error: "", reload: async () => {} },
      selected: copies[4],
      busy: false,
      onPreview: () => {},
      onClose: () => {},
      onApplied: () => {},
      onBusy: () => {},
      onMarket: () => {},
    }),
  );

  assert.match(html, /全部/);
  assert.match(html, /身份/);
  assert.match(html, /项目组模板/);
  assert.match(html, /秘书模板/);
  assert.match(html, /Skill &amp; MCP/);
  assert.match(html, /供应商预设/);
  assert.match(html, /3 个副本有更新/);
  assert.match(html, /市集升级专项组模板/);
  assert.match(html, /首席秘书/);
  assert.doesNotMatch(html, /新版改变了锁定依赖/);
  assert.match(html, /一次性建站预设/);
  assert.match(html, /不支持远端原地覆盖/);
  assert.match(html, /另装新副本/);
  assert.doesNotMatch(html, /预览此副本的更新/);
});

test("WP6 B-4/M-21: structured guardDetail, issues, reviews, and warnings render cleanly in en with zero Chinese or raw codes", () => {
  i18n.set("en");

  const guardDetails = [
    { code: "MODEL_GROUP_VIRTUAL_MISMATCH", params: { model: "gpt-5.3" } },
    { code: "MODEL_GROUP_ROUTE_PINNED_DIFF", params: { model: "gpt-5.3", routes: [{ gatewayId: "gw-fast", model: "gpt-5.2" }] } },
    { code: "MODEL_GROUP_ROUTE_PINNED_MISMATCH", params: { model: "gpt-5.3", routes: [{ gatewayId: "gw-fast", model: "gpt-5.2" }] } },
    { code: "MODEL_GROUP_MIXED_PINNED_ROUTES", params: { model: "gpt-5.3", routes: [{ gatewayId: "gw-fast", model: "gpt-5.2" }] } },
    { code: "MODEL_GROUP_NO_MODEL_ROUTE", params: { model: "gpt-5.3" } },
    { code: "MODEL_GROUP_MODEL_ALIAS", params: { model: "gpt-5.3", upstreamModel: "gpt-5.2" } },
    { code: "MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS", params: { routes: [{ gatewayId: "a", model: "vendor/6.3" }, { gatewayId: "b", model: "6.3" }] } },
    { code: "MODEL_GROUP_NO_READY_ROUTE" },
    { code: "SUPPLY_LOGIN_UNVERIFIED" },
    { code: "SUPPLY_REASONING_UNSUPPORTED", params: { reasoningEffort: "xhigh" } },
    { code: "SUPPLY_ENGINE_UNAVAILABLE" },
    { code: "SUPPLY_GATEWAY_REQUIRED", params: { protocol: "openai-responses" } },
    { code: "SUPPLY_PROTOCOL_MISMATCH", params: { protocol: "anthropic-messages" } },
    { code: "SUPPLY_GATEWAY_NOT_READY" },
  ];
  for (const detail of guardDetails) {
    const text = formatSupplyGuardDetail(detail, true);
    assert.ok(text && text.length > 0, `expected localized text for ${detail.code}`);
    assert.doesNotMatch(text, /[\u4e00-\u9fff]/, `Chinese leaked for ${detail.code}: ${text}`);
    assert.doesNotMatch(text, new RegExp(detail.code), `raw code leaked for ${detail.code}`);
  }

  const issues = [
    { code: "DEPENDENCY_TARGET_CONFLICT", message: "中文冲突", params: { localId: "shared", packages: ["mcps/a", "mcps/b"] } },
    { code: "DEPENDENCY_TARGET_CONFLICT", message: "中文冲突", params: { localId: "shared", marketId: "mcps/a", otherMarketId: "mcps/b" } },
    { code: "INVALID_TEMPLATE_FIELD", message: "封存字段 members 无效。", params: { field: "members" } },
    { code: "DEPENDENCY_NOT_LOCKED", message: "缺少锁定版本", params: { marketId: "mcps/foo" } },
    { code: "DEPENDENCY_NOT_READY", message: "无法准备依赖", params: { marketId: "mcps/foo" } },
    { code: "TEMPLATE_STRUCTURE_INVALID", message: "合并后的模板未通过本机结构校验。" },
    { code: "TOOL_NOT_FOUND", message: "找不到工具", params: { kind: "mcp", id: "missing-mcp" } },
    { code: "TOOL_NOT_FOUND", message: "工具组合 kit 的工具 missing-mcp 无法使用。", params: { id: "missing-mcp", combination: "kit" } },
    { code: "TOOL_VERSION_UNSUPPORTED", message: "不支持固定版本", params: { kind: "skill", id: "foo", version: "1.0.0" } },
    { code: "TOOL_VERSION_UNSUPPORTED", message: "工具组合 kit 的工具 foo 无法使用。", params: { id: "foo", combination: "kit" } },
    { code: "TOOL_CONFLICT", message: "目标冲突", params: { target: "mcp:dup" } },
    { code: "TOOL_CONFLICT", message: "工具组合 kit 的工具 dup 无法使用。", params: { id: "dup", combination: "kit" } },
    { code: "PROVIDER_PRESET_LOCAL_OWNED", message: "PROVIDER_PRESET_LOCAL_OWNED" },
    { code: "MODEL_GROUP_VIRTUAL_MISMATCH", message: "中文后端提示" },
  ];
  for (const issue of issues) {
    const text = formatMarketIssueText(issue, true);
    assert.ok(text && text.length > 0, `expected localized issue text for ${issue.code}`);
    assert.doesNotMatch(text, /[\u4e00-\u9fff]/, `Chinese leaked for issue ${issue.code}: ${text}`);
    assert.doesNotMatch(text, new RegExp(issue.code), `raw code leaked for issue ${issue.code}`);
  }

  const secReview = formatMarketReviewText(
    {
      kind: "auth",
      packageId: "secretary-templates/chief",
      label: "确认更换秘书主身份",
      value: "scribe-v2（活跃会话将归档并重建）",
      detail: { code: "SECRETARY_IDENTITY_REBIND", params: { identityId: "scribe-v2" } },
    },
    true,
  );
  assert.match(secReview.label, /secretary primary identity/i);
  assert.match(secReview.value, /scribe-v2/);
  assert.doesNotMatch(secReview.label + secReview.value, /[\u4e00-\u9fff]|SECRETARY_IDENTITY_REBIND/);

  const scopeReview = formatMarketReviewText(
    {
      kind: "tools",
      packageId: "mcps/fs",
      label: "确认扩大工具挂载范围",
      value: "fs -> sharedTools",
      detail: { code: "TOOL_SCOPE_EXPANDED", params: { tools: ["mcp:fs"], seats: ["sharedTools", "alpha"] } },
    },
    true,
  );
  assert.match(scopeReview.label, /expanded tool/i);
  assert.match(scopeReview.value, /mcp:fs/);
  assert.match(scopeReview.value, /sharedTools/);
  assert.doesNotMatch(scopeReview.label + scopeReview.value, /[\u4e00-\u9fff]|TOOL_SCOPE_EXPANDED/);

  const toolReviews = [
    {
      kind: "tools",
      packageId: "identity-templates/neko",
      label: "确认挂载工具",
      value: "fetch-local · Fetch Tool @ 1.2.0 · abc1234 · https://mcp.example.com",
      detail: { code: "TOOL_KEEP_EXISTING", params: { id: "fetch-local", package: "mcps/fetch" } },
      expectLabel: /existing tool/i,
      expectValue: /fetch-local · Fetch Tool @ 1\.2\.0/,
    },
    {
      kind: "tools",
      packageId: "identity-templates/neko",
      label: "确认新增或替换工具",
      value: "Code Search @ 2.0.0 · def5678 · npx",
      detail: { code: "TOOL_INSTALL_OR_REPLACE", params: { id: "code-search", package: "mcps/code-search" } },
      expectLabel: /adding or replacing tool/i,
      expectValue: /Code Search @ 2\.0\.0 · def5678 · npx/,
    },
    {
      kind: "tools",
      packageId: "group-templates/squad",
      label: "确认挂载工具组合",
      value: "ui-polish-kit",
      detail: { code: "TOOL_COMBINATION_ATTACH", params: { id: "ui-polish-kit" } },
      expectLabel: /attaching tool combination/i,
      expectValue: /ui-polish-kit/,
    },
    {
      kind: "auth",
      packageId: "identity-templates/neko",
      label: "确认复用已有浏览器资料",
      value: "neko-profile",
      detail: { code: "BROWSER_PROFILE_REUSE", params: { id: "neko-profile" } },
      expectLabel: /browser profile/i,
      expectValue: /neko-profile/,
    },
    {
      kind: "auth",
      packageId: "identity-templates/neko",
      label: "确认身份供给绑定",
      value: "OpenAI Direct (gpt-5.3)",
      detail: { code: "SUPPLY_BINDING_CONFIRM", params: { name: "OpenAI Direct (gpt-5.3)" } },
      expectLabel: /supply binding/i,
      expectValue: /OpenAI Direct \(gpt-5\.3\)/,
    },
  ];
  for (const row of toolReviews) {
    const enOut = formatMarketReviewText(row, true);
    assert.match(enOut.label, row.expectLabel);
    assert.match(enOut.value, row.expectValue);
    assert.doesNotMatch(enOut.label + enOut.value, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(enOut.label + enOut.value, new RegExp(row.detail.code));
  }

  const warnText = formatUpgradeWarningText({ code: "SECRETARY_SESSION_CLEANUP_FAILED" });
  assert.ok(warnText && warnText.includes("committed"));
  assert.doesNotMatch(warnText, /[\u4e00-\u9fff]|SECRETARY_SESSION_CLEANUP_FAILED/);

  // Bilingual MarketThreeWayDiff & MarketAdopted render zero Chinese
  const diffHtml = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields: [
        { id: "m1", path: ["model"], base: "gpt-5.2", local: "gpt-5.2-custom", upstream: "gpt-5.3", kind: "conflict" },
        { id: "s1", path: ["members", "lead", "overrideName"], base: null, local: null, upstream: "{identity}-lead", kind: "upstream" },
      ],
      choices: {},
      dependencyDeltas: [
        {
          marketId: "identity-templates/coder",
          kind: "identity",
          action: "add",
          name: "Coder",
          referencedBy: ["backend-a", "backend-b", "项目组共享工具"],
          collision: { existingLocalId: "coder", suggestedLocalId: "coder-2", canKeepExisting: true },
          confirmationId: "c-en",
          confirmed: false,
        },
      ],
      dependencyOptions: {},
      confirmations: [],
      onChoiceChange: () => {},
      onDependencyChange: () => {},
      onToggleConfirm: () => {},
    }),
  );
  assert.match(diffHtml, /Three-Way Asset Diff/);
  assert.match(diffHtml, /Sealed Baseline/);
  assert.match(diffHtml, /Save as “coder-2”/);
  assert.match(diffHtml, /Shared Group Tools/);
  assert.doesNotMatch(diffHtml, /[\u4e00-\u9fff]/);

  const adoptedHtml = renderToStaticMarkup(
    createElement(MarketAdopted, {
      adopted: {
        copies: [
          {
            type: "group_template",
            localId: "team-en",
            name: "Core Squad",
            base: { id: "group-templates/team-en", version: "1.0.0", commit: "abc1234" },
            update: { id: "group-templates/team-en", version: "2.0.0", commit: "def5678" },
          },
          {
            type: "provider_preset",
            localId: "openai-en",
            name: "OpenAI Preset",
            upgradePolicy: "manual-scaffold",
            base: { id: "provider-presets/openai-en", version: "1.0.0", commit: "1234abc" },
          },
        ],
        loading: false,
        error: "",
        reload: async () => {},
      },
      busy: false,
      onPreview: () => {},
      onClose: () => {},
      onApplied: () => {},
      onBusy: () => {},
      onMarket: () => {},
    }),
  );
  assert.match(adoptedHtml, /Group Templates/);
  assert.match(adoptedHtml, /Local-owned scaffold/);
  assert.doesNotMatch(adoptedHtml, /[\u4e00-\u9fff]/);
  i18n.set("zh-CN");
});

test("WP6 M-22 + B-1/B-2/B-3: market.css enforces zero transition:all, zero raw hex in upgrade rules, and responsive safeguards without comment anchors", async () => {
  const css = await readFile(fileURLToPath(new URL("../src/components/market.css", import.meta.url)), "utf8");
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");

  // Zero transition:all anywhere in market.css
  assert.doesNotMatch(stripped, /transition\s*:\s*all\b/i);

  // Zero raw hex colors in upgrade/supply/diff/dep/adopted/lifecycle/review/collision selectors
  const upgradeRuleRe = /\.(?:market-(?:supply|diff|dep|adopted|lifecycle|review|collision|choice|member|anchor|disclosure|mini|target|provider-local))[^{]*\{[^{}]*\}/g;
  const upgradeBlocks = stripped.match(upgradeRuleRe) ?? [];
  assert.ok(upgradeBlocks.length >= 20, "expected upgrade CSS rule blocks");
  for (const block of upgradeBlocks) {
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, `raw hex color in upgrade CSS block: ${block}`);
  }

  // B-1: .market-adopted-meta must NOT have a 240px flex-basis that stretches vertical cards at 390×844
  assert.doesNotMatch(stripped, /\.market-adopted-meta\s*\{[^}]*240px/);
  assert.match(stripped, /@media\s*\(max-width:\s*640px\)[\s\S]*\.market-adopted-meta\s*\{[^}]*flex:\s*0 1 auto/);

  // B-2: OverwriteCard, table.market-diff, and narrow long buttons wrap cleanly without overflow
  assert.match(stripped, /\.market-overwrite-card\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%/);
  assert.match(stripped, /\.market-diff\s*\{[^}]*table-layout:\s*fixed/);
  assert.match(stripped, /@media\s*\(max-width:\s*640px\)[\s\S]*\.market-supply-actions\s*>\s*\.sp-button[\s\S]*white-space:\s*normal/);
  assert.match(stripped, /@media\s*\(max-width:\s*640px\)[\s\S]*\.market-collision-actions\s*>\s*\.sp-button[\s\S]*white-space:\s*normal/);
  assert.match(stripped, /@media\s*\(max-width:\s*640px\)[\s\S]*\.market-overwrite-buttons\s*>\s*\.sp-button[\s\S]*white-space:\s*normal/);

  // B-3: Split-pane left list header stacks cleanly under <=480px list pane & actions wrap
  assert.match(stripped, /@container\s+sld-list\s*\(max-width:\s*480px\)/);
  assert.match(stripped, /\.market-adopted-actions\s*\{[^}]*flex-wrap:\s*wrap/);
});

test("supply readiness, inline confirm consistency, 16-seat stress, and zero forbidden controls or agora leaks", async () => {
  i18n.set("zh-CN");
  const degradedPlan = {
    subjectId: "id/1",
    status: "confirm-degraded",
    selectedCandidateId: "cand-1",
    keepLocalModelAllowed: true,
    summaryMessage: "",
    candidates: [makeCandidate({ id: "cand-1", verdict: "supported-cached", confirmationId: "c1", confirmed: false })],
    refreshSummary: sampleRefreshSummary,
  };
  assert.equal(renderedInlineSupplyConfirmId(degradedPlan, undefined), "c1");
  assert.equal(renderedInlineSupplyConfirmId(degradedPlan, { keepLocalModel: true }), undefined);
  assert.equal(isSupplyPlanSatisfied(degradedPlan, undefined, []), false);
  assert.equal(isSupplyPlanSatisfied(degradedPlan, undefined, ["c1"]), true);
  assert.equal(isSupplyPlanSatisfied({ ...degradedPlan, status: "no-supply" }, undefined, []), false);
  assert.equal(isSupplyPlanSatisfied({ ...degradedPlan, status: "no-supply" }, { keepLocalModel: true }, []), true);

  // 16-seat stress test
  const sixteenSeatFields = Array.from({ length: 16 }, (_, idx) => ({
    id: `seat-${idx}`,
    path: ["members", `seat-${idx + 1}`, "instructions"],
    base: "base",
    local: idx === 0 ? "local-override" : "base",
    upstream: `upstream-instruction-${idx + 1}`,
    kind: idx === 0 ? "conflict" : "upstream",
  }));
  const diffHtml = renderToStaticMarkup(
    createElement(MarketThreeWayDiff, {
      fields: sixteenSeatFields,
      choices: {},
      onChoiceChange: () => {},
    }),
  );
  assert.match(diffHtml, /成员岗位逐席差异（16 席）/);
  assert.equal((diffHtml.match(/aria-expanded="true"/g) ?? []).length, 1);
  assert.equal((diffHtml.match(/aria-expanded="false"/g) ?? []).length, 15);

  const lifecycleHtml = renderToStaticMarkup(
    createElement(MarketFieldLifecycle, {
      action: {
        mode: "merge",
        resource: "identity",
        localId: "neko",
        target: { id: "identity-templates/neko", version: "2.0.0", commit: "abcdef1234" },
      },
      onBusy: () => {},
    }),
  );
  assert.match(lifecycleHtml, /身份模板升级预览/);

  const installHtml = renderToStaticMarkup(
    createElement(MarketInstallPanel, {
      pin: { id: "identity-templates/neko", version: "2.0.0", commit: "abcdef1234" },
      versions: [],
      onSelect: () => {},
      active: true,
      onCancel: () => {},
      onInstalled: () => {},
      onBusy: () => {},
    }),
  );
  assert.match(installHtml, /market-preview-container/);

  for (const rel of [
    "../src/market-supply-contract.ts",
    "../src/market-model.ts",
    "../src/identity-model.ts",
    "../src/MarketHubApp.tsx",
    "../src/components/MarketSupplyPanel.tsx",
    "../src/components/MarketThreeWayDiff.tsx",
    "../src/components/MarketFieldLifecycle.tsx",
    "../src/components/MarketInstallPanel.tsx",
    "../src/components/MarketAdopted.tsx",
    "../src/components/market.css",
  ]) {
    const src = await readFile(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    assert.doesNotMatch(src, /<(select|datalist)\b/i, `${rel} must not use native select/datalist`);
    assert.doesNotMatch(src, /__vortexShell/, `${rel} must not access __vortexShell directly`);
    assert.doesNotMatch(src, /\bagora[.-]/i, `${rel} must not contain legacy agora. or agora- prefix`);
  }
});
