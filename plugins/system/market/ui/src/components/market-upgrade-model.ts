import type {
  IdentityReferencesView,
  MarketChange,
  MarketCompatFieldCheck,
  MarketDependencyChange,
  MarketExecutionStepResult,
  MarketIdentityOptions,
  MarketIdentitySupplyChoice,
  MarketInitialSelections,
  MarketInstallOptions,
  MarketInstallResult,
  MarketPackageType,
  MarketPreview,
  MarketTemplateIdentityBindingChoice,
  MarketUpgradeItem,
  MergeChoice,
  MergeFieldItem,
} from "@shiko-ai/system-shared/browser";

export type BadgeTone = "idle" | "info" | "working" | "waiting" | "ok" | "error";

export interface InitialSelectionStats {
  total: number;
  filled: number;
  missing: number;
  fillableByRecommendation: number;
  unrecommendedMissing: number;
}

export interface UpgradeSummary {
  identityCount: number;
  otherCount: number;
  conflictsTotal: number;
  conflictsUnresolved: number;
  driftTotal: number;
  driftSwitched: number;
  depsAdded: number;
  depsRejected: number;
  depsUpgraded: number;
  depsRemoved: number;
  collisionsUnresolved: number;
  compatUnsupported: number;
  compatUnknown: number;
  skippedCount: number;
  explicitTotal: number;
  explicitFilled: number;
  explicitMissing: number;
  explicitFillable: number;
  hasAnyChange: boolean;
  canConfirm: boolean;
  blockingReasons: string[];
}

export interface ExecutionResultGroups {
  succeeded: MarketExecutionStepResult[];
  failed?: MarketExecutionStepResult;
  skipped: MarketExecutionStepResult[];
}

export function isProviderPresetType(type?: string | null): boolean {
  return type === "provider_preset";
}

export function isOnePageManagedType(type?: string | null): boolean {
  return type === "identity_template" || type === "group_template" || type === "secretary_template";
}

export function effectiveFieldChoice(
  field: MergeFieldItem,
  pkgChoices?: Readonly<Record<string, MergeChoice>>,
): MergeChoice | "" {
  const chosen = pkgChoices?.[field.id];
  if (chosen === "keep-local" || chosen === "use-upstream") return chosen;
  if (field.defaultChoice === "keep-local" || field.defaultChoice === "use-upstream") {
    return field.defaultChoice;
  }
  if (field.kind === "upstream") return "use-upstream";
  if (field.kind === "local" || field.kind === "historical-drift") return "keep-local";
  return "";
}

export function isSelfCreatedCollision(change: MarketChange): boolean {
  if (change.collision) return true;
  return change.action === "replace" && !change.confirmationId && Boolean(change.canKeepExisting || change.suggestedLocalId);
}

export function detectCollisionChanges(changes: readonly MarketChange[] | undefined): MarketChange[] {
  if (!changes?.length) return [];
  return changes.filter(isSelfCreatedCollision);
}

export function splitUpgradeItems(upgrades: readonly MarketUpgradeItem[] | undefined): {
  identities: MarketUpgradeItem[];
  others: MarketUpgradeItem[];
} {
  if (!upgrades?.length) return { identities: [], others: [] };
  const identities: MarketUpgradeItem[] = [];
  const others: MarketUpgradeItem[] = [];
  const seenIdentityKeys = new Set<string>();
  for (const item of upgrades) {
    if (isProviderPresetType(item.type)) continue;
    if (item.type === "identity_template") {
      const key = `${item.localId}::${item.packageId}`;
      if (seenIdentityKeys.has(key)) continue;
      seenIdentityKeys.add(key);
      identities.push(item);
    } else {
      others.push(item);
    }
  }
  return { identities, others };
}

export function supplyChoiceToKey(choice: MarketIdentitySupplyChoice | null | undefined): string {
  if (!choice) return "";
  if (choice.mode === "native") return "native";
  if (choice.mode === "gateway") return `gateway:${choice.gatewayId}`;
  return `account:${choice.accountId}`;
}

export function keyToSupplyChoice(key: string): MarketIdentitySupplyChoice | null {
  if (!key) return null;
  if (key === "native") return { mode: "native" };
  if (key.startsWith("gateway:")) {
    const gatewayId = key.slice("gateway:".length);
    return gatewayId ? { mode: "gateway", gatewayId } : null;
  }
  if (key.startsWith("account:")) {
    const accountId = key.slice("account:".length);
    return accountId ? { mode: "account", accountId } : null;
  }
  return null;
}

export function bindingChoiceToKey(choice: MarketTemplateIdentityBindingChoice | null | undefined): string {
  if (!choice) return "";
  if (choice.mode === "install-new") return "install-new";
  return `use-existing:${choice.localId}`;
}

export function keyToBindingChoice(key: string): MarketTemplateIdentityBindingChoice | null {
  if (!key) return null;
  if (key === "install-new") return { mode: "install-new" };
  if (key.startsWith("use-existing:")) {
    const localId = key.slice("use-existing:".length);
    return localId ? { mode: "use-existing", localId } : null;
  }
  return null;
}

