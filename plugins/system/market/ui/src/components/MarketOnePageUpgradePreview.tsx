import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  DirectoryPickerField,
  PaperSelect,
  Select,
  StatusBadge,
  marketPin,
  useUiBridge,
  useUiLocale,
} from "@vortex-of-ai/ai-weaver-ui/react";
import {
  assessmentSubjectType,
  PURPOSE_LABEL,
  type MarketCompatFieldCheck,
  type MarketDependencyChange,
  type MarketExecutionStepResult,
  type MarketIdentityModelChoice,
  type MarketIdentityOptions,
  type MarketIdentitySupplyChoice,
  type MarketInitialSelections,
  type MarketInstallOptions,
  type MarketInstallResult,
  type MarketPackageType,
  type MarketPin,
  type MarketPreview,
  type MarketPreviewRequest,
  type MarketRelease,
  type MarketResourceRef,
  type MarketTemplateIdentityBindingChoice,
  type MarketUpgradeItem,
  type MergeChoice,
  type MergeFieldItem,
} from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import type { MarketPublicationMode } from "./MarketPublicationPanel.js";
import {
  applyRecommendedSelections,
  bindingChoiceToKey,
  collectUpgradeSummary,
  compatReasonLabel,
  compatStatusBadge,
  countInitialSelectionSlots,
  dependencyKindBadge,
  detectCollisionChanges,
  effectiveFieldChoice,
  executionResultGroups,
  formatFieldPath,
  formatFieldValue,
  formatRecommendationTag,
  isProviderPresetType,
  keyToBindingChoice,
  keyToSupplyChoice,
  referenceKindLabel,
  resourceTypeShortLabel,
  splitUpgradeItems,
  supplyChoiceToKey,
  upgradeStatusBadge,
} from "./market-upgrade-model.js";

export interface MarketOnePageUpgradePreviewProps {
  pin: MarketPin;
  localId?: string;
  resourceType?: MarketPackageType;
  expectedBase?: MarketPin;
  initialWorkspace?: string;
  versions?: readonly MarketRelease[];
  subjectName?: string;
  onSelectVersion?: (pin: MarketPin) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenPublishForCopy?: (mode: MarketPublicationMode, localId: string) => void;
  closeLabel?: string;
  onClose?: () => void;
  onApplied?: () => void;
  onBusy: (busy: boolean) => void;
  onViewLocalIdentity?: (localId: string) => void;
}

interface RememberedCollision {
  packageId: string;
  target: MarketResourceRef;
  name: string;
  originalLocalId: string;
  suggestedLocalId?: string;
  canKeepExisting: boolean;
}

type ExecutionPhase = "preview" | "applying" | "succeeded" | "failed";

function cleanInstallOptions(next: MarketInstallOptions): MarketInstallOptions {
  const out: MarketInstallOptions = {};
  if (next.workspace) out.workspace = next.workspace;
  if (next.harnesses && Object.keys(next.harnesses).length > 0) out.harnesses = next.harnesses;
  if (next.localIds && Object.keys(next.localIds).length > 0) out.localIds = next.localIds;
  if (next.identities) {
    const cleanedIdentities: Record<string, MarketIdentityOptions> = {};
    for (const [pkgId, entry] of Object.entries(next.identities)) {
      if (!entry) continue;
      const copy: MarketIdentityOptions = {};
      if (entry.model !== undefined) copy.model = entry.model;
      if (entry.reasoningEffort !== undefined) copy.reasoningEffort = entry.reasoningEffort;
      if (entry.login !== undefined) copy.login = entry.login;
      if (entry.gatewayId !== undefined) copy.gatewayId = entry.gatewayId;
      if (entry.applyRecommendedPermission !== undefined) copy.applyRecommendedPermission = entry.applyRecommendedPermission;
      if (entry.supply !== undefined && entry.supply !== null) copy.supply = entry.supply;
      if (entry.modelChoice !== undefined && entry.modelChoice !== null) copy.modelChoice = entry.modelChoice;
      if (entry.reasoningEffortChoice !== undefined && entry.reasoningEffortChoice !== null && entry.reasoningEffortChoice !== "") {
        copy.reasoningEffortChoice = entry.reasoningEffortChoice;
      }
      if (Object.keys(copy).length > 0) cleanedIdentities[pkgId] = copy;
    }
    if (Object.keys(cleanedIdentities).length > 0) out.identities = cleanedIdentities;
  }
  if (next.secretaries && Object.keys(next.secretaries).length > 0) out.secretaries = next.secretaries;
  if (next.providers && Object.keys(next.providers).length > 0) out.providers = next.providers;
  if (next.routes && Object.keys(next.routes).length > 0) out.routes = next.routes;
  if (next.confirmations && next.confirmations.length > 0) out.confirmations = next.confirmations;
  if (next.keepExisting && next.keepExisting.length > 0) out.keepExisting = next.keepExisting;
  if (next.rejectDependencies && next.rejectDependencies.length > 0) out.rejectDependencies = next.rejectDependencies;
  if (next.identityBindings) {
    const cleanedBindings: Record<string, MarketTemplateIdentityBindingChoice> = {};
    for (const [depId, val] of Object.entries(next.identityBindings)) {
      if (val) cleanedBindings[depId] = val;
    }
    if (Object.keys(cleanedBindings).length > 0) out.identityBindings = cleanedBindings;
  }
  if (next.choices) {
    const cleanedChoices: Record<string, Record<string, MergeChoice>> = {};
    for (const [pkgId, pkgChoices] of Object.entries(next.choices)) {
      if (pkgChoices && Object.keys(pkgChoices).length > 0) {
        cleanedChoices[pkgId] = pkgChoices;
      }
    }
    if (Object.keys(cleanedChoices).length > 0) out.choices = cleanedChoices;
  }
  return out;
}

function buildPreviewRequest(pin: MarketPin, options: MarketInstallOptions): MarketPreviewRequest {
  const cleaned = cleanInstallOptions(options);
  return Object.keys(cleaned).length > 0 ? { ...pin, options: cleaned } : { ...pin };
}