export function countInitialSelectionSlots(
  initialSelections: MarketInitialSelections | undefined,
): InitialSelectionStats {
  if (!initialSelections) {
    return { total: 0, filled: 0, missing: 0, fillableByRecommendation: 0, unrecommendedMissing: 0 };
  }
  let total = 0;
  let filled = 0;
  let fillableByRecommendation = 0;
  let unrecommendedMissing = 0;

  const inspect = (selected: unknown, recommendedValue: unknown) => {
    total += 1;
    if (selected !== null && selected !== undefined) {
      filled += 1;
    } else if (recommendedValue !== null && recommendedValue !== undefined) {
      fillableByRecommendation += 1;
    } else {
      unrecommendedMissing += 1;
    }
  };

  for (const binding of initialSelections.identityBindings) {
    inspect(binding.slot.selected, binding.slot.recommended.value);
  }
  for (const ident of initialSelections.identities) {
    inspect(ident.harness.selected, ident.harness.recommended.value);
    inspect(ident.supply.selected, ident.supply.recommended.value);
    inspect(ident.model.selected, ident.model.recommended.value);
    if (ident.reasoningEffort) {
      inspect(ident.reasoningEffort.selected, ident.reasoningEffort.recommended.value);
    }
  }
  for (const seat of initialSelections.directSeats) {
    inspect(seat.slot.selected, seat.slot.recommended.value);
  }

  return {
    total,
    filled,
    missing: total - filled,
    fillableByRecommendation,
    unrecommendedMissing,
  };
}

export function applyRecommendedSelections(
  initialSelections: MarketInitialSelections | undefined,
  current: MarketInstallOptions,
  onlyEmpty = false,
): { next: MarketInstallOptions; filledCount: number; unrecommendedMissing: number } {
  if (!initialSelections) {
    return { next: current, filledCount: 0, unrecommendedMissing: 0 };
  }

  const nextIdentityBindings: Record<string, MarketTemplateIdentityBindingChoice | null> = {
    ...(current.identityBindings ?? {}),
  };
  const nextHarnesses: Record<string, string> = { ...(current.harnesses ?? {}) };
  const nextIdentities: Record<string, MarketIdentityOptions> = {};
  for (const [pkgId, opts] of Object.entries(current.identities ?? {})) {
    nextIdentities[pkgId] = { ...opts };
  }

  let filledCount = 0;
  let unrecommendedMissing = 0;
  const reusedIdentityDeps = new Set<string>();

  for (const binding of initialSelections.identityBindings) {
    const rec = binding.slot.recommended.value;
    const isEmpty = binding.slot.selected === null;
    if (rec !== null) {
      if (!onlyEmpty || isEmpty) {
        if (bindingChoiceToKey(nextIdentityBindings[binding.depMarketId]) !== bindingChoiceToKey(rec)) {
          filledCount += 1;
        }
        nextIdentityBindings[binding.depMarketId] = rec;
      }
    } else if (isEmpty) {
      unrecommendedMissing += 1;
    }
    const effectiveBinding = nextIdentityBindings[binding.depMarketId] ?? binding.slot.selected;
    if (effectiveBinding?.mode === "use-existing") {
      reusedIdentityDeps.add(binding.depMarketId);
    }
  }

  for (const ident of initialSelections.identities) {
    if (reusedIdentityDeps.has(ident.packageId)) continue;
    const entry: MarketIdentityOptions = { ...(nextIdentities[ident.packageId] ?? {}) };
    let touchedIdentity = false;

    const harnessRec = ident.harness.recommended.value;
    if (harnessRec !== null) {
      if (!onlyEmpty || ident.harness.selected === null) {
        if (nextHarnesses[ident.harnessKey] !== harnessRec) filledCount += 1;
        nextHarnesses[ident.harnessKey] = harnessRec;
      }
    } else if (ident.harness.selected === null) {
      unrecommendedMissing += 1;
    }

    const supplyRec = ident.supply.recommended.value;
    if (supplyRec !== null) {
      if (!onlyEmpty || ident.supply.selected === null) {
        if (supplyChoiceToKey(entry.supply) !== supplyChoiceToKey(supplyRec)) filledCount += 1;
        entry.supply = supplyRec;
        touchedIdentity = true;
      }
    } else if (ident.supply.selected === null) {
      unrecommendedMissing += 1;
    }

    const modelRec = ident.model.recommended.value;
    if (modelRec !== null) {
      if (!onlyEmpty || ident.model.selected === null) {
        const same =
          entry.modelChoice?.mode === modelRec.mode &&
          (modelRec.mode === "engine-default" ||
            (entry.modelChoice?.mode === "explicit" && entry.modelChoice.model === modelRec.model));
        if (!same) filledCount += 1;
        entry.modelChoice = modelRec;
        touchedIdentity = true;
      }
    } else if (ident.model.selected === null) {
      unrecommendedMissing += 1;
    }

    if (ident.reasoningEffort) {
      const effortRec = ident.reasoningEffort.recommended.value;
      if (effortRec !== null) {
        if (!onlyEmpty || ident.reasoningEffort.selected === null) {
          if (entry.reasoningEffortChoice !== effortRec) filledCount += 1;
          entry.reasoningEffortChoice = effortRec;
          touchedIdentity = true;
        }
      } else if (ident.reasoningEffort.selected === null) {
        unrecommendedMissing += 1;
      }
    }

    if (touchedIdentity) {
      nextIdentities[ident.packageId] = entry;
    }
  }

  for (const seat of initialSelections.directSeats) {
    const rec = seat.slot.recommended.value;
    if (rec !== null) {
      if (!onlyEmpty || seat.slot.selected === null) {
        if (nextHarnesses[seat.key] !== rec) filledCount += 1;
        nextHarnesses[seat.key] = rec;
      }
    } else if (seat.slot.selected === null) {
      unrecommendedMissing += 1;
    }
  }

  return {
    next: {
      ...current,
      ...(Object.keys(nextIdentityBindings).length > 0 ? { identityBindings: nextIdentityBindings } : {}),
      ...(Object.keys(nextHarnesses).length > 0 ? { harnesses: nextHarnesses } : {}),
      ...(Object.keys(nextIdentities).length > 0 ? { identities: nextIdentities } : {}),
      confirmations: [],
    },
    filledCount,
    unrecommendedMissing,
  };
}

export function collectUpgradeSummary(
  preview: MarketPreview | undefined,
  options: MarketInstallOptions,
  en: boolean,
): UpgradeSummary {
  if (!preview) {
    return {
      identityCount: 0,
      otherCount: 0,
      conflictsTotal: 0,
      conflictsUnresolved: 0,
      driftTotal: 0,
      driftSwitched: 0,
      depsAdded: 0,
      depsRejected: 0,
      depsUpgraded: 0,
      depsRemoved: 0,
      collisionsUnresolved: 0,
      compatUnsupported: 0,
      compatUnknown: 0,
      skippedCount: 0,
      explicitTotal: 0,
      explicitFilled: 0,
      explicitMissing: 0,
      explicitFillable: 0,
      hasAnyChange: false,
      canConfirm: false,
      blockingReasons: [],
    };
  }

  const { identities, others } = splitUpgradeItems(preview.upgrades);
  const allUpgrades = [...identities, ...others];
  let conflictsTotal = 0;
  let conflictsUnresolved = 0;
  let driftTotal = 0;
  let driftSwitched = 0;
  let compatUnsupported = 0;
  let compatUnknown = 0;
  let skippedCount = 0;

  for (const item of allUpgrades) {
    if (item.status === "skipped") {
      skippedCount += 1;
      continue;
    }
    const pkgChoices = options.choices?.[item.packageId];
    for (const field of item.fields) {
      if (field.kind === "conflict") {
        conflictsTotal += 1;
        if (!effectiveFieldChoice(field, pkgChoices)) {
          conflictsUnresolved += 1;
        }
      } else if (field.kind === "historical-drift") {
        driftTotal += 1;
        if (effectiveFieldChoice(field, pkgChoices) === "use-upstream") {
          driftSwitched += 1;
        }
      }
    }
    const modelCheck = item.compatibility?.model;
    if (modelCheck?.status === "unsupported") compatUnsupported += 1;
    else if (modelCheck?.status === "unknown") compatUnknown += 1;
    const effortCheck = item.compatibility?.reasoningEffort;
    if (effortCheck?.status === "unsupported") compatUnsupported += 1;
    else if (effortCheck?.status === "unknown") compatUnknown += 1;
  }

  const deps = preview.dependencies ?? [];
  const rejectedSet = new Set(options.rejectDependencies ?? []);
  let depsAdded = 0;
  let depsRejected = 0;
  let depsUpgraded = 0;
  let depsRemoved = 0;
  for (const dep of deps) {
    if (dep.kind === "added") {
      depsAdded += 1;
      if (dep.rejected || rejectedSet.has(dep.packageId)) depsRejected += 1;
    } else if (dep.kind === "upgraded") {
      depsUpgraded += 1;
    } else if (dep.kind === "removed-reference") {
      depsRemoved += 1;
    }
  }

  const explicitStats = countInitialSelectionSlots(preview.initialSelections);
  const collisions = detectCollisionChanges(preview.changes);
  const collisionsUnresolved = collisions.length;
  const unconfirmedReviews = preview.reviews.filter((r) => !r.confirmed).length;

  const hasAnyChange =
    explicitStats.total > 0 ||
    allUpgrades.some((item) => item.status !== "up-to-date" && item.status !== "skipped") ||
    preview.changes.some((change) => change.action !== "reuse") ||
    depsAdded > depsRejected ||
    depsUpgraded > 0 ||
    depsRemoved > 0;

  const blockingReasons: string[] = [];
  if (explicitStats.missing > 0) {
    blockingReasons.push(
      en
        ? `${explicitStats.missing} required selection(s) pending (choose manually or click “Fill with template recommendations”)`
        : `还有 ${explicitStats.missing} 项必填配置待选择（可逐项选择，或点顶部「按模板推荐填入」）`,
    );
  }
  if (collisionsUnresolved > 0) {
    blockingReasons.push(
      en
        ? `${collisionsUnresolved} name collision(s) require choosing reuse or separate copy`
        : `${collisionsUnresolved} 项撞名资源待选择「用本机已有」或「另装一份」`,
    );
  }
  if (conflictsUnresolved > 0) {
    blockingReasons.push(
      en
        ? `${conflictsUnresolved} field conflict(s) require a choice`
        : `${conflictsUnresolved} 项字段冲突待选择保留本机或采纳远端`,
    );
  }
  if (unconfirmedReviews > 0) {
    blockingReasons.push(
      en
        ? `${unconfirmedReviews} confirmation item(s) pending`
        : `${unconfirmedReviews} 项安装复核待勾选`,
    );
  }
  if (preview.issues.length > 0 && blockingReasons.length === 0) {
    blockingReasons.push(
      en
        ? `${preview.issues.length} prerequisite issue(s) need attention`
        : `${preview.issues.length} 项前置问题待处理`,
    );
  }

  const canConfirm =
    Boolean(preview.ready) &&
    explicitStats.missing === 0 &&
    collisionsUnresolved === 0 &&
    conflictsUnresolved === 0 &&
    unconfirmedReviews === 0 &&
    preview.issues.length === 0 &&
    hasAnyChange;

  return {
    identityCount: identities.length,
    otherCount: others.length,
    conflictsTotal,
    conflictsUnresolved,
    driftTotal,
    driftSwitched,
    depsAdded,
    depsRejected,
    depsUpgraded,
    depsRemoved,
    collisionsUnresolved,
    compatUnsupported,
    compatUnknown,
    skippedCount,
    explicitTotal: explicitStats.total,
    explicitFilled: explicitStats.filled,
    explicitMissing: explicitStats.missing,
    explicitFillable: explicitStats.fillableByRecommendation,
    hasAnyChange,
    canConfirm,
    blockingReasons,
  };
}