function nextSeparateLocalId(existingIds: readonly string[], fallbackBase: string): string {
  const taken = new Set(existingIds);
  const base = existingIds[0] ?? fallbackBase;
  for (let n = 2; n <= 99; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-copy`;
}

function FieldDiffGrid({
  field,
  en,
  showBase = true,
}: {
  field: MergeFieldItem;
  en: boolean;
  showBase?: boolean;
}) {
  return (
    <div className="mup-diff-grid">
      {showBase && (
        <section className="mup-diff-pane">
          <h5>{en ? "Previous base" : "上次基线"}</h5>
          <pre>{formatFieldValue(field.base, en)}</pre>
        </section>
      )}
      <section className="mup-diff-pane">
        <h5>{en ? "Current local" : "本机当前"}</h5>
        <pre>{formatFieldValue(field.local, en)}</pre>
      </section>
      <section className="mup-diff-pane mup-diff-pane--upstream">
        <h5>{en ? "Upstream target" : "远端新版"}</h5>
        <pre>{formatFieldValue(field.upstream, en)}</pre>
      </section>
    </div>
  );
}

function CompatCheckRow({
  field,
  check,
  en,
  disabled,
  isInstall = false,
  onOpenGate,
  onOpenLocalIdentity,
}: {
  field: "model" | "reasoningEffort";
  check: MarketCompatFieldCheck & {
    gatewayId?: string;
    gatewayName?: string;
    entryKind?: "provider" | "group";
    supportedValues?: string[];
  };
  en: boolean;
  disabled: boolean;
  isInstall?: boolean;
  onOpenGate?: (gatewayId?: string) => void;
  onOpenLocalIdentity?: () => void;
}) {
  const keepingLocalDrift = !isInstall && Boolean(check.retainedOldValue) && check.status !== "unsupported";
  const badge = keepingLocalDrift
    ? {
        label:
          check.status === "supported"
            ? en ? "Kept local · Target supported" : "保持本机（推荐值可用）"
            : en ? "Kept local · Target unverified" : "保持本机（推荐值未确认）",
        tone: "idle" as const,
      }
    : compatStatusBadge(check.status, en, isInstall);
  const title = field === "model" ? (en ? "Model" : "模型") : (en ? "Reasoning effort" : "推理强度");
  const fromVal = check.currentValue || (en ? "Default" : "默认");
  const toVal = check.targetValue || (en ? "Default" : "默认");
  const reason = compatReasonLabel(check, field, en, isInstall);
  const showTransition = !isInstall && !keepingLocalDrift && check.currentValue !== check.targetValue;

  return (
    <div className={`mup-compat-row mup-compat-row--${check.status}`}>
      <div className="mup-compat-head">
        <div className="mup-compat-title">
          <strong>{title}</strong>
          <span className="mup-value-transition">
            {showTransition ? (
              <>
                <code>{fromVal}</code>
                <span aria-hidden="true">→</span>
                <code>{toVal}</code>
              </>
            ) : (
              <code>{keepingLocalDrift ? fromVal : toVal}</code>
            )}
          </span>
        </div>
        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
      </div>
      <p className="mup-compat-reason">{reason}</p>
      {check.status === "unsupported" && (
        <div className="mup-compat-actions">
          <span className="mup-compat-retained">
            {isInstall
              ? en
                ? "Choose another supported option above or add this model in Gate of AI before installing."
                : "当前绑定不支持此选项，请在上方重新选择或前往万径通AI补充该模型。"
              : en
                ? `Retaining local “${fromVal}”; other non-conflicting fields still upgrade.`
                : `已保留本机旧值「${fromVal}」，其他非冲突字段照常升级。`}
          </span>
          {field === "model" && onOpenGate && (
            <Button size="small" variant="quiet" disabled={disabled} onClick={() => onOpenGate(check.gatewayId)}>
              {en ? "Configure in Gate of AI ↗" : "前往万径通AI配置 ↗"}
            </Button>
          )}
        </div>
      )}
      {check.status === "unknown" && !isInstall && onOpenLocalIdentity && (
        <div className="mup-compat-actions">
          <Button size="small" variant="quiet" disabled={disabled} onClick={onOpenLocalIdentity}>
            {en ? "Open identity in Path of AI" : "查看 AI的命路 本机身份"}
          </Button>
        </div>
      )}
    </div>
  );
}

function StepResultList({
  title,
  tone,
  items,
  en,
}: {
  title: string;
  tone: "ok" | "error" | "idle";
  items: readonly MarketExecutionStepResult[];
  en: boolean;
}) {
  if (items.length === 0) return null;
  const actionLabel = (action: MarketExecutionStepResult["action"]) => {
    switch (action) {
      case "install":
        return en ? "Installed" : "已安装";
      case "upgrade":
        return en ? "Upgraded" : "已升级";
      case "reuse":
        return en ? "Reused" : "已复用";
      case "skip":
        return en ? "Skipped" : "已跳过";
    }
  };
  return (
    <section className={`mup-result-group mup-result-group--${tone}`}>
      <h4>
        {title} <span className="mup-num">({items.length})</span>
      </h4>
      <ul className="mup-result-list">
        {items.map((step) => (
          <li key={`${step.packageId}:${step.localId}`} className="mup-result-item">
            <div className="mup-result-item-main">
              <strong>{step.name || step.packageId}</strong>
              <span className="mup-pill">{resourceTypeShortLabel(step.type, en)}</span>
              <code>{step.localId}</code>
              {step.fromVersion && step.toVersion && step.fromVersion !== step.toVersion ? (
                <span className="mup-version-arrow">
                  v{step.fromVersion} → v{step.toVersion}
                </span>
              ) : step.toVersion ? (
                <span className="mup-version-arrow">v{step.toVersion}</span>
              ) : null}
            </div>
            <div className="mup-result-item-meta">
              <StatusBadge tone={tone === "error" ? "error" : tone === "ok" ? "ok" : "idle"}>
                {step.status === "failed"
                  ? en ? "Failed" : "失败"
                  : step.status === "skipped"
                    ? step.action === "skip"
                      ? en ? "Skipped" : "已跳过"
                      : en ? "Not run" : "未执行"
                    : actionLabel(step.action)}
              </StatusBadge>
              {step.reason && <p className="mup-result-reason">{step.reason}</p>}
              {step.code && <code className="mup-result-code">{step.code}</code>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function BlueprintDisclosure({ preview, en }: { preview: MarketPreview; en: boolean }) {
  const t = preview.target;
  const hasGroup = Boolean(t.groupSource);
  const hasSec = Boolean(t.secretarySource);
  const hasIdent = Boolean(t.identitySource && (t.identitySource.description || t.identitySource.systemPrompt || t.identitySource.tools?.length));
  const hasPurpose = Boolean(t.publishedPurpose && !hasGroup && !hasSec && !hasIdent);
  if (!hasGroup && !hasSec && !hasIdent && !hasPurpose) return null;

  return (
    <details className="mup-blueprint-disclosure">
      <summary>{en ? "Template overview & contents" : "查看模板内容概览"}</summary>
      <div className="mup-blueprint-body">
        {hasPurpose && (
          <div className="mup-blueprint-block">
            <span className="mup-blueprint-label">{PURPOSE_LABEL}</span>
            <p className="mup-quiet-note">{t.publishedPurpose}</p>
          </div>
        )}
        {t.groupSource && (
          <>
            {t.groupSource.description && <p className="mup-quiet-note">{t.groupSource.description}</p>}
            {t.groupSource.members.length > 0 && (
              <ul className="mup-blueprint-list">
                {t.groupSource.members.map((m) => (
                  <li key={m.id}>
                    <strong>{m.name}</strong>
                    {m.id === t.groupSource?.leadMemberId && (
                      <span className="mup-pill">{en ? "Lead" : "负责人"}</span>
                    )}
                    {m.role && <span className="mup-blueprint-role">{m.role}</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {t.secretarySource && (
          <>
            {t.secretarySource.description && <p className="mup-quiet-note">{t.secretarySource.description}</p>}
            {t.secretarySource.soul && <pre className="mup-blueprint-pre">{t.secretarySource.soul}</pre>}
          </>
        )}
        {t.identitySource && (
          <>
            {t.identitySource.description && <p className="mup-quiet-note">{t.identitySource.description}</p>}
            {t.identitySource.systemPrompt && (
              <pre className="mup-blueprint-pre">{t.identitySource.systemPrompt}</pre>
            )}
          </>
        )}
      </div>
    </details>
  );
}

export function MarketOnePageUpgradePreview({
  pin,
  localId,
  resourceType,
  expectedBase,
  initialWorkspace,
  versions,
  subjectName,
  onSelectVersion,
  onDirtyChange,
  onOpenPublishForCopy,
  closeLabel,
  onClose,
  onApplied,
  onBusy,
  onViewLocalIdentity,
}: MarketOnePageUpgradePreviewProps) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");

  const [options, setOptions] = useState<MarketInstallOptions>(() =>
    cleanInstallOptions({
      ...(localId ? { localIds: { [pin.id]: localId } } : {}),
      ...(initialWorkspace ? { workspace: initialWorkspace } : {}),
    }),
  );
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<MarketPreview>();
  const [previewCurrent, setPreviewCurrent] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [phase, setPhase] = useState<ExecutionPhase>("preview");
  const [executionResult, setExecutionResult] = useState<MarketInstallResult>();
  const [executionError, setExecutionError] = useState("");
  const [recommendNotice, setRecommendNotice] = useState("");
  const [customModelMode, setCustomModelMode] = useState<Record<string, boolean>>({});
  const [customModelDrafts, setCustomModelDrafts] = useState<Record<string, string>>({});
  const [collisionMemory, setCollisionMemory] = useState<Record<string, RememberedCollision>>({});
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);

  const applyingRef = useRef(false);
  const firstLoadRef = useRef(true);
  const recommendActiveRef = useRef(false);
  const pendingRecommendRoundsRef = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const isPresetBlocked = isProviderPresetType(resourceType) || isProviderPresetType(preview?.target.type);
  const request = useMemo(() => buildPreviewRequest(pin, options), [pin, options]);

  const userModified = useMemo(() => {
    const cleaned = cleanInstallOptions(options);
    const keys = Object.keys(cleaned);
    if (keys.length === 0) return false;
    if (keys.length === 1 && keys[0] === "localIds" && localId && cleaned.localIds?.[pin.id] === localId && Object.keys(cleaned.localIds).length === 1) {
      return false;
    }
    return true;
  }, [localId, options, pin.id]);

  useEffect(() => {
    onDirtyChange?.(userModified || phase !== "preview");
  }, [onDirtyChange, phase, userModified]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

  const navigateToGate = useCallback(
    (gatewayId?: string) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-shiko-gate-of-ai",
          ...(gatewayId ? { itemId: gatewayId } : {}),
        })
        .catch(() => undefined);
    },
    [bridge],
  );

  const navigateToIdentity = useCallback(
    (id?: string) => {
      if (id && onViewLocalIdentity) {
        onViewLocalIdentity(id);
        return;
      }
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-shiko-path-of-ai",
          tab: id ? "identities" : "harness",
          ...(id ? { itemId: id } : {}),
        })
        .catch(() => undefined);
    },
    [bridge, onViewLocalIdentity],
  );

  const openEvaluation = useCallback(
    (mode: "run" | "import") => {
      if (!bridge) return;
      void bridge
        .invoke<{ evaluationOpen?: boolean }>("shell.overlay.setEvaluation", {
          open: true,
          request: {
            action: "market",
            itemId: pin.id,
            intentVersion: pin.version,
            intentCommit: pin.commit,
            mode,
            subjectName: preview?.target.name ?? subjectName ?? pin.id,
            subjectType: preview?.target.type ?? resourceType,
            originBookmark: "market",
          },
        })
        .then((res) => {
          if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
        })
        .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
    },
    [bridge, pin.commit, pin.id, pin.version, preview?.target.name, preview?.target.type, resourceType, subjectName],
  );

  useEffect(() => {
    if (!bridge || isProviderPresetType(resourceType) || phase !== "preview") return;
    let alive = true;
    setLoadingPreview(true);
    setPreviewCurrent(false);
    setPreviewError("");
    const delay = firstLoadRef.current ? 0 : 120;
    firstLoadRef.current = false;

    const timer = window.setTimeout(() => {
      void bridge
        .invoke<MarketPreview>("market.preview", { ...request })
        .then((next) => {
          if (!alive) return;
          setPreview(next);
          setPreviewCurrent(true);
          const pkgNames = new Map(next.packages.map((p) => [p.id, p.name]));
          const collisions = detectCollisionChanges(next.changes);
          if (collisions.length > 0) {
            setCollisionMemory((prev) => {
              const merged = { ...prev };
              for (const change of collisions) {
                const existing = merged[change.packageId];
                merged[change.packageId] = {
                  packageId: change.packageId,
                  target: change.target,
                  name: pkgNames.get(change.packageId) ?? change.packageId,
                  originalLocalId: existing?.originalLocalId ?? change.target.id,
                  suggestedLocalId: change.suggestedLocalId ?? existing?.suggestedLocalId,
                  canKeepExisting: change.canKeepExisting !== false,
                };
              }
              return merged;
            });
          }

          if (recommendActiveRef.current && next.initialSelections) {
            if (pendingRecommendRoundsRef.current > 0) {
              const applied = applyRecommendedSelections(next.initialSelections, optionsRef.current, true);
              if (applied.filledCount > 0) {
                pendingRecommendRoundsRef.current -= 1;
                setOptions(cleanInstallOptions(applied.next));
                return;
              }
            }
            recommendActiveRef.current = false;
            pendingRecommendRoundsRef.current = 0;
            const stats = countInitialSelectionSlots(next.initialSelections);
            if (stats.missing > 0) {
              setRecommendNotice(
                en
                  ? `Filled available recommendations. ${stats.missing} slot(s) had no local match — please select manually.`
                  : `已填入本机可用的模板推荐项；仍有 ${stats.missing} 项在本机无自动推荐，请手动补选。`,
              );
            } else {
              setRecommendNotice(
                en
                  ? "Filled with template recommendations. You can still adjust any item before confirming."
                  : "已按模板推荐填入全部可用项，确认前仍可逐项修改。",
              );
            }
          } else if (recommendActiveRef.current) {
            recommendActiveRef.current = false;
            pendingRecommendRoundsRef.current = 0;
          }
        })
        .catch((failure) => {
          if (alive) {
            recommendActiveRef.current = false;
            pendingRecommendRoundsRef.current = 0;
            setPreviewError(errorText(failure));
          }
        })
        .finally(() => {
          if (alive) setLoadingPreview(false);
        });
    }, delay);

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [bridge, request, attempt, resourceType, phase, en]);

  const summary = useMemo(() => collectUpgradeSummary(preview, options, en), [preview, options, en]);
  const { identities, others } = useMemo(() => splitUpgradeItems(preview?.upgrades), [preview?.upgrades]);
  const pkgById = useMemo(
    () => new Map((preview?.packages ?? []).map((pkg) => [pkg.id, pkg])),
    [preview?.packages],
  );
  const pkgNameById = useMemo(
    () => new Map((preview?.packages ?? []).map((pkg) => [pkg.id, pkg.name])),
    [preview?.packages],
  );
  const upgradeByPkgId = useMemo(
    () => new Map((preview?.upgrades ?? []).map((u) => [u.packageId, u])),
    [preview?.upgrades],
  );
  const initialIdentityPkgIds = useMemo(
    () => new Set((preview?.initialSelections?.identities ?? []).map((i) => i.packageId)),
    [preview?.initialSelections?.identities],
  );
  const standaloneIdentities = useMemo(
    () => identities.filter((item) => !(item.status === "install" && initialIdentityPkgIds.has(item.packageId))),
    [identities, initialIdentityPkgIds],
  );

  const visibleCollisions = useMemo(() => {
    const activeByPkg = new Map(detectCollisionChanges(preview?.changes).map((c) => [c.packageId, c]));
    const keys = new Set([...Object.keys(collisionMemory), ...activeByPkg.keys()]);
    const list: Array<
      RememberedCollision & {
        unresolved: boolean;
        activeMode: "unresolved" | "keep-existing" | "new-copy";
        activeLocalId?: string;
      }
    > = [];
    for (const pkgId of keys) {
      const remembered = collisionMemory[pkgId];
      const active = activeByPkg.get(pkgId);
      const originalLocalId = remembered?.originalLocalId ?? active?.target.id ?? pkgId;
      const suggestedLocalId = active?.suggestedLocalId ?? remembered?.suggestedLocalId;
      const canKeepExisting = active ? active.canKeepExisting !== false : (remembered?.canKeepExisting ?? true);
      const target = active?.target ?? remembered?.target;
      if (!target) continue;
      const chosenKeep = Boolean(options.keepExisting?.includes(pkgId));
      const chosenLocalId = options.localIds?.[pkgId];
      const chosenNewCopy = Boolean(chosenLocalId && chosenLocalId !== originalLocalId);
      const activeMode = active
        ? "unresolved"
        : chosenKeep
          ? "keep-existing"
          : chosenNewCopy
            ? "new-copy"
            : "unresolved";
      list.push({
        packageId: pkgId,
        target,
        name: remembered?.name ?? pkgNameById.get(pkgId) ?? pkgId,
        originalLocalId,
        suggestedLocalId,
        canKeepExisting,
        unresolved: Boolean(active),
        activeMode,
        activeLocalId: chosenLocalId,
      });
    }
    return list;
  }, [collisionMemory, options.keepExisting, options.localIds, pkgNameById, preview?.changes]);

  const cancelPendingRecommend = () => {
    recommendActiveRef.current = false;
    pendingRecommendRoundsRef.current = 0;
    setRecommendNotice("");
  };

  const handleFillRecommended = useCallback(() => {
    if (!preview?.initialSelections || loadingPreview) return;
    setCustomModelMode({});
    setCustomModelDrafts({});
    const applied = applyRecommendedSelections(preview.initialSelections, optionsRef.current, false);
    if (applied.filledCount > 0) {
      recommendActiveRef.current = true;
      pendingRecommendRoundsRef.current = 3;
      setRecommendNotice("");
      setOptions(cleanInstallOptions(applied.next));
    } else {
      recommendActiveRef.current = false;
      pendingRecommendRoundsRef.current = 0;
      const stats = countInitialSelectionSlots(preview.initialSelections);
      setRecommendNotice(
        stats.missing > 0
          ? en
            ? `No automatic local match found for the remaining ${stats.missing} slot(s). Please select them manually.`
            : `剩余 ${stats.missing} 项在本机未匹配到可自动填入的推荐值，请手动选择。`
          : en
            ? "All recommended selections are already filled."
            : "全部可推荐项已填入。",
      );
    }
  }, [en, loadingPreview, preview?.initialSelections]);

  const updateIdentityBinding = useCallback(
    (depMarketId: string, value: MarketTemplateIdentityBindingChoice | null) => {
      cancelPendingRecommend();
      setOptions((prev) => {
        const nextBindings = { ...(prev.identityBindings ?? {}) };
        if (value) nextBindings[depMarketId] = value;
        else delete nextBindings[depMarketId];
        return cleanInstallOptions({ ...prev, identityBindings: nextBindings, confirmations: [] });
      });
    },
    [],
  );

  const updateHarnessSlot = useCallback((slotKey: string, harnessId: string, identityPkgId?: string) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextHarnesses = { ...(prev.harnesses ?? {}) };
      if (harnessId) nextHarnesses[slotKey] = harnessId;
      else delete nextHarnesses[slotKey];
      const nextIdentities = { ...(prev.identities ?? {}) };
      if (identityPkgId && nextIdentities[identityPkgId]) {
        const existing = { ...nextIdentities[identityPkgId] };
        // Clear engine-scoped choices so the user doesn't submit stale engine-incompatible bindings.
        delete existing.supply;
        delete existing.reasoningEffortChoice;
        nextIdentities[identityPkgId] = existing;
      }
      return cleanInstallOptions({
        ...prev,
        harnesses: nextHarnesses,
        identities: nextIdentities,
        confirmations: [],
      });
    });
  }, []);

  const updateIdentitySupply = useCallback((packageId: string, supply: MarketIdentitySupplyChoice | null) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextIdentities = { ...(prev.identities ?? {}) };
      const existing = { ...(nextIdentities[packageId] ?? {}) };
      if (supply) existing.supply = supply;
      else delete existing.supply;
      nextIdentities[packageId] = existing;
      return cleanInstallOptions({ ...prev, identities: nextIdentities, confirmations: [] });
    });
  }, []);

  const updateIdentityModel = useCallback((packageId: string, modelChoice: MarketIdentityModelChoice | null) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextIdentities = { ...(prev.identities ?? {}) };
      const existing = { ...(nextIdentities[packageId] ?? {}) };
      if (modelChoice) existing.modelChoice = modelChoice;
      else delete existing.modelChoice;
      nextIdentities[packageId] = existing;
      return cleanInstallOptions({ ...prev, identities: nextIdentities, confirmations: [] });
    });
  }, []);

  const updateIdentityReasoningEffort = useCallback((packageId: string, effort: string | null) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextIdentities = { ...(prev.identities ?? {}) };
      const existing = { ...(nextIdentities[packageId] ?? {}) };
      if (effort) existing.reasoningEffortChoice = effort;
      else delete existing.reasoningEffortChoice;
      nextIdentities[packageId] = existing;
      return cleanInstallOptions({ ...prev, identities: nextIdentities, confirmations: [] });
    });
  }, []);

  const toggleIdentityPermission = useCallback((packageId: string, apply: boolean) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextIdentities = { ...(prev.identities ?? {}) };
      const existing = { ...(nextIdentities[packageId] ?? {}) };
      if (apply) existing.applyRecommendedPermission = true;
      else delete existing.applyRecommendedPermission;
      nextIdentities[packageId] = existing;
      return cleanInstallOptions({ ...prev, identities: nextIdentities, confirmations: [] });
    });
  }, []);

  const toggleSecretaryGovernance = useCallback((packageId: string, apply: boolean) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextSecretaries = { ...(prev.secretaries ?? {}) };
      if (apply) nextSecretaries[packageId] = { applyRecommendedGovernance: true };
      else delete nextSecretaries[packageId];
      return cleanInstallOptions({ ...prev, secretaries: nextSecretaries, confirmations: [] });
    });
  }, []);

  const setFieldChoice = useCallback((packageId: string, fieldId: string, choice: MergeChoice | null) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const nextChoices = { ...(prev.choices ?? {}) };
      const pkgMap = { ...(nextChoices[packageId] ?? {}) };
      if (choice === null) delete pkgMap[fieldId];
      else pkgMap[fieldId] = choice;
      if (Object.keys(pkgMap).length > 0) nextChoices[packageId] = pkgMap;
      else delete nextChoices[packageId];
      return cleanInstallOptions({ ...prev, choices: nextChoices });
    });
  }, []);

  const toggleRejectDependency = useCallback((depPackageId: string, reject: boolean) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const next = new Set(prev.rejectDependencies ?? []);
      if (reject) next.add(depPackageId);
      else next.delete(depPackageId);
      return cleanInstallOptions({ ...prev, rejectDependencies: [...next], confirmations: [] });
    });
  }, []);

  const chooseCollisionKeepExisting = useCallback((packageId: string) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const kept = new Set(prev.keepExisting ?? []);
      kept.add(packageId);
      const nextLocalIds = { ...(prev.localIds ?? {}) };
      delete nextLocalIds[packageId];
      return cleanInstallOptions({ ...prev, keepExisting: [...kept], localIds: nextLocalIds, confirmations: [] });
    });
  }, []);

  const chooseCollisionNewCopy = useCallback((packageId: string, suggestedLocalId: string) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const kept = (prev.keepExisting ?? []).filter((id) => id !== packageId);
      return cleanInstallOptions({
        ...prev,
        keepExisting: kept,
        localIds: { ...(prev.localIds ?? {}), [packageId]: suggestedLocalId },
        confirmations: [],
      });
    });
  }, []);

  const toggleConfirmation = useCallback((confirmationId: string) => {
    cancelPendingRecommend();
    setOptions((prev) => {
      const next = new Set(prev.confirmations ?? []);
      if (next.has(confirmationId)) next.delete(confirmationId);
      else next.add(confirmationId);
      return cleanInstallOptions({ ...prev, confirmations: [...next] });
    });
  }, []);

  const executeInstall = useCallback(
    async (activePreview: MarketPreview, activeRequest: MarketPreviewRequest) => {
      if (!bridge || applyingRef.current) return;
      applyingRef.current = true;
      setPhase("applying");
      setExecutionError("");
      setExecutionResult(undefined);
      onBusy(true);
      try {
        const result = await bridge.invoke<MarketInstallResult>("market.install", {
          ...activeRequest,
          previewId: activePreview.previewId,
        });
        setExecutionResult(result);
        if (result.ok) {
          setPhase("succeeded");
        } else {
          setExecutionError(result.error.message);
          setPhase("failed");
        }
      } catch (failure) {
        setExecutionError(errorText(failure));
        setPhase("failed");
      } finally {
        applyingRef.current = false;
        onBusy(false);
      }
    },
    [bridge, onBusy],
  );

  const handleConfirm = useCallback(() => {
    if (!preview || !previewCurrent || loadingPreview || !summary.canConfirm) return;
    void executeInstall(preview, request);
  }, [executeInstall, loadingPreview, preview, previewCurrent, request, summary.canConfirm]);

  const handleOneClickRetry = useCallback(async () => {
    if (!bridge || applyingRef.current) return;
    applyingRef.current = true;
    setPhase("applying");
    setExecutionError("");
    onBusy(true);
    try {
      const freshPreview = await bridge.invoke<MarketPreview>("market.preview", { ...request });
      setPreview(freshPreview);
      setPreviewCurrent(true);
      const freshSummary = collectUpgradeSummary(freshPreview, options, en);
      if (!freshSummary.hasAnyChange && freshPreview.issues.length === 0) {
        setPhase("succeeded");
        return;
      }
      if (!freshSummary.canConfirm) {
        setPhase("preview");
        return;
      }
      const result = await bridge.invoke<MarketInstallResult>("market.install", {
        ...request,
        previewId: freshPreview.previewId,
      });
      setExecutionResult(result);
      if (result.ok) {
        setPhase("succeeded");
      } else {
        setExecutionError(result.error.message);
        setPhase("failed");
      }
    } catch (failure) {
      setExecutionError(errorText(failure));
      setPhase("failed");
    } finally {
      applyingRef.current = false;
      onBusy(false);
    }
  }, [bridge, en, onBusy, options, request]);

  const handleUninstallIdentity = useCallback(
    async (id: string) => {
      if (!bridge || uninstalling) return;
      setUninstalling(true);
      onBusy(true);
      setPreviewError("");
      try {
        await bridge.invoke("core.identities.remove", { identity: id, removeBrowsers });
        await bridge.invoke("market.adopted.forget", { type: "identity_template", localId: id }).catch(() => undefined);
        setConfirmUninstallId(null);
        setRemoveBrowsers(false);
        setOptions({});
        setAttempt((v) => v + 1);
        onApplied?.();
      } catch (failure) {
        setPreviewError(errorText(failure));
      } finally {
        setUninstalling(false);
        onBusy(false);
      }
    },
    [bridge, onApplied, onBusy, removeBrowsers, uninstalling],
  );

  const busy = phase === "applying" || uninstalling;
  const backText = closeLabel ?? (en ? "Back" : "返回");

  if (isPresetBlocked) {
    return (
      <section className="market-inspector mup-root" aria-label={en ? "Provider preset notice" : "供应商预设说明"}>
        <div className="mup-shell">
          <header className="mup-header">
            <div className="mup-header-top">
              {onClose && (
                <Button size="small" variant="quiet" onClick={onClose}>
                  ← {backText}
                </Button>
              )}
              <StatusBadge tone="idle">{en ? "Local only" : "仅首次安装"}</StatusBadge>
            </div>
            <h2>{preview?.target.name ?? subjectName ?? pin.id}</h2>
          </header>
          <div className="mup-callout mup-callout--info">
            <strong>{en ? "Provider presets do not sync upstream updates" : "供应商预设仅安装一次，不支持原地升级"}</strong>
            <p>
              {en
                ? "Once installed, a provider preset becomes your self-managed gateway in Gate of AI. Edit models, routes, or credentials directly there."
                : "供应商预设安装完成后即成为你在万径通AI中自行维护的网关，不随市场上游同步覆盖。"}
            </p>
            <div className="mup-inline-actions">
              <Button size="small" variant="primary" onClick={() => navigateToGate(localId)}>
                {en ? "Open in Gate of AI ↗" : "前往万径通AI查看 ↗"}
              </Button>
              {onClose && (
                <Button size="small" variant="quiet" onClick={onClose}>
                  {backText}
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>
    );
  }

  const targetName = preview?.target.name ?? subjectName ?? pin.id;
  const targetType = preview?.target.type ?? resourceType;
  const baseVersion = expectedBase?.version ?? preview?.upgrades?.find((u) => u.packageId === pin.id)?.baseVersion;
  const isInitialInstall = summary.explicitTotal > 0 && !baseVersion;
  const hasExplicitSlots = summary.explicitTotal > 0;
  const assessmentType = assessmentSubjectType(pin.id);
  const resultGroups = executionResultGroups(executionResult);

  const installedCopies = useMemo(() => {
    const t = preview?.target;
    if (!t) return [];
    const list: Array<{ localId: string; version: string; kind: "identity" | "group-template" | "secretary"; publishMode: MarketPublicationMode }> = [];
    for (const row of t.identityInstances ?? []) {
      list.push({ localId: row.localId, version: row.base.version, kind: "identity", publishMode: "identityRevision" });
    }
    for (const row of t.templateInstances ?? []) {
      if (row.resourceType === "group_template") {
        list.push({ localId: row.localId, version: row.base.version, kind: "group-template", publishMode: "group_templateRevision" });
      } else if (row.resourceType === "secretary_template") {
        list.push({ localId: row.localId, version: row.base.version, kind: "secretary", publishMode: "secretary_templateRevision" });
      }
    }
    return list;
  }, [preview?.target]);

  const renderedExplicitSlotKeys = useMemo(() => {
    const keys = new Set<string>();
    const sel = preview?.initialSelections;
    if (!sel) return keys;
    for (const b of sel.identityBindings) keys.add(b.slot.slotKey);
    for (const i of sel.identities) {
      keys.add(i.harness.slotKey);
      keys.add(i.supply.slotKey);
      keys.add(i.model.slotKey);
      if (i.reasoningEffort) keys.add(i.reasoningEffort.slotKey);
    }
    for (const s of sel.directSeats) keys.add(s.slot.slotKey);
    return keys;
  }, [preview?.initialSelections]);

  const unrenderedIssues = useMemo(() => {
    if (!preview?.issues.length) return [];
    return preview.issues.filter(
      (issue) =>
        !(issue.code === "EXPLICIT_SELECTION_REQUIRED" && (!issue.field || renderedExplicitSlotKeys.has(issue.field))),
    );
  }, [preview?.issues, renderedExplicitSlotKeys]);

  const renderInitialSelections = (initialSelections: MarketInitialSelections) => {
    const hasBindings = initialSelections.identityBindings.length > 0;
    const hasIdentities = initialSelections.identities.length > 0;
    const hasDirectSeats = initialSelections.directSeats.length > 0;
    if (!hasBindings && !hasIdentities && !hasDirectSeats) return null;

    return (
      <section className="mup-section" aria-label={en ? "Required explicit selections" : "首次安装必选生效项"}>
        <div className="mup-section-head">
          <div className="mup-section-title-col">
            <h3>
              {en
                ? "Select active local configuration (no silent defaults)"
                : "显式选择本机生效项（默认留空，不静默预选）"}
            </h3>
            <p className="mup-quiet-note">
              {en
                ? "Every required item starts unselected so you never burn an unintended model quota. Choose each item below or click “Fill with template recommendations” above."
                : "为避免静默套用高额模型或误改绑定，下列生效项默认留空未选；全部选定后才解锁底部确认按钮。"}
            </p>
          </div>
          <StatusBadge tone={summary.explicitMissing > 0 ? "waiting" : "ok"}>
            {summary.explicitMissing > 0
              ? en
                ? `${summary.explicitFilled}/${summary.explicitTotal} selected`
                : `已选 ${summary.explicitFilled}/${summary.explicitTotal}`
              : en
                ? "All selected"
                : "已全选"}
          </StatusBadge>
        </div>

        {hasBindings && (
          <div className="mup-stack">
            {initialSelections.identityBindings.map((binding) => {
              const selectedKey = bindingChoiceToKey(binding.slot.selected);
              const isSelected = Boolean(selectedKey);
              const bindingLabel = pkgNameById.get(binding.depMarketId) ?? binding.name;
              return (
                <article
                  key={binding.slot.slotKey}
                  className={`mup-slot-card${isSelected ? " is-filled" : " is-empty"}`}
                >
                  <div className="mup-card-head">
                    <div className="mup-card-title-group">
                      <div className="mup-card-title-row">
                        <h4>{bindingLabel}</h4>
                        <span className="mup-pill">{en ? "Deduplicated identity" : "去重身份依赖"}</span>
                        <span className="mup-rec-badge">
                          {formatRecommendationTag(binding.slot.recommended.label, en)}
                        </span>
                      </div>
                      {binding.usedBySeats && binding.usedBySeats.length > 0 && (
                        <div className="mup-seats-row">
                          <span className="mup-seats-label">
                            {en ? "Used by seats:" : "对应席位："}
                          </span>
                          {binding.usedBySeats.map((seat) => (
                            <span key={seat} className="mup-pill">
                              {seat}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <StatusBadge tone={isSelected ? "ok" : "waiting"}>
                      {isSelected ? (en ? "Selected" : "已选定") : (en ? "Unselected" : "未选择")}
                    </StatusBadge>
                  </div>

                  <div className="mup-slot-field">
                    <div className="mup-slot-label-row">
                      <span className="sp-field-label">
                        {en ? "Local identity binding" : "本机生效身份"}
                      </span>
                    </div>
                    <Select
                      ariaLabel={`${bindingLabel} ${en ? "local identity binding" : "本机生效身份"}`}
                      disabled={busy}
                      value={selectedKey}
                      placeholder={en ? "Select how to bind this identity…" : "请选择本机生效身份…"}
                      options={[
                        {
                          value: "install-new",
                          label: en
                            ? "Install as a new local identity (configure engine, supply & model below)"
                            : "新建独立身份副本（在下方显式选择引擎、供给与模型）",
                        },
                        ...binding.localIdentityOptions.map((opt) => ({
                          value: `use-existing:${opt.localId}`,
                          label: `${en ? "Reuse local: " : "使用本机已有："}${opt.name} (${opt.localId})`,
                          description: [
                            opt.harness,
                            opt.model,
                            opt.fromSameMarket ? (en ? "same market origin" : "同源市场副本") : undefined,
                          ]
                            .filter(Boolean)
                            .join(" · "),
                        })),
                      ]}
                      onChange={(nextKey) => updateIdentityBinding(binding.depMarketId, keyToBindingChoice(nextKey))}
                    />
                    {!isSelected && (
                      <p className="mup-slot-empty-hint">
                        {en
                          ? "Not selected yet. Nothing will be auto-bound or created until you choose."
                          : "尚未选择；不会自动复用本机已有身份，也不会静默新建。"}
                      </p>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {hasIdentities && (
          <div className="mup-stack">
            {initialSelections.identities.map((ident) => {
              const totalSlots = 3 + (ident.reasoningEffort ? 1 : 0);
              const filledSlots =
                (ident.harness.selected !== null ? 1 : 0) +
                (ident.supply.selected !== null ? 1 : 0) +
                (ident.model.selected !== null ? 1 : 0) +
                (ident.reasoningEffort && ident.reasoningEffort.selected !== null ? 1 : 0);
              const allFilled = filledSlots === totalSlots;
              const noLocalHarness = ident.harness.matches.length === 0 && ident.harness.alternatives.length === 0;
              const supplyKey = supplyChoiceToKey(ident.supply.selected);
              const isCustomModel = Boolean(customModelMode[ident.packageId]);

              const modelPresets = Array.from(
                new Set([
                  ...(ident.model.suggestedModels ?? []),
                  ...(ident.model.recommended.value?.mode === "explicit" ? [ident.model.recommended.value.model] : []),
                  ...(ident.model.selected?.mode === "explicit" ? [ident.model.selected.model] : []),
                ].filter((m) => typeof m === "string" && m.trim().length > 0)),
              );

              const modelSelectValue = isCustomModel
                ? "__custom__"
                : ident.model.selected === null
                  ? ""
                  : ident.model.selected.mode === "engine-default"
                    ? "__engine_default__"
                    : `model:${ident.model.selected.model}`;

              const customDraft =
                customModelDrafts[ident.packageId] ??
                (ident.model.selected?.mode === "explicit" ? ident.model.selected.model : "");

              return (
                <article
                  key={`${ident.packageId}:${ident.localId}`}
                  className={`mup-slot-card${allFilled ? " is-filled" : " is-empty"}`}
                >
                  <div className="mup-card-head">
                    <div className="mup-card-title-group">
                      <div className="mup-card-title-row">
                        <h4>{ident.name}</h4>
                        <span className="mup-pill">{en ? "New identity" : "新建身份"}</span>
                        <code>{ident.localId}</code>
                      </div>
                      {ident.usedBySeats && ident.usedBySeats.length > 0 && (
                        <div className="mup-seats-row">
                          <span className="mup-seats-label">
                            {en ? "Used by seats:" : "对应席位："}
                          </span>
                          {ident.usedBySeats.map((seat) => (
                            <span key={seat} className="mup-pill">
                              {seat}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <StatusBadge tone={allFilled ? "ok" : "waiting"}>
                      {allFilled
                        ? en ? "Ready" : "已选齐"
                        : en ? `${filledSlots}/${totalSlots} selected` : `已选 ${filledSlots}/${totalSlots}`}
                    </StatusBadge>
                  </div>

                  <div className="mup-slot-grid">
                    {/* 1. Harness */}
                    <div className={`mup-slot-field${ident.harness.selected === null ? " is-unselected" : ""}`}>
                      <div className="mup-slot-label-row">
                        <span className="sp-field-label">{en ? "Local AI engine (Harness)" : "本机 AI 引擎"}</span>
                        <span className="mup-rec-badge">
                          {formatRecommendationTag(ident.harness.recommended.label, en)}
                        </span>
                      </div>
                      <Select
                        ariaLabel={`${ident.name} ${en ? "Local AI engine" : "本机 AI 引擎"}`}
                        disabled={busy || noLocalHarness}
                        value={ident.harness.selected ?? ""}
                        placeholder={
                          noLocalHarness
                            ? en ? "No local AI engine registered" : "本机暂无已登记引擎"
                            : en ? "Select a local AI engine…" : "请选择本机 AI 引擎…"
                        }
                        options={[
                          ...ident.harness.matches.map((h) => ({
                            value: h.id,
                            label: `${h.name} · ${h.id}`,
                            description: en ? "Matches template engine" : "匹配推荐引擎",
                          })),
                          ...ident.harness.alternatives.map((h) => ({
                            value: h.id,
                            label: `${h.name} · ${h.id} (${h.targetId})`,
                            description: en ? "Alternative local engine" : "跨引擎改绑",
                          })),
                        ]}
                        onChange={(val) => updateHarnessSlot(ident.harnessKey, val, ident.packageId)}
                      />
                      {noLocalHarness ? (
                        <div className="mup-slot-empty-hint">
                          <span>
                            {en
                              ? "Register at least one local AI engine in Path of AI, then refresh preview."
                              : "请先在「AI的命路」扫描登记至少一个本机引擎，再点击重新预览。"}
                          </span>
                          <Button size="small" variant="quiet" onClick={() => navigateToIdentity()}>
                            {en ? "Open Path of AI ↗" : "前往 AI的命路 ↗"}
                          </Button>
                        </div>
                      ) : ident.harness.selected === null ? (
                        <p className="mup-slot-empty-hint">
                          {en ? "Required · Choose which engine runs this identity." : "必选 · 请指定运行此身份的本机引擎。"}
                        </p>
                      ) : null}
                    </div>

                    {/* 2. Supply */}
                    <div className={`mup-slot-field${ident.supply.selected === null ? " is-unselected" : ""}`}>
                      <div className="mup-slot-label-row">
                        <span className="sp-field-label">{en ? "Supply & sign-in" : "供给与登录方式"}</span>
                        <span className="mup-rec-badge">
                          {formatRecommendationTag(ident.supply.recommended.label, en)}
                        </span>
                      </div>
                      <Select
                        ariaLabel={`${ident.name} ${en ? "Supply & sign-in" : "供给与登录方式"}`}
                        disabled={busy}
                        value={supplyKey}
                        placeholder={en ? "Select supply / gateway / account…" : "请选择供给方式（网关 / 原装 / 账号）…"}
                        options={[
                          ...(ident.supply.allowNative
                            ? [
                                {
                                  value: "native",
                                  label: en ? "Native Harness login" : "本机引擎原装登录",
                                  description: en ? "Uses local CLI / desktop sign-in" : "沿用所选引擎本机登录态",
                                },
                              ]
                            : []),
                          ...ident.supply.gateways.map((gw) => ({
                            value: `gateway:${gw.id}`,
                            label: `${en ? "Gateway: " : "万径通网关 · "}${gw.name} (${gw.id})`,
                            description: `${gw.protocol} · ${gw.authMode}`,
                          })),
                          ...ident.supply.accounts.map((acc) => ({
                            value: `account:${acc.id}`,
                            label: `${en ? "Official account: " : "Shiko 官方账号 · "}${acc.label}`,
                            description: acc.status ?? acc.targetId,
                          })),
                        ]}
                        onChange={(val) => updateIdentitySupply(ident.packageId, keyToSupplyChoice(val))}
                      />
                      {ident.supply.selected === null && (
                        <div className="mup-slot-empty-hint">
                          <span>
                            {en ? "Required · Choose gateway, account, or native login." : "必选 · 请显式选择网关、官方账号或本机原装。"}
                          </span>
                          <Button size="small" variant="quiet" onClick={() => navigateToGate()}>
                            {en ? "Manage Gate of AI ↗" : "配置万径通网关 ↗"}
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* 3. Model */}
                    <div className={`mup-slot-field${ident.model.selected === null ? " is-unselected" : ""}`}>
                      <div className="mup-slot-label-row">
                        <span className="sp-field-label">{en ? "Active model" : "生效模型"}</span>
                        <span className="mup-rec-badge">
                          {formatRecommendationTag(ident.model.recommended.label, en)}
                        </span>
                      </div>
                      <Select
                        ariaLabel={`${ident.name} ${en ? "Active model" : "生效模型"}`}
                        disabled={busy}
                        value={modelSelectValue}
                        placeholder={en ? "Select active model…" : "请选择生效模型…"}
                        options={[
                          ...(ident.model.allowEngineDefault
                            ? [
                                {
                                  value: "__engine_default__",
                                  label: en ? "Follow engine default model" : "跟随引擎默认模型",
                                  description: en ? "Do not pin a specific model override" : "不固定模型覆盖，使用所选引擎默认",
                                },
                              ]
                            : []),
                          ...modelPresets.map((m) => ({
                            value: `model:${m}`,
                            label: m,
                          })),
                          ...(ident.model.canOverrideModel
                            ? [
                                {
                                  value: "__custom__",
                                  label: en ? "Enter another model ID…" : "手动输入其他模型 ID…",
                                },
                              ]
                            : []),
                        ]}
                        onChange={(val) => {
                          if (!val) {
                            setCustomModelMode((prev) => ({ ...prev, [ident.packageId]: false }));
                            updateIdentityModel(ident.packageId, null);
                          } else if (val === "__engine_default__") {
                            setCustomModelMode((prev) => ({ ...prev, [ident.packageId]: false }));
                            updateIdentityModel(ident.packageId, { mode: "engine-default" });
                          } else if (val === "__custom__") {
                            setCustomModelMode((prev) => ({ ...prev, [ident.packageId]: true }));
                            const existingText = customDraft.trim();
                            if (existingText) {
                              updateIdentityModel(ident.packageId, { mode: "explicit", model: existingText });
                            } else {
                              updateIdentityModel(ident.packageId, null);
                            }
                          } else if (val.startsWith("model:")) {
                            setCustomModelMode((prev) => ({ ...prev, [ident.packageId]: false }));
                            const modelId = val.slice("model:".length);
                            updateIdentityModel(ident.packageId, modelId ? { mode: "explicit", model: modelId } : null);
                          }
                        }}
                      />
                      {isCustomModel && ident.model.canOverrideModel && (
                        <input
                          className="sp-input mup-custom-model-input"
                          type="text"
                          disabled={busy}
                          value={customDraft}
                          placeholder={en ? "Enter model ID, e.g. claude-sonnet-4-6" : "输入模型 ID，例如 claude-sonnet-4-6"}
                          aria-label={`${ident.name} ${en ? "Custom model ID" : "自定义模型 ID"}`}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setCustomModelDrafts((prev) => ({ ...prev, [ident.packageId]: raw }));
                            const trimmed = raw.trim();
                            updateIdentityModel(
                              ident.packageId,
                              trimmed ? { mode: "explicit", model: trimmed } : null,
                            );
                          }}
                        />
                      )}
                      {ident.model.selected === null && (
                        <p className="mup-slot-empty-hint">
                          {en
                            ? "Required · Explicitly choose a model or “Follow engine default”."
                            : "必选 · 请显式选择具体模型或「跟随引擎默认模型」。"}
                        </p>
                      )}
                    </div>

                    {/* 4. Optional Reasoning Effort */}
                    {ident.reasoningEffort && (
                      <div className={`mup-slot-field${ident.reasoningEffort.selected === null ? " is-unselected" : ""}`}>
                        <div className="mup-slot-label-row">
                          <span className="sp-field-label">{en ? "Reasoning effort" : "推理强度"}</span>
                          <span className="mup-rec-badge">
                            {formatRecommendationTag(ident.reasoningEffort.recommended.label, en)}
                          </span>
                        </div>
                        <Select
                          ariaLabel={`${ident.name} ${en ? "Reasoning effort" : "推理强度"}`}
                          disabled={busy}
                          value={ident.reasoningEffort.selected ?? ""}
                          placeholder={en ? "Select reasoning effort…" : "请选择推理强度…"}
                          options={ident.reasoningEffort.supportedValues.map((val) => ({
                            value: val,
                            label: val,
                          }))}
                          onChange={(val) => updateIdentityReasoningEffort(ident.packageId, val || null)}
                        />
                        {ident.reasoningEffort.selected === null && (
                          <p className="mup-slot-empty-hint">
                            {en ? "Required · Choose a supported reasoning effort." : "必选 · 请选择当前引擎支持的推理强度。"}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {(() => {
                    const pendingParentBinding = initialSelections.identityBindings.find(
                      (b) => b.depMarketId === ident.packageId && b.slot.selected === null,
                    );
                    const matchedUpgrade = upgradeByPkgId.get(ident.packageId);
                    const identPkg = pkgById.get(ident.packageId);
                    const recPerm = identPkg?.identity?.recommendedPermissionMode;
                    const showPermOptIn = recPerm === "edits" || recPerm === "full-access";
                    return (
                      <>
                        {pendingParentBinding && (
                          <p className="mup-quiet-note">
                            {en
                              ? "Only needed if you choose “Install as a new local identity” above; reusing an existing local identity skips these fields."
                              : "若上方「本机生效身份」选择使用本机已有身份，则无需填写此新建配置。"}
                          </p>
                        )}
                        {(matchedUpgrade?.compatibility?.model || matchedUpgrade?.compatibility?.reasoningEffort) && (
                          <div className="mup-compat-stack" aria-label={en ? "Model compatibility check" : "模型与推理强度本地兼容性检查"}>
                            {matchedUpgrade.compatibility.model && (
                              <CompatCheckRow
                                field="model"
                                check={matchedUpgrade.compatibility.model}
                                en={en}
                                disabled={busy}
                                isInstall
                                onOpenGate={navigateToGate}
                              />
                            )}
                            {matchedUpgrade.compatibility.reasoningEffort && (
                              <CompatCheckRow
                                field="reasoningEffort"
                                check={matchedUpgrade.compatibility.reasoningEffort}
                                en={en}
                                disabled={busy}
                                isInstall
                              />
                            )}
                          </div>
                        )}
                        {showPermOptIn && (
                          <label className="mup-check-row">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={Boolean(options.identities?.[ident.packageId]?.applyRecommendedPermission)}
                              onChange={(e) => toggleIdentityPermission(ident.packageId, e.target.checked)}
                            />
                            <span>
                              {en
                                ? `Apply template's recommended permission mode “${recPerm}” (default stays read-only / local default)`
                                : `应用模板建议权限模式「${recPerm}」（默认不提权，仅勾选后生效）`}
                            </span>
                          </label>
                        )}
                      </>
                    );
                  })()}
                </article>
              );
            })}
          </div>
        )}

        {hasDirectSeats && (
          <div className="mup-stack">
            {initialSelections.directSeats.map((seat) => {
              const isSelected = seat.slot.selected !== null;
              const noLocalHarness = seat.matches.length === 0 && seat.alternatives.length === 0;
              return (
                <article
                  key={seat.slot.slotKey}
                  className={`mup-slot-card${isSelected ? " is-filled" : " is-empty"}`}
                >
                  <div className="mup-card-head">
                    <div className="mup-card-title-group">
                      <div className="mup-card-title-row">
                        <h4>{seat.memberName}</h4>
                        <span className="mup-pill">{en ? "Direct-engine seat" : "直绑引擎席位"}</span>
                        <span className="mup-rec-badge">
                          {formatRecommendationTag(seat.slot.recommended.label, en)}
                        </span>
                      </div>
                    </div>
                    <StatusBadge tone={isSelected ? "ok" : "waiting"}>
                      {isSelected ? (en ? "Selected" : "已选定") : (en ? "Unselected" : "未选择")}
                    </StatusBadge>
                  </div>

                  <div className="mup-slot-field">
                    <Select
                      ariaLabel={`${seat.memberName} ${en ? "Local AI engine" : "本机 AI 引擎"}`}
                      disabled={busy || noLocalHarness}
                      value={seat.slot.selected ?? ""}
                      placeholder={
                        noLocalHarness
                          ? en ? "No local AI engine registered" : "本机暂无已登记引擎"
                          : en ? "Select a local AI engine…" : "请选择本机 AI 引擎…"
                      }
                      options={[
                        ...seat.matches.map((h) => ({
                          value: h.id,
                          label: `${h.name} · ${h.id}`,
                          description: en ? "Matches recommended engine" : "匹配推荐引擎",
                        })),
                        ...seat.alternatives.map((h) => ({
                          value: h.id,
                          label: `${h.name} · ${h.id} (${h.targetId})`,
                          description: en ? "Alternative local engine" : "跨引擎改绑",
                        })),
                      ]}
                      onChange={(val) => updateHarnessSlot(seat.key, val)}
                    />
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    );
  };

  const renderUpgradeCard = (item: MarketUpgradeItem) => {
    const badge = upgradeStatusBadge(item.status, en);
    const pkgChoices = options.choices?.[item.packageId];
    const conflicts = item.fields.filter((f) => f.kind === "conflict");
    const driftFields = item.fields.filter((f) => f.kind === "historical-drift");
    const autoFields = item.fields.filter((f) => f.kind === "upstream" || f.kind === "local");
    const isSkipped = item.status === "skipped";
    const isIdentity = item.type === "identity_template";
    const refs = item.references;
    const showReferences = isIdentity && Boolean(refs && refs.available);

    return (
      <article
        key={`${item.packageId}:${item.localId}`}
        className={`mup-card${isSkipped ? " is-skipped" : ""}${conflicts.length > 0 ? " has-conflicts" : ""}`}
      >
        <header className="mup-card-head">
          <div className="mup-card-title-group">
            <div className="mup-card-title-row">
              <h4>{item.name || item.packageId}</h4>
              <span className="mup-pill">{resourceTypeShortLabel(item.type, en)}</span>
            </div>
            <div className="mup-card-meta">
              <code>{item.localId}</code>
              <span className="mup-version-arrow">
                {item.baseVersion ? `v${item.baseVersion} → v${item.targetVersion}` : `v${item.targetVersion}`}
              </span>
              {item.compatibility?.localBindings?.gatewayName && (
                <span className="mup-binding-chip">
                  {en ? "Gateway: " : "网关："}
                  {item.compatibility.localBindings.gatewayName}
                </span>
              )}
              {!item.compatibility?.localBindings?.gatewayName && item.compatibility?.localBindings?.harness && (
                <span className="mup-binding-chip">
                  {en ? "Engine: " : "引擎："}
                  {item.compatibility.localBindings.harness}
                </span>
              )}
            </div>
          </div>
          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
        </header>

        {isIdentity && item.usedBySeats && item.usedBySeats.length > 0 && (
          <div className="mup-seats-row">
            <span className="mup-seats-label">
              {en ? "Shared across template seats:" : "本模板复用此身份的席位："}
            </span>
            {item.usedBySeats.map((seat) => (
              <span key={seat} className="mup-pill">
                {seat}
              </span>
            ))}
          </div>
        )}

        {isSkipped && (
          <div className="mup-callout mup-callout--waiting" role="status">
            <strong>
              {en ? "Upgrade skipped · Keeping current version" : "已跳过本次升级 · 保持当前旧版不变"}
            </strong>
            <p>
              {item.skippedByRejectedDependencies?.length
                ? en
                  ? `You rejected required new dependency: ${item.skippedByRejectedDependencies.map((id) => pkgNameById.get(id) ?? id).join(", ")}. To avoid broken tool references, this resource stays on its current version.`
                  : `你拒绝安装其新增依赖（${item.skippedByRejectedDependencies.map((id) => pkgNameById.get(id) ?? id).join("、")}）。为避免写出缺失工具引用的半残配置，该资源整体保持旧版。`
                : en
                  ? "This resource is skipped in the current plan and stays on its current version."
                  : "当前升级计划已跳过此资源，保持旧版不变。"}
            </p>
          </div>
        )}

        {!isSkipped && isIdentity && (item.compatibility?.model || item.compatibility?.reasoningEffort) && (
          <div className="mup-compat-stack" aria-label={en ? "Model compatibility check" : "模型与推理强度本地兼容性检查"}>
            {item.compatibility.model && (
              <CompatCheckRow
                field="model"
                check={item.compatibility.model}
                en={en}
                disabled={busy}
                isInstall={item.status === "install"}
                onOpenGate={navigateToGate}
                onOpenLocalIdentity={() => navigateToIdentity(item.localId)}
              />
            )}
            {item.compatibility.reasoningEffort && (
              <CompatCheckRow
                field="reasoningEffort"
                check={item.compatibility.reasoningEffort}
                en={en}
                disabled={busy}
                isInstall={item.status === "install"}
                onOpenLocalIdentity={() => navigateToIdentity(item.localId)}
              />
            )}
          </div>
        )}

        {!isSkipped && driftFields.length > 0 && (
          <div className="mup-drift-stack" aria-label={en ? "Historical model drift" : "存量模型漂移提示"}>
            {driftFields.map((field) => {
              const choice = effectiveFieldChoice(field, pkgChoices);
              const switchToUpstream = choice === "use-upstream";
              const fieldTitle = formatFieldPath(field.path, en);
              const localVal = formatFieldValue(field.local, en);
              const upstreamVal = formatFieldValue(field.upstream, en);
              const fieldCompat =
                field.path === "model"
                  ? item.compatibility?.model
                  : field.path === "reasoningEffort"
                    ? item.compatibility?.reasoningEffort
                    : undefined;
              const blockedByCompat = fieldCompat?.status === "unsupported" && fieldCompat.retainedOldValue !== false;
              return (
                <div key={field.id} className="mup-drift-card">
                  <div className="mup-drift-head">
                    <strong>
                      {fieldTitle} · {en ? "Historical drift detected" : "存量漂移"}
                    </strong>
                    <StatusBadge tone={blockedByCompat ? "error" : "waiting"}>
                      {blockedByCompat
                        ? en ? "Unsupported · Kept local" : "不兼容 · 保留旧值"
                        : switchToUpstream
                          ? en ? "Switching to recommended" : "将切至推荐值"
                          : en ? "Keeping local (default)" : "默认保留本机值"}
                    </StatusBadge>
                  </div>
                  <p className="mup-drift-text">
                    {blockedByCompat
                      ? en
                        ? `Current binding does not support upstream “${upstreamVal}”; retaining local “${localVal}”.`
                        : `当前绑定不支持上游推荐值「${upstreamVal}」，仍保留本机旧值「${localVal}」。`
                      : en
                        ? `Local copy uses “${localVal}”, while upstream recommends “${upstreamVal}” (baseline already reached the recommended value). Kept local by default.`
                        : `本机当前使用「${localVal}」，上游推荐「${upstreamVal}」（基线已推进至推荐值，默认保守保留本机值）。`}
                  </p>
                  <label className="mup-check-row">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={switchToUpstream}
                      onChange={(e) => setFieldChoice(item.packageId, field.id, e.target.checked ? "use-upstream" : null)}
                    />
                    <span>
                      {en
                        ? `Switch ${fieldTitle} to upstream “${upstreamVal}” (runs local compatibility check)`
                        : `勾选切换到上游推荐${fieldTitle}「${upstreamVal}」（将同步执行本地兼容性检查）`}
                    </span>
                  </label>
                </div>
              );
            })}
          </div>
        )}

        {showReferences && refs && (
          <div className="mup-refs-box" aria-label={en ? "Also used by" : "还有谁在用"}>
            {refs.items.length > 0 ? (
              <>
                <div className="mup-refs-head">
                  <strong>{en ? "Also used by (global identity impact)" : "还有谁在用（全局复用影响面）"}</strong>
                  <span className="mup-num">{refs.items.length}</span>
                </div>
                <ul className="mup-refs-list">
                  {refs.items.map((ref, idx) => (
                    <li key={`${ref.kind}:${ref.label}:${ref.seatName ?? idx}`}>
                      <span className="mup-pill">{referenceKindLabel(ref.kind, en)}</span>
                      <span className="mup-ref-label">{ref.label}</span>
                      {ref.seatName && <small className="mup-ref-seat">· {ref.seatName}</small>}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="mup-refs-empty">
                {en ? "Not referenced by any other group or secretary." : "暂未被其他项目组或秘书引用。"}
              </p>
            )}
          </div>
        )}

        {!isSkipped && conflicts.length > 0 && (
          <div className="mup-conflicts-stack" aria-label={en ? "Field conflicts" : "字段冲突"}>
            {conflicts.map((field) => {
              const chosen = effectiveFieldChoice(field, pkgChoices);
              const label = formatFieldPath(field.path, en);
              return (
                <div key={field.id} className={`mup-field-card mup-field-card--conflict${chosen ? " is-resolved" : ""}`}>
                  <div className="mup-field-head">
                    <div className="mup-field-name">
                      <strong>{label}</strong>
                      <code>{field.path}</code>
                    </div>
                    <StatusBadge tone={chosen ? "ok" : "waiting"}>
                      {chosen === "keep-local"
                        ? en ? "Keep local" : "保留本机"
                        : chosen === "use-upstream"
                          ? en ? "Use upstream" : "采纳远端"
                          : en ? "Action required" : "待选择"}
                    </StatusBadge>
                  </div>
                  <FieldDiffGrid field={field} en={en} />
                  <div className="mup-choice-pair" role="group" aria-label={en ? `Resolve ${label}` : `处理冲突字段 ${label}`}>
                    <button
                      type="button"
                      className={`mup-choice-btn${chosen === "keep-local" ? " is-selected" : ""}`}
                      aria-pressed={chosen === "keep-local"}
                      disabled={busy}
                      onClick={() => setFieldChoice(item.packageId, field.id, "keep-local")}
                    >
                      <strong>{en ? "Keep local" : "保留本机"}</strong>
                      <span>{en ? "Keep your local edits on this field" : "保留本机当前的修改内容"}</span>
                    </button>
                    <button
                      type="button"
                      className={`mup-choice-btn${chosen === "use-upstream" ? " is-selected" : ""}`}
                      aria-pressed={chosen === "use-upstream"}
                      disabled={busy}
                      onClick={() => setFieldChoice(item.packageId, field.id, "use-upstream")}
                    >
                      <strong>{en ? "Use upstream" : "采纳远端"}</strong>
                      <span>{en ? "Adopt the new upstream value" : "应用上游新版该字段内容"}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {!isSkipped && autoFields.length > 0 && (
          <details className="mup-auto-disclosure">
            <summary>
              {item.status === "install"
                ? en
                  ? `View ${autoFields.length} initial field(s) to be written`
                  : `查看 ${autoFields.length} 项将写入的初始字段`
                : en
                  ? `View ${autoFields.length} auto-merged field change(s)`
                  : `查看 ${autoFields.length} 项自动合并字段（上游更新 / 本机保留明细）`}
            </summary>
            <div className="mup-auto-list">
              {autoFields.map((field) => {
                const chosen = effectiveFieldChoice(field, pkgChoices);
                const label = formatFieldPath(field.path, en);
                const fieldCompat =
                  field.path === "model"
                    ? item.compatibility?.model
                    : field.path === "reasoningEffort"
                      ? item.compatibility?.reasoningEffort
                      : undefined;
                const blockedByCompat =
                  item.status !== "install" && fieldCompat?.status === "unsupported" && fieldCompat.retainedOldValue !== false;
                return (
                  <div key={field.id} className="mup-field-card mup-field-card--auto">
                    <div className="mup-field-head">
                      <div className="mup-field-name">
                        <strong>{label}</strong>
                        <code>{field.path}</code>
                      </div>
                      <StatusBadge tone={blockedByCompat ? "error" : chosen === "use-upstream" ? "working" : "idle"}>
                        {item.status === "install"
                          ? en ? "Initial" : "初始写入"
                          : blockedByCompat
                            ? en ? "Unsupported · Kept local" : "不兼容 · 保留旧值"
                            : chosen === "use-upstream"
                              ? en ? "Auto: upstream" : "将采用远端"
                              : en ? "Auto: local" : "将保留本机"}
                      </StatusBadge>
                    </div>
                    <FieldDiffGrid field={field} en={en} showBase={field.base !== undefined} />
                    {item.status !== "install" && (
                      <div className="mup-inline-toggle" role="group" aria-label={label}>
                        <button
                          type="button"
                          className={`mup-mini-choice${chosen === "keep-local" || blockedByCompat ? " is-selected" : ""}`}
                          aria-pressed={chosen === "keep-local" || blockedByCompat}
                          disabled={busy}
                          onClick={() => setFieldChoice(item.packageId, field.id, "keep-local")}
                        >
                          {en ? "Keep local" : "保留本机"}
                        </button>
                        <button
                          type="button"
                          className={`mup-mini-choice${chosen === "use-upstream" && !blockedByCompat ? " is-selected" : ""}`}
                          aria-pressed={chosen === "use-upstream" && !blockedByCompat}
                          disabled={busy || blockedByCompat}
                          onClick={() => setFieldChoice(item.packageId, field.id, "use-upstream")}
                        >
                          {en ? "Use upstream" : "采纳远端"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </details>
        )}

        {!isSkipped && item.fields.length === 0 && item.status !== "install" && (
          <p className="mup-quiet-note">
            {item.status === "up-to-date"
              ? en ? "Already matches the target release." : "当前副本与目标版本一致，无需写入。"
              : en ? "No field diffs; confirming advances the local baseline." : "无字段内容差异，确认后直接推进封存基线。"}
          </p>
        )}
      </article>
    );
  };

  const renderDependencyRow = (dep: MarketDependencyChange) => {
    const rejected = Boolean(dep.rejected || options.rejectDependencies?.includes(dep.packageId));
    const badge = dependencyKindBadge(dep, rejected, en);
    const parentLabels = dep.parentPackageIds.map((id) => pkgNameById.get(id) ?? id);
    return (
      <li key={`${dep.kind}:${dep.packageId}`} className={`mup-dep-row${rejected ? " is-rejected" : ""}`}>
        <div className="mup-dep-head">
          <div className="mup-dep-title">
            <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            <strong>{dep.name || dep.packageId}</strong>
            <span className="mup-pill">{resourceTypeShortLabel(dep.resourceType, en)}</span>
            {dep.localId && <code>{dep.localId}</code>}
          </div>
          <span className="mup-version-arrow">
            {dep.kind === "upgraded" && dep.fromVersion && dep.toVersion
              ? `v${dep.fromVersion} → v${dep.toVersion}`
              : dep.toVersion
                ? `v${dep.toVersion}`
                : dep.fromVersion
                  ? `v${dep.fromVersion}`
                  : null}
          </span>
        </div>

        {parentLabels.length > 0 && (
          <p className="mup-dep-meta">
            {en ? `Referenced by: ${parentLabels.join(", ")}` : `关联上层资源：${parentLabels.join("、")}`}
          </p>
        )}

        {dep.kind === "removed-reference" && (
          <p className="mup-dep-note">
            {dep.note ||
              (en
                ? "Removes only the reference from the parent resource. Your locally installed Skill/MCP/plugin will NOT be uninstalled."
                : "仅从上层身份或模板中移除引用，绝不会自动卸载本机已安装的 Skill / MCP / 插件。")}
          </p>
        )}

        {dep.kind === "added" && (
          <div className="mup-dep-control">
            {dep.rejectable ? (
              <label className="mup-check-row">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={!rejected}
                  onChange={(e) => toggleRejectDependency(dep.packageId, !e.target.checked)}
                />
                <span>
                  {rejected
                    ? en
                      ? "Rejected — dependent resource(s) will be skipped and remain on their previous version"
                      : "已拒绝安装此新增依赖（取消勾选）—— 依赖它的资源将整体跳过并保持旧版"
                    : en
                      ? "Install this newly added dependency (uncheck to reject & keep parent on old version)"
                      : "同意安装此新增依赖（取消勾选可拒绝，依赖它的上层资源将整体跳过保持旧版）"}
                </span>
              </label>
            ) : null}
            {dep.requiresLocalConfirm && !rejected && (
              <p className="mup-dep-note">
                {en
                  ? "Follows the owner plugin's standard local installation confirmation when applied."
                  : "确认后将按对应负责插件的标准安装确认流程执行。"}
              </p>
            )}
          </div>
        )}
      </li>
    );
  };

  if (phase === "succeeded" || phase === "failed") {
    const succeeded = phase === "succeeded";
    const resultTargetPkg = executionResult && executionResult.ok ? executionResult.target : preview?.target;
    const resultLocalId = localId ?? resultTargetPkg?.targets[0]?.id ?? options.localIds?.[pin.id];
    return (
      <section className="market-inspector mup-root" aria-label={en ? "Execution result" : "执行结果"}>
        <div className="mup-shell">
          <header className="mup-header">
            <div className="mup-header-top">
              <StatusBadge tone={succeeded ? "ok" : "error"}>
                {succeeded
                  ? isInitialInstall
                    ? en ? "Installed" : "安装完成"
                    : en ? "Upgrade complete" : "升级完成"
                  : en ? "Stopped on error" : "失败已停止"}
              </StatusBadge>
              <span className="mup-version-arrow">
                {baseVersion ? `v${baseVersion} → v${pin.version}` : `v${pin.version}`}
              </span>
            </div>
            <h2>{targetName}</h2>
          </header>

          {succeeded ? (
            <div className="mup-callout mup-callout--ok" role="status">
              <strong>
                {isInitialInstall
                  ? en ? "Installed according to your explicit selections." : "已按你的显式选择完成安装并记录基线。"
                  : en ? "All selected resources updated and baselines advanced." : "所选资源已按依赖顺序落盘并推进各自基线。"}
              </strong>
              <p>
                {en
                  ? "Your local Harness, gateway bindings, credentials, and private tags were preserved."
                  : "本机 Harness、模型网关绑定、账号凭据与「我的标签」均已保留。"}
              </p>
            </div>
          ) : (
            <div className="mup-callout mup-callout--error" role="alert">
              <strong>
                {en
                  ? "Execution stopped immediately when an item failed."
                  : "写入中途出错，已立即停止后续步骤（不做回滚）。"}
              </strong>
              {executionError && <p>{executionError}</p>}
              <p>
                {en
                  ? "Items that succeeded already advanced their baselines and will be skipped automatically when you retry."
                  : "已成功项已推进各自基线，排障后点击「一键重试收敛」会自动跳过已完成项并继续完成剩余资源。"}
              </p>
            </div>
          )}

          <div className="mup-result-stack">
            <StepResultList
              title={en ? "Succeeded (baseline advanced)" : "已完成（已推进基线）"}
              tone="ok"
              items={resultGroups.succeeded}
              en={en}
            />
            {resultGroups.failed && (
              <StepResultList
                title={en ? "Failed (stopped here)" : "失败项（已在此停止）"}
                tone="error"
                items={[resultGroups.failed]}
                en={en}
              />
            )}
            <StepResultList
              title={en ? "Not run / Skipped" : "未执行 / 已跳过"}
              tone="idle"
              items={resultGroups.skipped}
              en={en}
            />
          </div>

          <div className="mup-result-actions">
            {!succeeded && (
              <>
                <Button variant="primary" disabled={busy} onClick={() => void handleOneClickRetry()}>
                  {en ? "Retry remaining updates" : "一键重试收敛"}
                </Button>
                <Button
                  variant="quiet"
                  disabled={busy}
                  onClick={() => {
                    setPhase("preview");
                    setAttempt((v) => v + 1);
                  }}
                >
                  {en ? "Back to preview" : "返回重新预览"}
                </Button>
              </>
            )}
            {succeeded && targetType === "group_template" && resultLocalId && bridge && (
              <Button
                variant="primary"
                onClick={() => {
                  const firstTask = `各位好，我们先做一次快速开场对齐：请各自简要说明你在「${targetName}」中的分工边界，并由负责人给出首轮推进步骤。`;
                  void bridge
                    .invoke("shell.navigate", {
                      pageId: "written-templates",
                      section: "templates",
                      tab: "mine",
                      itemId: resultLocalId,
                      action: "instantiate-template",
                      firstTask,
                    })
                    .catch(() => undefined);
                }}
              >
                {en ? "Create group & try it" : "去创建项目组并试用"}
              </Button>
            )}
            {succeeded && targetType === "secretary_template" && resultLocalId && bridge && (
              <Button
                variant="primary"
                onClick={() => {
                  const firstTask = `你好，请先简要介绍你的岗位职责与协作方式，然后帮我梳理今天最重要的 3 件事并给出执行建议。（${targetName}首条任务）`;
                  void bridge
                    .invoke("shell.navigate", {
                      pageId: "written-chat",
                      section: "chat",
                      secretaryId: resultLocalId,
                      action: "enable-and-chat",
                      firstTask,
                    })
                    .catch(() => undefined);
                }}
              >
                {en ? "Enable & send first task" : "去启用并发送首条任务"}
              </Button>
            )}
            {succeeded && targetType === "identity_template" && resultLocalId && (
              <Button variant="quiet" onClick={() => navigateToIdentity(resultLocalId)}>
                {en ? "View local identity" : "去本地查看身份"}
              </Button>
            )}
            {succeeded && assessmentType && (
              <Button variant="quiet" onClick={() => openEvaluation("run")}>
                {en ? "Run evaluation" : "运行情景评测"}
              </Button>
            )}
            {succeeded && onApplied ? (
              <Button variant={targetType === "group_template" || targetType === "secretary_template" ? "quiet" : "primary"} onClick={onApplied}>
                {en ? "Done" : "完成并返回"}
              </Button>
            ) : onClose ? (
              <Button variant={succeeded ? "primary" : "quiet"} onClick={onClose}>
                {backText}
              </Button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  const requiresWorkspace = Boolean(preview?.packages.some((p) => p.requiresWorkspace));
  const legacyHarnesses = preview && !hasExplicitSlots ? preview.harnesses : [];
  const hasRecommendedGovernance = Boolean(
    !baseVersion && preview?.target.type === "secretary_template" && preview.target.secretarySource?.recommendedGovernance,
  );
  const hasSetupBlock =
    requiresWorkspace ||
    hasRecommendedGovernance ||
    legacyHarnesses.length > 0 ||
    Boolean(preview && preview.reviews.length > 0);

  const confirmLabel = !summary.hasAnyChange
    ? en ? "No pending changes" : "无待写入变更"
    : isInitialInstall
      ? en ? "Confirm installation" : "确认安装"
      : summary.depsRejected > 0
        ? en ? "Confirm upgrade (skip rejected deps)" : "确认应用升级（跳过已拒依赖）"
        : en ? "Confirm & apply upgrade" : "确认应用升级";

  const versionChoices = versions?.filter((r) => r.id === pin.id) ?? [];
  const selectedVersionIdx = versionChoices.findIndex(
    (r) => r.version === pin.version && r.commit_sha === pin.commit,
  );

  return (
    <section
      className="market-inspector mup-root"
      aria-label={isInitialInstall ? (en ? "One-page install preview" : "一页式安装预览") : (en ? "One-page upgrade preview" : "一页式升级预览")}
    >
      <div className="mup-shell">
        <header className="mup-header">
          <div className="mup-header-top">
            {onClose && (
              <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>
                ← {backText}
              </Button>
            )}
            <div className="mup-header-badges">
              {hasExplicitSlots && (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={busy || loadingPreview}
                  onClick={handleFillRecommended}
                >
                  {en ? "Fill with template recommendations" : "按模板推荐填入"}
                </Button>
              )}
              {targetType && <StatusBadge tone="idle">{resourceTypeShortLabel(targetType, en)}</StatusBadge>}
              <StatusBadge tone="info">
                {en ? "Zero disk writes before confirm" : "确认前零落盘"}
              </StatusBadge>
            </div>
          </div>

          <div className="mup-header-title">
            <h2>{targetName}</h2>
            <div className="mup-card-meta">
              {(localId || options.localIds?.[pin.id]) && <code>{options.localIds?.[pin.id] ?? localId}</code>}
              <span className="mup-version-arrow">
                {baseVersion ? `v${baseVersion} → v${pin.version}` : `v${pin.version}`}
              </span>
              {loadingPreview && (
                <span className="mup-refreshing" role="status">
                  {en ? "Recalculating preview…" : "正在计算预览与兼容性…"}
                </span>
              )}
            </div>
          </div>

          {onSelectVersion && versionChoices.length > 1 && (
            <div className="mup-version-picker">
              <span className="sp-field-label">{en ? "Release version" : "选择版本"}</span>
              <PaperSelect
                label={en ? "Release version" : "选择版本"}
                hideLabel
                block
                allowEmpty={false}
                disabled={busy}
                values={selectedVersionIdx >= 0 ? [String(selectedVersionIdx)] : []}
                options={versionChoices.map((r, index) => ({
                  value: String(index),
                  label: `v${r.version} · ${r.commit_sha.slice(0, 10)}`,
                }))}
                onChange={(next) => {
                  const idx = Number(next[0]);
                  const picked = versionChoices[idx];
                  if (picked) {
                    cancelPendingRecommend();
                    onSelectVersion(marketPin(picked));
                  }
                }}
              />
            </div>
          )}

          {recommendNotice && (
            <p className="mup-recommend-notice" role="status">
              {recommendNotice}
            </p>
          )}

          {(targetType === "group_template" || targetType === "secretary_template") && (
            <p className="mup-scope-note">
              {targetType === "group_template"
                ? en
                  ? "Updates only this local group template and its deduplicated identities. Existing project groups are never modified."
                  : "仅作用于本机项目组模板与去重后的底层身份，绝不会修改已创建的项目组。"
                : en
                  ? "Updates only template fields while preserving local memory, governance permissions, and session history."
                  : "仅作用于模板字段，严格保留本机记忆（MEMORY.md）、治理权限与会话历史。"}
            </p>
          )}

          {preview && (
            <div className="mup-summary-strip" aria-label={en ? "Plan summary" : "预览概览"}>
              {summary.explicitTotal > 0 && (
                <span className={`mup-metric${summary.explicitMissing > 0 ? " mup-metric--warn" : " mup-metric--ok"}`}>
                  <strong>
                    {summary.explicitFilled}/{summary.explicitTotal}
                  </strong>{" "}
                  {en ? "required selections" : "项必选已填"}
                </span>
              )}
              {summary.identityCount > 0 && (
                <span className="mup-metric">
                  <strong>{summary.identityCount}</strong>{" "}
                  {en ? (summary.identityCount === 1 ? "identity" : "identities") : "个去重身份"}
                </span>
              )}
              {summary.conflictsTotal > 0 && (
                <span className={`mup-metric${summary.conflictsUnresolved > 0 ? " mup-metric--warn" : " mup-metric--ok"}`}>
                  <strong>
                    {summary.conflictsTotal - summary.conflictsUnresolved}/{summary.conflictsTotal}
                  </strong>{" "}
                  {en ? "conflicts resolved" : "项冲突已选"}
                </span>
              )}
              {summary.driftTotal > 0 && (
                <span className="mup-metric mup-metric--warn">
                  <strong>{summary.driftTotal}</strong>{" "}
                  {en ? "historical drift" : "项存量漂移"}
                </span>
              )}
              {summary.compatUnsupported > 0 && (
                <span className="mup-metric mup-metric--error">
                  <strong>{summary.compatUnsupported}</strong>{" "}
                  {isInitialInstall
                    ? en ? "incompatible model" : "项模型不兼容"
                    : en ? "kept old model" : "项模型不兼容已保旧值"}
                </span>
              )}
              {summary.compatUnknown > 0 && (
                <span className="mup-metric mup-metric--warn">
                  <strong>{summary.compatUnknown}</strong>{" "}
                  {en ? "unverified model" : "项模型无法本地确认"}
                </span>
              )}
              {(summary.depsAdded > 0 || summary.depsUpgraded > 0 || summary.depsRemoved > 0) && (
                <span className="mup-metric">
                  <strong>{summary.depsAdded + summary.depsUpgraded + summary.depsRemoved}</strong>{" "}
                  {en ? "dependency changes" : "项依赖变化"}
                </span>
              )}
              {visibleCollisions.length > 0 && (
                <span className={`mup-metric${summary.collisionsUnresolved > 0 ? " mup-metric--warn" : " mup-metric--ok"}`}>
                  <strong>{visibleCollisions.length}</strong>{" "}
                  {en ? "name collision(s)" : "项自建撞名"}
                </span>
              )}
            </div>
          )}
        </header>

        {(() => {
          const isolated = (preview?.packages ?? []).filter((pkg) => pkg.browserProfile?.status === "auto-isolated");
          if (isolated.length === 0) return null;
          return (
            <section className="mup-callout mup-callout--waiting" role="status" aria-label={en ? "Isolated browser profile notice" : "旧浏览器资料自动隔离提示"}>
              <strong>
                {en
                  ? "Existing browser profile kept — installing under a new local ID"
                  : "本机残留旧浏览器资料，本次已改用新本机 ID 隔离安装"}
              </strong>
              <ul className="mup-issue-list">
                {isolated.map((pkg) => {
                  const bp = pkg.browserProfile!;
                  const oldId = bp.collidedLocalId ?? bp.localId;
                  return (
                    <li key={`${pkg.id}:${bp.localId}`}>
                      {en
                        ? `Identity “${pkg.name}”: found leftover browsers/${oldId}; using new local ID “${bp.localId}” instead. Your previous browser profile is kept untouched.`
                        : `身份「${pkg.name}」：检测到本机残留目录 browsers/${oldId}，本次改用新本机 ID「${bp.localId}」安装；旧浏览器资料保留不删。`}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })()}

        {phase === "applying" && (
          <div className="mup-callout mup-callout--working" role="status">
            <strong>{en ? "Applying in dependency order…" : "正在按依赖拓扑顺序逐项写入并推进基线…"}</strong>
            <p>
              {en
                ? "Please wait until writing finishes. Each resource advances its own baseline as soon as it succeeds."
                : "请稍候；每个资源落盘成功后会立即推进各自基线，若遇错将立即停止以便重试收敛。"}
            </p>
          </div>
        )}

        {previewError && (
          <div className="mup-callout mup-callout--error" role="alert">
            <strong>{en ? "Could not compute preview" : "预览计算失败"}</strong>
            <p>{previewError}</p>
            <div className="mup-inline-actions">
              <Button size="small" disabled={busy} onClick={() => setAttempt((v) => v + 1)}>
                {en ? "Retry preview" : "重新预览"}
              </Button>
            </div>
          </div>
        )}

        {!preview && !previewError && (
          <div className="mup-loading-box" role="status">
            {en
              ? "Computing configuration slots, three-way merge, dependency changes, and local model compatibility…"
              : "正在一次性计算显式选项、三方合并、依赖变化与本地模型兼容性…"}
          </div>
        )}

        {preview && (
          <fieldset className="mup-sections" disabled={busy}>
            <legend className="market-sr">{en ? "One-page plan options" : "一页式安装与升级选项"}</legend>

            {installedCopies.length > 0 && !localId && (
              <section className="mup-installed-strip" aria-label={en ? "Installed locally" : "已安装在本机"}>
                <div className="mup-section-head">
                  <h3>{en ? "Installed on this machine" : "已安装在本机"}</h3>
                  {!hasExplicitSlots ? (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={busy}
                      onClick={() => {
                        const slug = pin.id.includes("/") ? pin.id.slice(pin.id.indexOf("/") + 1) : pin.id;
                        const nextId = nextSeparateLocalId(
                          installedCopies.map((c) => c.localId),
                          slug,
                        );
                        cancelPendingRecommend();
                        setOptions(cleanInstallOptions({ localIds: { [pin.id]: nextId } }));
                      }}
                    >
                      {en ? "Install another copy" : "另装新副本"}
                    </Button>
                  ) : options.localIds?.[pin.id] && !installedCopies.some((c) => c.localId === options.localIds?.[pin.id]) ? (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={busy}
                      onClick={() => {
                        cancelPendingRecommend();
                        setOptions({});
                      }}
                    >
                      {en ? "Back to existing copy" : "切回已有副本"}
                    </Button>
                  ) : null}
                </div>
                <ul className="mup-installed-list">
                  {installedCopies.map((copy) => {
                    const isConfirming = confirmUninstallId === copy.localId;
                    const isSelectedCopy = (options.localIds?.[pin.id] ?? installedCopies[0]?.localId) === copy.localId;
                    return (
                      <li key={copy.localId} className="mup-installed-item">
                        <div className="mup-installed-info">
                          <code>{copy.localId}</code>
                          <span className="mup-version-arrow">v{copy.version}</span>
                        </div>
                        <div className="mup-installed-btns">
                          {installedCopies.length > 1 && !isSelectedCopy && (
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={busy}
                              onClick={() => {
                                cancelPendingRecommend();
                                setOptions(cleanInstallOptions({ localIds: { [pin.id]: copy.localId } }));
                              }}
                            >
                              {en ? "Select copy" : "选择此副本"}
                            </Button>
                          )}
                          {copy.kind === "identity" && (
                            <Button size="small" variant="quiet" disabled={busy} onClick={() => navigateToIdentity(copy.localId)}>
                              {en ? "View local" : "去本地查看"}
                            </Button>
                          )}
                          {onOpenPublishForCopy && (
                            <Button size="small" variant="quiet" disabled={busy} onClick={() => onOpenPublishForCopy(copy.publishMode, copy.localId)}>
                              {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                            </Button>
                          )}
                          {copy.kind === "identity" && bridge && !isConfirming && (
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={busy}
                              onClick={() => {
                                setRemoveBrowsers(false);
                                setConfirmUninstallId(copy.localId);
                              }}
                            >
                              {en ? "Uninstall" : "卸载"}
                            </Button>
                          )}
                        </div>
                        {isConfirming && (
                          <div className="market-uninstall-confirm" role="alert">
                            <label className="market-check">
                              <input
                                type="checkbox"
                                checked={removeBrowsers}
                                disabled={busy}
                                onChange={(e) => setRemoveBrowsers(e.target.checked)}
                              />
                              <span>
                                {en
                                  ? "Also delete isolated browser profile (kept locally by default)"
                                  : "同时删除独立浏览器资料（默认保留本机资料目录）"}
                              </span>
                            </label>
                            <div className="market-installed-actions">
                              <Button size="small" variant="danger" busy={uninstalling} onClick={() => void handleUninstallIdentity(copy.localId)}>
                                {en ? "Confirm uninstall" : "确认卸载"}
                              </Button>
                              <Button size="small" variant="quiet" disabled={busy} onClick={() => setConfirmUninstallId(null)}>
                                {en ? "Cancel" : "取消"}
                              </Button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <BlueprintDisclosure preview={preview} en={en} />

            {assessmentType && !localId && (
              <div className="mup-eval-bar">
                <span>
                  {en
                    ? "Run or import a local scenario evaluation for this template."
                    : "可先在本机隔离试岗评测此模板，再决定是否安装或提交报告。"}
                </span>
                <div className="mup-inline-actions">
                  <Button size="small" variant="quiet" disabled={busy} onClick={() => openEvaluation("run")}>
                    {en ? "Start evaluation" : "开始情景评测"}
                  </Button>
                  <Button size="small" variant="quiet" disabled={busy} onClick={() => openEvaluation("import")}>
                    {en ? "Submit existing eval" : "提交已有评测"}
                  </Button>
                </div>
              </div>
            )}

            {preview.initialSelections && renderInitialSelections(preview.initialSelections)}

            {visibleCollisions.length > 0 && (
              <section className="mup-section" aria-label={en ? "Name collisions" : "同名自建资源处理"}>
                <div className="mup-section-head">
                  <h3>{en ? "Local name collision · Never overwrite" : "发现同名自建资源（绝不覆盖）"}</h3>
                  <StatusBadge tone={summary.collisionsUnresolved > 0 ? "waiting" : "ok"}>
                    {summary.collisionsUnresolved > 0
                      ? en ? `${summary.collisionsUnresolved} pending` : `${summary.collisionsUnresolved} 项待选`
                      : en ? "Chosen" : "已选定"}
                  </StatusBadge>
                </div>
                <div className="mup-stack">
                  {visibleCollisions.map((col) => (
                    <article key={col.packageId} className="mup-collision-card">
                      <div className="mup-card-head">
                        <div className="mup-card-title-group">
                          <h4>{col.name}</h4>
                          <p className="mup-quiet-note">
                            {en
                              ? `A user-created local resource “${col.originalLocalId}” already exists. Choose to reuse it or install a separate copy (your local resource will never be overwritten):`
                              : `本机已存在同名自建资源「${col.originalLocalId}」。为防止误覆写，请二选一（绝不覆盖你的自建资源）：`}
                          </p>
                        </div>
                        <StatusBadge tone={col.unresolved ? "waiting" : "ok"}>
                          {col.activeMode === "keep-existing"
                            ? en ? "Reuse local" : "复用本机已有"
                            : col.activeMode === "new-copy"
                              ? en ? `Separate (${col.activeLocalId})` : `另装 (${col.activeLocalId})`
                              : en ? "Choose one" : "待二选一"}
                        </StatusBadge>
                      </div>
                      <div className="mup-choice-pair" role="group" aria-label={col.name}>
                        {col.canKeepExisting && (
                          <button
                            type="button"
                            className={`mup-choice-btn${col.activeMode === "keep-existing" ? " is-selected" : ""}`}
                            aria-pressed={col.activeMode === "keep-existing"}
                            disabled={busy}
                            onClick={() => chooseCollisionKeepExisting(col.packageId)}
                          >
                            <strong>{en ? "Use my existing local resource" : "用我本机已有的"}</strong>
                            <span>
                              {en
                                ? `Keep “${col.originalLocalId}” untouched and bind references to it`
                                : `不改动「${col.originalLocalId}」，上层引用自动改绑到该本机资源`}
                            </span>
                          </button>
                        )}
                        {col.suggestedLocalId && (
                          <button
                            type="button"
                            className={`mup-choice-btn${col.activeMode === "new-copy" ? " is-selected" : ""}`}
                            aria-pressed={col.activeMode === "new-copy"}
                            disabled={busy}
                            onClick={() => chooseCollisionNewCopy(col.packageId, col.suggestedLocalId!)}
                          >
                            <strong>
                              {en
                                ? `Install a separate copy (${col.suggestedLocalId})`
                                : `另装一份（${col.suggestedLocalId}）`}
                            </strong>
                            <span>
                              {en
                                ? `Install alongside as “${col.suggestedLocalId}” and rewrite parent references`
                                : `以新 ID「${col.suggestedLocalId}」独立安装，并自动改写上层模板引用`}
                            </span>
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            )}

            {preview.dependencies && preview.dependencies.length > 0 && (
              <section className="mup-section" aria-label={en ? "Dependency changes" : "依赖变化"}>
                <div className="mup-section-head">
                  <h3>{en ? "Dependency changes" : "依赖变化"}</h3>
                  <span className="mup-num">{preview.dependencies.length}</span>
                </div>
                <ul className="mup-dep-list">{preview.dependencies.map(renderDependencyRow)}</ul>
              </section>
            )}

            {standaloneIdentities.length > 0 && (
              <section className="mup-section" aria-label={en ? "Deduplicated identities" : "去重身份与模型兼容性"}>
                <div className="mup-section-head">
                  <h3>{en ? "Deduplicated identities & model check" : "去重身份与模型兼容性"}</h3>
                  <span className="mup-num">{standaloneIdentities.length}</span>
                </div>
                <div className="mup-stack">{standaloneIdentities.map(renderUpgradeCard)}</div>
              </section>
            )}

            {others.length > 0 && (
              <section className="mup-section" aria-label={en ? "Template & tool updates" : "资源与工具更新"}>
                <div className="mup-section-head">
                  <h3>
                    {identities.length > 0
                      ? en ? "Templates & tools" : "模板与工具更新"
                      : en ? "Resource changes" : "更新明细"}
                  </h3>
                  <span className="mup-num">{others.length}</span>
                </div>
                <div className="mup-stack">{others.map(renderUpgradeCard)}</div>
              </section>
            )}

            {!hasExplicitSlots && standaloneIdentities.length === 0 && others.length === 0 && visibleCollisions.length === 0 && (
              <section className="mup-section" aria-label={en ? "Resource summary" : "资源状态"}>
                <div className="mup-card">
                  <p className="mup-quiet-note">
                    {summary.hasAnyChange
                      ? en
                        ? "Ready to apply updates and advance local baselines."
                        : "已准备就绪，确认后将按依赖顺序写入并推进基线。"
                      : en
                        ? "All local copies already match the selected release."
                        : "所有本机副本均已与目标版本一致，无需写入。"}
                  </p>
                </div>
              </section>
            )}

            {hasSetupBlock && (
              <section className="mup-section" aria-label={en ? "Additional local options" : "附加本机配置与复核"}>
                <div className="mup-section-head">
                  <h3>{en ? "Additional local setup & review" : "附加本机配置与复核"}</h3>
                </div>
                <div className="mup-card">
                  {requiresWorkspace && (
                    <DirectoryPickerField
                      title={en ? "Local working folder" : "本机工作目录"}
                      value={options.workspace ?? preview.effectiveOptions?.workspace ?? ""}
                      onChange={(workspace) => {
                        cancelPendingRecommend();
                        setOptions((prev) => cleanInstallOptions({ ...prev, workspace }));
                      }}
                    />
                  )}
                  {hasRecommendedGovernance && (
                    <label className="mup-check-row">
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={Boolean(options.secretaries?.[pin.id]?.applyRecommendedGovernance)}
                        onChange={(e) => toggleSecretaryGovernance(pin.id, e.target.checked)}
                      />
                      <span>
                        {en
                          ? "Apply template's recommended secretary governance settings (opt-in)"
                          : "应用模板推荐的秘书治理配置（默认关闭，勾选后生效）"}
                      </span>
                    </label>
                  )}
                  {legacyHarnesses.map((h) => {
                    const selectedVal = options.harnesses?.[h.key] ?? h.harnessId ?? "";
                    const ownerName = pkgNameById.get(h.packageId) ?? h.packageId;
                    const noHarness = h.matches.length === 0 && h.alternatives.length === 0;
                    return (
                      <div key={h.key} className="sp-field">
                        <span className="sp-field-label">
                          {ownerName} · {en ? "Recommended engine" : "推荐引擎"} <code>{h.targetId}</code>
                        </span>
                        <Select
                          ariaLabel={`${ownerName} ${h.targetId}`}
                          disabled={busy || noHarness}
                          value={selectedVal}
                          placeholder={
                            h.matches.length
                              ? en ? "Choose local engine…" : "选择本机引擎…"
                              : h.alternatives.length
                                ? en ? "Choose an alternative engine…" : "选择本机已有引擎改绑…"
                                : en ? "No local engine registered" : "本机暂无已登记引擎"
                          }
                          options={[
                            ...h.matches.map((v) => ({
                              value: v.id,
                              label: `${v.name} · ${v.id}`,
                              description: en ? "Matches recommended engine" : "匹配推荐引擎",
                            })),
                            ...h.alternatives.map((v) => ({
                              value: v.id,
                              label: `${v.name} · ${v.id} · ${v.targetId}`,
                              description: en ? "Cross-engine binding" : "跨引擎改绑",
                            })),
                          ]}
                          onChange={(value) => updateHarnessSlot(h.key, value)}
                        />
                      </div>
                    );
                  })}
                  {preview.reviews.map((r) => {
                    const checked = Boolean(
                      options.confirmations?.includes(r.confirmationId) || (previewCurrent && r.confirmed),
                    );
                    const reused = previewCurrent && r.confirmed && !options.confirmations?.includes(r.confirmationId);
                    const ownerName = pkgNameById.get(r.packageId);
                    return (
                      <label className="mup-check-row" key={r.confirmationId}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy || reused}
                          onChange={() => toggleConfirmation(r.confirmationId)}
                        />
                        <span>
                          {r.label} · {r.value}
                          {ownerName ? ` (${ownerName})` : ""}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </section>
            )}

            {unrenderedIssues.length > 0 && (
              <section className="mup-callout mup-callout--waiting" role="alert" aria-label={en ? "Prerequisite issues" : "确认前需处理"}>
                <strong>{en ? "Required before applying" : "确认前需处理"}</strong>
                <ul className="mup-issue-list">
                  {unrenderedIssues.map((issue, idx) => {
                    const extra = issue as { suggestedLocalId?: unknown; localIdOptions?: unknown };
                    const suggestedId = typeof extra.suggestedLocalId === "string" ? extra.suggestedLocalId : undefined;
                    const localIdOptions = Array.isArray(extra.localIdOptions)
                      ? extra.localIdOptions.filter((v): v is string => typeof v === "string" && v.length > 0)
                      : [];
                    return (
                      <li key={`${issue.code}:${idx}`}>
                        <span>{issue.message}</span> <code>{issue.code}</code>
                        {suggestedId && (
                          <span>
                            {" "}
                            {en ? `(Suggested clean ID: ${suggestedId})` : `（建议改用新本机 ID：${suggestedId}）`}
                          </span>
                        )}
                        {issue.packageId && (
                          <small> · {pkgNameById.get(issue.packageId) ?? issue.packageId}</small>
                        )}
                        {issue.packageId && suggestedId && issue.code === "LOCAL_ID_BROWSER_PROFILE_EXISTS" && (
                          <div className="mup-inline-actions">
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={busy}
                              onClick={() => {
                                cancelPendingRecommend();
                                setOptions((prev) =>
                                  cleanInstallOptions({
                                    ...prev,
                                    localIds: { ...(prev.localIds ?? {}), [issue.packageId!]: suggestedId },
                                    confirmations: [],
                                  }),
                                );
                              }}
                            >
                              {en ? `Use suggested ID (${suggestedId})` : `改用建议 ID（${suggestedId}）`}
                            </Button>
                          </div>
                        )}
                        {issue.packageId && localIdOptions.length > 0 && issue.code === "MARKET_COPY_REQUIRED" && (
                          <div className="mup-inline-actions">
                            {localIdOptions.map((copyId) => (
                              <Button
                                key={copyId}
                                size="small"
                                variant="quiet"
                                disabled={busy}
                                onClick={() => {
                                  cancelPendingRecommend();
                                  setOptions((prev) =>
                                    cleanInstallOptions({
                                      ...prev,
                                      localIds: { ...(prev.localIds ?? {}), [issue.packageId!]: copyId },
                                      confirmations: [],
                                    }),
                                  );
                                }}
                              >
                                {en ? `Operate on ${copyId}` : `选择副本 ${copyId}`}
                              </Button>
                            ))}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </fieldset>
        )}

        <footer className="mup-footer">
          <div className="mup-footer-status">
            {loadingPreview ? (
              <span>{en ? "Refreshing plan…" : "正在刷新预览…"}</span>
            ) : summary.blockingReasons.length > 0 ? (
              <span className="mup-footer-blocking">{summary.blockingReasons[0]}</span>
            ) : !summary.hasAnyChange && preview ? (
              <span>
                {summary.depsRejected > 0
                  ? en ? "All dependent upgrades skipped after rejecting new dependencies." : "已拒绝新增依赖，当前无待升级项。"
                  : en ? "Everything is already up to date." : "所有项目均已是最新，无待写入改动。"}
              </span>
            ) : (
              <span>
                {en
                  ? "Applies in dependency order after confirmation. No files written yet."
                  : "确认后按依赖顺序逐项写入并推进基线；确认前不会改动本机文件。"}
              </span>
            )}
          </div>
          <div className="mup-footer-actions">
            {onClose && (
              <Button variant="quiet" disabled={busy} onClick={onClose}>
                {backText}
              </Button>
            )}
            {(previewError || unrenderedIssues.length > 0) && (
              <Button variant="quiet" disabled={busy || loadingPreview} onClick={() => setAttempt((v) => v + 1)}>
                {en ? "Refresh" : "重新预览"}
              </Button>
            )}
            <Button
              variant="primary"
              busy={busy}
              disabled={!preview || !previewCurrent || loadingPreview || busy || !summary.canConfirm}
              onClick={handleConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </footer>
      </div>
    </section>
  );
}