export function previewNeedsOnePageUpgrade(preview: MarketPreview | undefined): boolean {
  if (!preview || isProviderPresetType(preview.target.type)) return false;
  if (countInitialSelectionSlots(preview.initialSelections).total > 0) return true;
  if (preview.dependencies && preview.dependencies.length > 0) return true;
  if (detectCollisionChanges(preview.changes).length > 0) return true;
  if (!preview.upgrades?.length) return false;
  return preview.upgrades.some(
    (item) =>
      !isProviderPresetType(item.type) &&
      (item.status === "fast-forward" ||
        item.status === "three-way" ||
        item.status === "conflicts" ||
        item.status === "skipped" ||
        item.fields.some((f) => f.kind === "conflict" || f.kind === "historical-drift") ||
        Boolean(item.compatibility?.model || item.compatibility?.reasoningEffort)),
  );
}

const REC_SENTINELS_EN: Record<string, string> = {
  原生登录: "Native login",
  由引擎决定: "Engine default",
  安装新身份: "Install new identity",
  新建副本: "Install new copy",
  无: "None",
  native: "Native login",
  "engine-default": "Engine default",
  "install-new": "Install new identity",
  none: "None",
};

const REC_SENTINELS_ZH: Record<string, string> = {
  native: "原生登录",
  "engine-default": "由引擎决定",
  "install-new": "安装新身份",
  none: "无",
};

export function formatRecommendationTag(label: string, en: boolean): string {
  const stripped = label.trim().replace(/^(?:模板推荐|推荐|Recommended)\s*[：:]\s*/i, "").trim();
  if (!stripped) return en ? "Recommended: None" : "模板推荐：无";
  const mapped = en
    ? (REC_SENTINELS_EN[stripped] ?? stripped)
    : (REC_SENTINELS_ZH[stripped] ?? stripped);
  return en ? `Recommended: ${mapped}` : `模板推荐：${mapped}`;
}

const FIELD_LABELS_ZH: Record<string, string> = {
  name: "显示名称",
  description: "简介说明",
  avatar: "头像",
  model: "模型",
  reasoningEffort: "推理强度",
  systemPrompt: "系统提示词",
  tools: "挂载工具",
  sharedTools: "全组共享工具",
  categories: "市场分类",
  tags: "公开关键词",
  leadMemberId: "默认负责人",
  rules: "默认组规矩",
  members: "成员岗位",
  role: "岗位职责",
  instructions: "岗位指令",
  identity: "绑定身份",
  overrideName: "自定义昵称",
  overrideAvatar: "自定义头像",
  fallbackIdentities: "备选身份链",
  fallbackIdentityHints: "备选身份提示",
  fallback: "兜底策略",
  leadDispatchOnly: "仅负责人派单",
  allowNonLeadSecretaryContact: "允许非负责人联系秘书",
  patrol: "定时巡检",
  idleWatch: "空闲巡检",
  orgChart: "组织架构图",
  bio: "一句话简介",
  soul: "风格与边界",
  dispatchOnly: "仅派单模式",
  patrolIntervalMinutes: "巡检间隔（分钟）",
  recommendedGovernance: "建议治理配置",
  transport: "传输方式",
  command: "启动命令",
  args: "启动参数",
  url: "服务地址",
  env: "环境变量",
  headers: "请求头",
  files: "技能文件",
};

const FIELD_LABELS_EN: Record<string, string> = {
  name: "Display name",
  description: "Description",
  avatar: "Avatar",
  model: "Model",
  reasoningEffort: "Reasoning effort",
  systemPrompt: "System prompt",
  tools: "Mounted tools",
  sharedTools: "Shared tools",
  categories: "Categories",
  tags: "Tags",
  leadMemberId: "Default lead",
  rules: "Group rules",
  members: "Members",
  role: "Role",
  instructions: "Instructions",
  identity: "Bound identity",
  overrideName: "Override name",
  overrideAvatar: "Override avatar",
  fallbackIdentities: "Fallback identities",
  fallbackIdentityHints: "Fallback hints",
  fallback: "Fallback",
  leadDispatchOnly: "Lead dispatch only",
  allowNonLeadSecretaryContact: "Non-lead secretary contact",
  patrol: "Patrol",
  idleWatch: "Idle watch",
  orgChart: "Org chart",
  bio: "Bio",
  soul: "Style & boundaries",
  dispatchOnly: "Dispatch only",
  patrolIntervalMinutes: "Patrol interval (min)",
  recommendedGovernance: "Recommended governance",
  transport: "Transport",
  command: "Command",
  args: "Arguments",
  url: "Endpoint URL",
  env: "Environment",
  headers: "Headers",
  files: "Skill files",
};

export function formatFieldPath(path: string, en: boolean): string {
  const dict = en ? FIELD_LABELS_EN : FIELD_LABELS_ZH;
  const clean = path.replace(/^\//, "");
  if (dict[clean]) return dict[clean];

  const memberMatch = /^members\[([^\]]+)\](?:\.(.+))?$/.exec(clean);
  if (memberMatch) {
    const [, memberId, sub] = memberMatch;
    if (!sub) return en ? `Member “${memberId}”` : `成员「${memberId}」`;
    const subLabel = formatFieldPath(sub, en);
    return en ? `Member “${memberId}” · ${subLabel}` : `成员「${memberId}」· ${subLabel}`;
  }

  const toolMatch = /^(tools|sharedTools)\[([^\]]+)\](?:\.(.+))?$/.exec(clean);
  if (toolMatch) {
    const [, listKey, toolKey, sub] = toolMatch;
    const prefix = dict[listKey] ?? listKey;
    if (!sub) return `${prefix} · ${toolKey}`;
    return `${prefix} · ${toolKey} · ${formatFieldPath(sub, en)}`;
  }

  const fileMatch = /^files\[([^\]]+)\]$/.exec(clean) ?? /^files\.(.+)$/.exec(clean);
  if (fileMatch) {
    return en ? `File ${fileMatch[1]}` : `文件 ${fileMatch[1]}`;
  }

  const parts = clean.split(".");
  if (parts.length > 1) {
    return parts.map((segment) => dict[segment] ?? segment).join(" · ");
  }
  return clean;
}

function decodeBase64FilePreview(base64: string, en: boolean): string {
  try {
    const raw =
      typeof atob === "function"
        ? Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0))
        : typeof Buffer !== "undefined"
          ? Uint8Array.from(Buffer.from(base64, "base64"))
          : null;
    if (!raw) return en ? "(encoded file)" : "（已编码文件）";
    if (raw.length === 0) return en ? "(empty file)" : "（空文件）";
    const sampleLen = Math.min(raw.length, 512);
    for (let i = 0; i < sampleLen; i += 1) {
      if (raw[i] === 0) {
        return en ? `Binary file (${raw.length} B)` : `二进制文件（${raw.length} B）`;
      }
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(raw);
    return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
  } catch {
    return en ? "(file content)" : "（文件内容）";
  }
}

export function formatFieldValue(value: unknown, en: boolean): string {
  if (value === undefined || value === null) return en ? "Unset" : "未设置";
  if (typeof value === "string") return value === "" ? (en ? "(empty)" : "（空）") : value;
  if (typeof value === "boolean") return value ? (en ? "Enabled" : "开启") : (en ? "Disabled" : "关闭");
  if (typeof value === "number") return String(value);
  if (typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.contentBase64 === "string") {
      const modeSuffix = typeof record.mode === "string" && record.mode === "100755" ? " [executable]" : "";
      return decodeBase64FilePreview(record.contentBase64, en) + modeSuffix;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function upgradeStatusBadge(
  status: MarketUpgradeItem["status"],
  en: boolean,
): { label: string; tone: BadgeTone } {
  switch (status) {
    case "install":
      return { label: en ? "New" : "新增", tone: "info" };
    case "up-to-date":
      return { label: en ? "Up to date" : "已是最新", tone: "ok" };
    case "fast-forward":
      return { label: en ? "Fast-forward" : "平滑升级", tone: "ok" };
    case "three-way":
      return { label: en ? "3-way merge" : "三方合并", tone: "working" };
    case "conflicts":
      return { label: en ? "Conflicts" : "含冲突", tone: "waiting" };
    case "skipped":
      return { label: en ? "Skipped" : "已跳过", tone: "idle" };
  }
}

export function compatStatusBadge(
  status: MarketCompatFieldCheck["status"],
  en: boolean,
  isInstall = false,
): { label: string; tone: BadgeTone } {
  switch (status) {
    case "supported":
      return { label: en ? "Supported" : "可用", tone: "ok" };
    case "unsupported":
      return {
        label: isInstall
          ? en ? "Unsupported" : "不兼容"
          : en ? "Unsupported · Kept current" : "不兼容 · 保留旧值",
        tone: "error",
      };
    case "unknown":
      return { label: en ? "Unverified · Runtime caution" : "无法确认 · 运行时风险", tone: "waiting" };
  }
}

export function compatReasonLabel(
  check: MarketCompatFieldCheck & { gatewayName?: string; supportedValues?: string[] },
  field: "model" | "reasoningEffort",
  en: boolean,
  isInstall = false,
): string {
  const target = check.targetValue ?? "";
  const gw = check.gatewayName ?? (en ? "the bound gateway" : "当前绑定网关");
  const supportedSuffix = check.supportedValues?.length
    ? en
      ? ` Supported: ${check.supportedValues.join(", ")}.`
      : ` 可选值：${check.supportedValues.join(" / ")}。`
    : "";

  switch (check.reasonCode) {
    case "MODEL_CLEARED":
      return en
        ? "Uses the engine default model."
        : "跟随当前引擎默认模型，无固定模型覆盖。";
    case "REASONING_EFFORT_CLEARED":
      return en
        ? "Uses the engine default reasoning effort."
        : "跟随当前引擎默认推理强度。";
    case "PROVIDER_DECLARED_MATCH":
      return isInstall
        ? en
          ? `${gw} declares support for ${target}; ready to install.`
          : `网关「${gw}」声明的模型列表包含 ${target}，可直接安装使用。`
        : en
          ? `${gw} declares support for ${target}.`
          : `网关「${gw}」声明的模型列表包含 ${target}，可直接升级。`;
    case "PROVIDER_DECLARED_MISS":
      return isInstall
        ? en
          ? `${gw} does not include ${target} in its declared model list. Pick another model above or add ${target} in Gate of AI.`
          : `网关「${gw}」已声明的模型列表中不含 ${target}，请更换上方模型或前往万径通AI补充该模型。`
        : en
          ? `${gw} does not include ${target} in its declared model list. Kept your current model; update the gateway in Gate of AI first if you want ${target}.`
          : `网关「${gw}」已声明的模型列表中不含 ${target}。已保留本机旧模型，如需使用请先前往万径通AI补充该模型。`;
    case "PROVIDER_PASSTHROUGH_UNDECLARED":
      return isInstall
        ? en
          ? `${gw} is a passthrough provider without a declared model list. Install is allowed; if runtime rejects ${target}, adjust it in Path of AI.`
          : `网关「${gw}」为未声明模型列表的透传供应商，无法在本地确认是否支持 ${target}。允许安装，运行时若报不支持可回 AI的命路 身份页调整。`
        : en
          ? `${gw} is a passthrough provider without a declared model list. Upgrade is allowed; if runtime rejects ${target}, switch back in Path of AI.`
          : `网关「${gw}」为未声明模型列表的透传供应商，无法在本地确认是否支持 ${target}。允许升级，运行时若报不支持可回 AI的命路 身份页改回。`;
    case "PROVIDER_SUBSCRIPTION":
      return isInstall
        ? en
          ? `${gw} uses subscription auth (no static model catalog). Install is allowed; if runtime rejects ${target}, adjust it in Path of AI.`
          : `网关「${gw}」为订阅模式，无法在本地校验是否支持 ${target}。允许安装，运行时若报不支持可回 AI的命路 身份页调整。`
        : en
          ? `${gw} uses subscription auth (no static model catalog). Upgrade is allowed; if runtime rejects ${target}, switch back in Path of AI.`
          : `网关「${gw}」为订阅模式，无法在本地校验是否支持 ${target}。允许升级，运行时若报不支持可回 AI的命路 身份页改回。`;
    case "GROUP_VIRTUAL_MATCH":
      return isInstall
        ? en
          ? `Model group “${gw}” exposes ${target}; ready to install.`
          : `模型组「${gw}」的虚拟模型目录包含 ${target}，可直接安装使用。`
        : en
          ? `Model group “${gw}” exposes ${target}.`
          : `模型组「${gw}」的虚拟模型目录包含 ${target}，可直接升级。`;
    case "GROUP_VIRTUAL_MISS":
      return isInstall
        ? en
          ? `Model group “${gw}” does not expose ${target}. Choose another model above or add ${target} in Gate of AI.`
          : `模型组「${gw}」里没有 ${target}，请更换上方模型或前往万径通AI添加。`
        : en
          ? `Model group “${gw}” does not expose ${target}. Kept your current model; add ${target} in Gate of AI first.`
          : `模型组「${gw}」里没有 ${target}，已保留本机旧模型；要用的话请先前往万径通AI添加。`;
    case "GROUP_FLAT_ROUTE_MATCH":
      return isInstall
        ? en
          ? `Model group “${gw}” has an enabled route matching ${target}; ready to install.`
          : `模型组「${gw}」已有启用路线支持 ${target}，可直接安装使用。`
        : en
          ? `Model group “${gw}” has an enabled route matching ${target}.`
          : `模型组「${gw}」已有启用路线支持 ${target}，可直接升级。`;
    case "GROUP_FLAT_PASSTHROUGH_UNKNOWN":
      return isInstall
        ? en
          ? `Model group “${gw}” routes through an undeclared passthrough/subscription provider. Install is allowed; if runtime fails, adjust in Path of AI.`
          : `模型组「${gw}」包含未声明列表的透传/订阅路线，无法在本地确认是否支持 ${target}。允许安装，运行时若报不支持可回 AI的命路 身份页调整。`
        : en
          ? `Model group “${gw}” routes through an undeclared passthrough/subscription provider. Upgrade is allowed; if runtime fails, switch back in Path of AI.`
          : `模型组「${gw}」包含未声明列表的透传/订阅路线，无法在本地确认是否支持 ${target}。允许升级，运行时若报不支持可回 AI的命路 身份页改回。`;
    case "GROUP_FLAT_NO_MATCHING_ROUTE":
      return isInstall
        ? en
          ? `No enabled route in model group “${gw}” accepts ${target}. Choose another model or adjust routes in Gate of AI.`
          : `模型组「${gw}」中没有启用路线可承接 ${target}，请更换模型或前往万径通AI调整路线。`
        : en
          ? `No enabled route in model group “${gw}” accepts ${target}. Kept your current model; adjust routes in Gate of AI first.`
          : `模型组「${gw}」中没有启用路线可承接 ${target}（路线可能已写死其他模型或不含该模型）。已保留本机旧模型，请先前往万径通AI调整路线。`;
    case "GROUP_NO_ENABLED_ROUTES":
      return isInstall
        ? en
          ? `Model group “${gw}” has no enabled routes. Enable a route in Gate of AI or select another supply.`
          : `模型组「${gw}」当前没有启用的路线，请前往万径通AI启用路线或更换供给。`
        : en
          ? `Model group “${gw}” has no enabled routes. Kept your current model; enable a route in Gate of AI.`
          : `模型组「${gw}」当前没有启用的路线，已保留本机旧模型；请先前往万径通AI启用路线。`;
    case "GATEWAY_PENDING_INSTALL":
      return en
        ? `Model ${target} will be checked after gateway “${gw}” is created.`
        : `网关「${gw}」创建后将自动检查模型 ${target}。`;
    case "GATEWAY_PROTOCOL_MISMATCH":
      return isInstall
        ? en
          ? `Gateway “${gw}” shares no compatible model protocol with the selected engine. Choose another supply or adjust protocols in Gate of AI.`
          : `网关「${gw}」与所选引擎没有兼容的模型协议交集，请更换供给或前往万径通AI调整协议配置。`
        : en
          ? `Gateway “${gw}” shares no compatible model protocol with the bound engine. Kept your current model; inspect protocols in Gate of AI.`
          : `网关「${gw}」与当前绑定引擎没有兼容的模型协议交集，已保留本机旧模型；请前往万径通AI检查协议配置。`;
    case "GATEWAY_NOT_FOUND":
      return isInstall
        ? en
          ? `The selected gateway was not found locally. Choose another supply or inspect Gate of AI.`
          : `本机未找到所选模型网关，请重新选择供给或前往万径通AI检查。`
        : en
          ? `The bound gateway was not found locally. Kept your current model; inspect bindings in Gate of AI.`
          : `本机未找到该身份绑定的模型网关，已保留本机旧模型；请前往万径通AI检查网关配置。`;
    case "GATEWAY_CHECK_UNAVAILABLE":
      return isInstall
        ? en
          ? `Could not query Gate of AI locally to verify ${target}. Install is allowed with runtime caution.`
          : `本地模型网关校验服务暂不可用，无法确认是否支持 ${target}；允许安装，运行时若报不支持可回 AI的命路 身份页调整。`
        : en
          ? `Could not query Gate of AI locally to verify ${target}. Upgrade is allowed with runtime caution.`
          : `本地模型网关校验服务暂不可用，无法确认是否支持 ${target}；允许升级，运行时若报不支持可回 AI的命路 身份页改回。`;
    case "HARNESS_MODEL_OVERRIDE_UNSUPPORTED":
      return isInstall
        ? en
          ? `The selected Harness does not allow overriding the model. Choose “Follow engine default” above.`
          : `所选本机引擎不支持覆盖模型，请在上方选择「跟随引擎默认模型」。`
        : en
          ? `The bound Harness does not allow overriding the model. Kept your current setting.`
          : `当前绑定的本机引擎不支持覆盖模型，已保留旧值。`;
    case "HARNESS_MODEL_MATCH":
      return isInstall
        ? en
          ? `The selected Harness declares support for ${target}; ready to install.`
          : `所选引擎声明支持模型 ${target}，可直接安装使用。`
        : en
          ? `The bound Harness declares support for ${target}.`
          : `当前引擎声明支持模型 ${target}，可直接升级。`;
    case "HARNESS_MODEL_MISS":
      return isInstall
        ? en
          ? `The selected Harness does not support model ${target}. Choose another model above.`
          : `所选引擎不支持模型 ${target}，请在上方更换模型。`
        : en
          ? `The bound Harness does not support model ${target}. Kept your current model.`
          : `当前引擎不支持模型 ${target}，已保留本机旧模型。`;
    case "HARNESS_MODELS_UNDECLARED":
      return isInstall
        ? en
          ? `Bound directly to Harness login without a local model list. Install is allowed; if runtime rejects ${target}, adjust it in Path of AI.`
          : `当前直连引擎原生登录且未声明静态模型清单，无法在本地确认是否支持 ${target}。允许安装，运行时若报不支持可回 AI的命路 身份页调整。`
        : en
          ? `Bound directly to Harness login without a local model list. Upgrade is allowed; if runtime rejects ${target}, adjust it in Path of AI.`
          : `当前直连引擎原生登录且未声明静态模型清单，无法在本地确认是否支持 ${target}。允许升级，运行时若报不支持可回 AI的命路 身份页改回。`;
    case "HARNESS_REASONING_EFFORT_MATCH":
      return isInstall
        ? en
          ? `The selected Harness supports reasoning effort “${target}”; ready to install.`
          : `所选引擎支持推理强度「${target}」，可直接安装使用。`
        : en
          ? `The bound Harness supports reasoning effort “${target}”.`
          : `当前引擎支持推理强度「${target}」，可直接升级。`;
    case "HARNESS_REASONING_EFFORT_MISS":
      return isInstall
        ? en
          ? `The selected Harness does not support reasoning effort “${target}”.${supportedSuffix}`
          : `所选引擎不支持推理强度「${target}」。${supportedSuffix}`
        : en
          ? `The bound Harness does not support reasoning effort “${target}”. Kept current value.${supportedSuffix}`
          : `当前引擎不支持推理强度「${target}」，已保留本机旧值。${supportedSuffix}`;
    case "HARNESS_REASONING_EFFORTS_UNDECLARED":
      return isInstall
        ? en
          ? `The selected Harness does not declare supported reasoning effort values. Install is allowed with runtime caution.`
          : `所选引擎未声明推理强度可选值，无法在本地确认；允许安装，运行时若异常可回 AI的命路 身份页调整。`
        : en
          ? `The bound Harness does not declare supported reasoning effort values. Upgrade is allowed with runtime caution.`
          : `当前引擎未声明推理强度可选值，无法在本地确认；允许升级，运行时若异常可回 AI的命路 身份页调整。`;
    default:
      if (check.status === "supported") {
        return field === "model"
          ? isInstall
            ? en ? `Selected binding supports ${target}; ready to install.` : `所选绑定支持模型 ${target}，可直接安装使用。`
            : en ? `Current binding supports ${target}.` : `当前绑定支持模型 ${target}。`
          : isInstall
            ? en ? `Selected engine supports ${target}; ready to install.` : `所选引擎支持推理强度 ${target}，可直接安装使用。`
            : en ? `Current engine supports ${target}.` : `当前引擎支持推理强度 ${target}。`;
      }
      if (check.status === "unsupported") {
        return field === "model"
          ? isInstall
            ? en ? `Selected binding cannot run model ${target}.` : `所选绑定无法运行模型 ${target}。`
            : en ? `Current binding cannot run ${target}; kept current value.` : `当前绑定无法运行模型 ${target}，已保留本机旧值。`
          : isInstall
            ? en ? `Selected engine does not support reasoning effort ${target}.${supportedSuffix}` : `所选引擎不支持推理强度 ${target}。${supportedSuffix}`
            : en ? `Current engine does not support ${target}; kept current value.${supportedSuffix}` : `当前引擎不支持推理强度 ${target}，已保留本机旧值。${supportedSuffix}`;
      }
      return field === "model"
        ? isInstall
          ? en ? `Cannot confirm locally whether ${target} is supported; install is allowed with runtime caution.` : `无法在本地确认是否支持 ${target}；允许安装，运行时若报不支持可回 AI的命路 调整。`
          : en ? `Cannot confirm locally whether ${target} is supported; runtime fallback available in Path of AI.` : `无法在本地确认是否支持 ${target}；允许升级，运行时若报不支持可回 AI的命路 改回。`
        : isInstall
          ? en ? `Cannot confirm locally whether reasoning effort ${target} is supported; install is allowed.` : `无法在本地确认是否支持推理强度 ${target}，允许安装。`
          : en ? `Cannot confirm locally whether reasoning effort ${target} is supported.` : `无法在本地确认是否支持推理强度 ${target}，允许升级。`;
  }
}

export function referenceKindLabel(
  kind: IdentityReferencesView["items"][number]["kind"],
  en: boolean,
): string {
  switch (kind) {
    case "group-member":
      return en ? "Group member" : "项目组成员";
    case "group-fallback":
      return en ? "Group fallback" : "项目组备选链";
    case "secretary":
      return en ? "Secretary" : "秘书";
    case "secretary-fallback":
      return en ? "Secretary fallback" : "秘书备选链";
    default:
      return en ? "Reference" : "其他引用";
  }
}

export function dependencyKindBadge(
  dep: MarketDependencyChange,
  rejected: boolean,
  en: boolean,
): { label: string; tone: BadgeTone } {
  if (dep.kind === "added") {
    return rejected
      ? { label: en ? "Rejected" : "已拒绝新增", tone: "waiting" }
      : { label: en ? "Added" : "新增依赖", tone: "info" };
  }
  if (dep.kind === "upgraded") {
    return { label: en ? "Upgraded" : "依赖升版", tone: "working" };
  }
  return { label: en ? "Unlinked" : "移除引用", tone: "idle" };
}

export function executionResultGroups(result: MarketInstallResult | undefined): ExecutionResultGroups {
  if (!result) return { succeeded: [], skipped: [] };
  const succeeded = result.succeeded ?? [];
  const skipped = result.skipped ?? [];
  const failed = !result.ok ? result.failed : undefined;
  return { succeeded, failed, skipped };
}

export function resourceTypeShortLabel(type: MarketPackageType, en: boolean): string {
  switch (type) {
    case "identity_template":
      return en ? "Identity" : "身份";
    case "group_template":
      return en ? "Group template" : "项目组模板";
    case "secretary_template":
      return en ? "Secretary template" : "秘书模板";
    case "skill":
      return "Skill";
    case "mcp":
      return "MCP";
    case "provider_preset":
      return en ? "Provider preset" : "供应商预设";
    case "harness_adapter":
      return en ? "Harness adapter" : "引擎适配器";
    case "channel":
      return en ? "Channel" : "外部渠道";
  }
}
