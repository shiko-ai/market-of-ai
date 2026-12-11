import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  MarketInstallPanel as SharedMarketInstallPanel,
  useUiBridge,
  useUiLocale,
  type MarketInstaller,
  type MarketOptions,
} from "@vortex-of-ai/ai-weaver-ui/react";
import {
  assessmentSubjectType,
  PURPOSE_LABEL,
  templateTargets,
  templateTypes,
  type MarketInstallResult,
  type MarketPin,
  type MarketPreview,
  type MarketPreviewPackage,
  type MarketRelease,
  type TemplateCopy,
} from "@shiko-ai/system-shared/browser";
import type {
  IdentitySupplyChoice,
  MarketInstallOptionsWithSupply,
  SupplyCandidate,
} from "../market-supply-contract.js";
import { pt } from "../i18n.js";
import { errorText } from "../identity-model.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import type { MarketPublicationMode } from "./MarketPublicationPanel.js";
import { MarketSkillLifecycle, type SkillAction } from "./MarketSkillLifecycle.js";
import { MarketSupplyPanel, MarketSupplyRefreshBar } from "./MarketSupplyPanel.js";
import { MarketTemplateDraft } from "./MarketTemplateDraft.js";

interface SubjectOverviewMeta {
  id: string;
  name?: string;
  type?: string;
}

type EvaluationMode = "run" | "import";

interface Props {
  pin: MarketPin;
  subjectMeta?: SubjectOverviewMeta;
  versions: MarketRelease[];
  onSelect: (pin: MarketPin) => void;
  active: boolean;
  onCancel: () => void;
  onInstalled: () => void;
  onBusy: (busy: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  onSkillContribution?: () => void;
  onOpenPublishForCopy?: (mode: MarketPublicationMode, localId: string) => void;
  onViewLocalIdentity?: (localId: string) => void;
}

export function MarketInstallPanel({
  pin,
  subjectMeta,
  versions,
  onSelect,
  active,
  onCancel,
  onInstalled,
  onBusy,
  onDirtyChange,
  onAuthorRevision,
  onSkillContribution,
  onOpenPublishForCopy,
  onViewLocalIdentity,
}: Props) {
  const bridge = useUiBridge();
  useUiLocale();
  const [skillAction, setSkillAction] = useState<SkillAction>();
  const [fieldAction, setFieldAction] = useState<FieldAction>();
  const [draftAction, setDraftAction] = useState<TemplateCopy>();
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshingSupply, setRefreshingSupply] = useState(false);
  const [latestPreview, setLatestPreview] = useState<MarketPreview>();
  const [supplyConfirmations, setSupplyConfirmations] = useState<string[]>([]);

  const forceRefreshRef = useRef(false);
  const supplyConfirmationsRef = useRef<string[]>([]);
  supplyConfirmationsRef.current = supplyConfirmations;
  const pinKey = `${pin.id}@${pin.version}@${pin.commit}`;

  useEffect(() => {
    forceRefreshRef.current = false;
    supplyConfirmationsRef.current = [];
    setSupplyConfirmations([]);
    setLatestPreview(undefined);
  }, [pinKey]);

  const installer = useMemo<MarketInstaller<MarketPreviewPackage> | null>(() => {
    if (!bridge) return null;
    const mergeOptions = (raw: MarketOptions | undefined, includeForceRefresh: boolean) => {
      const supplyOpts = raw as MarketInstallOptionsWithSupply | undefined;
      const forceRefresh = includeForceRefresh ? forceRefreshRef.current : false;
      if (includeForceRefresh) forceRefreshRef.current = false;
      const mergedConfirmations = [
        ...new Set([...(supplyOpts?.confirmations ?? []), ...supplyConfirmationsRef.current]),
      ];
      const next: MarketInstallOptionsWithSupply = {
        ...supplyOpts,
        ...(mergedConfirmations.length > 0 ? { confirmations: mergedConfirmations } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      };
      if (!includeForceRefresh && "forceRefresh" in next) {
        delete next.forceRefresh;
      }
      return Object.keys(next).length > 0 ? next : undefined;
    };
    return {
      preview: async (request) => {
        const merged = mergeOptions(request.options, true);
        setRefreshingSupply(true);
        try {
          const next = await bridge.invoke<MarketPreview>("market.preview", {
            ...request,
            ...(merged ? { options: merged } : {}),
          });
          setLatestPreview(next);
          return next;
        } finally {
          setRefreshingSupply(false);
        }
      },
      install: (request) => {
        const merged = mergeOptions(request.options, false);
        return bridge.invoke<MarketInstallResult>("market.install", {
          ...request,
          ...(merged ? { options: merged } : {}),
        });
      },
    };
  }, [bridge]);

  function triggerForceRefresh() {
    forceRefreshRef.current = true;
    setRefreshKey((key) => key + 1);
  }

  function toggleSupplyConfirmation(confirmationId: string) {
    const prev = supplyConfirmationsRef.current;
    const next = prev.includes(confirmationId)
      ? prev.filter((id) => id !== confirmationId)
      : [...prev, confirmationId];
    supplyConfirmationsRef.current = next;
    setSupplyConfirmations(next);
    setRefreshKey((key) => key + 1);
  }

  function openGateOfAi() {
    void bridge?.invoke("shell.navigate", { pageId: "plugin-shiko-gate-of-ai" }).catch(() => undefined);
  }

  const editing = Boolean(skillAction || fieldAction || draftAction);
  const assessmentType = assessmentSubjectType(pin.id);
  const openMarketEvaluation = (targetPin: MarketPin, mode: EvaluationMode) => {
    if (!bridge) return;
    void bridge
      .invoke<{ evaluationOpen?: boolean }>("shell.overlay.setEvaluation", {
        open: true,
        request: {
          action: "market",
          itemId: targetPin.id,
          intentVersion: targetPin.version,
          intentCommit: targetPin.commit,
          mode,
          subjectName: subjectMeta?.name ?? targetPin.id,
          subjectType: subjectMeta?.type,
          originBookmark: "market",
        },
      })
      .then((res) => {
        if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
      })
      .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
  };

  function applied() {
    setSkillAction(undefined);
    setFieldAction(undefined);
    setDraftAction(undefined);
    supplyConfirmationsRef.current = [];
    setSupplyConfirmations([]);
    setRefreshKey((key) => key + 1);
    onInstalled();
  }

  return <>
    {skillAction && <MarketSkillLifecycle action={skillAction} onBusy={onBusy} onClose={() => setSkillAction(undefined)}
      onApplied={applied} onContribution={onSkillContribution}/>}
    {fieldAction && <MarketFieldLifecycle action={fieldAction} onBusy={onBusy} onClose={() => setFieldAction(undefined)}
      onApplied={applied} onAuthorRevision={onAuthorRevision}/>}
    {draftAction && <MarketTemplateDraft copy={draftAction} onBusy={onBusy} onClose={() => setDraftAction(undefined)} onApplied={applied}/>}
    <div hidden={editing} className="market-preview-container">
      <SharedMarketInstallPanel pin={pin} active={active && !editing} versions={versions} installer={installer} refreshKey={refreshKey}
        onSelect={onSelect} onCancel={onCancel} onInstalled={() => {
          supplyConfirmationsRef.current = [];
          setSupplyConfirmations([]);
          onInstalled();
        }} onBusy={onBusy} onDirtyChange={onDirtyChange} formatError={errorText}
        onViewLocal={onViewLocalIdentity ? (target) => {
          if (target.kind === "identity") onViewLocalIdentity(target.id);
        } : undefined}
        onUninstallLocal={bridge ? async (target, uninstallOptions) => {
          if (target.kind !== "identity") {
            throw new Error(pt("path.install.uninstallElsewhere"));
          }
          await bridge.invoke("core.identities.remove", {
            identity: target.id,
            removeBrowsers: Boolean(uninstallOptions?.removeBrowsers),
          });
          try {
            onInstalled();
          } catch {
            // Deletion succeeded; refresh errors must not turn uninstall into a failure.
          }
        } : undefined}
        allowHarnessRegistration
        renderTargetOverview={(p) => {
          const degradedBundledCount =
            p.id === pin.id && !p.supplyPlan && latestPreview
              ? latestPreview.packages.filter(
                  (pkg) =>
                    pkg.id !== pin.id &&
                    (pkg.supplyPlan?.status === "confirm-degraded" || pkg.supplyPlan?.status === "no-supply"),
                ).length
              : 0;
          return <>
            {!p.secretarySource && !p.groupSource && !p.identitySource && p.publishedPurpose && <section className="market-purpose-preview" aria-label="模板用途说明">
              <h3>{PURPOSE_LABEL}</h3><p className="market-purpose-text">{p.publishedPurpose}</p>
            </section>}
            {p.id === pin.id && !p.supplyPlan && latestPreview?.supplyRefresh && (
              <MarketSupplyRefreshBar
                summary={latestPreview.supplyRefresh}
                refreshing={refreshingSupply}
                onForceRefresh={triggerForceRefresh}
              />
            )}
            {degradedBundledCount > 0 && (
              <p className="market-issue" role="status">
                {pt("path.lifecycle.bundleDegradedHint", { count: degradedBundledCount })}
              </p>
            )}
            {p.id === pin.id && assessmentType && <div className="market-evaluation">
              <h4>情景评测</h4>
              <p className="market-field-note">情景评测作答与报告先保存在本机，完成后可由你自行决定保留本机，或提交为网页私有 / 公开报告。</p>
              <div className="market-actions">
                <Button size="small" variant="primary" onClick={() => openMarketEvaluation(pin, "run")}>开始评测</Button>
                <Button size="small" variant="quiet" onClick={() => openMarketEvaluation(pin, "import")}>提交已有评测</Button>
              </div>
            </div>}
          </>;
        }}
        renderInstalledActions={({ target }, { pkg: p, options, edit, totalCopies }) => {
          const selectButton = totalCopies > 1 ? (
            <Button size="small" variant="quiet" onClick={() => edit({
              ...options,
              ...(target.kind === "mcp" ? { workspace: undefined } : {}),
              localIds: { ...options.localIds, [p.id]: target.id },
            })}>{pt("path.install.selectCopy")}</Button>
          ) : null;
          if (target.kind === "skill") {
            return <>{selectButton}{onOpenPublishForCopy
              ? <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("skillContribution", target.id)}>提改进 / 发布新版</Button>
              : <Button size="small" variant="quiet" onClick={() => setSkillAction({ mode: "contribution", localId: target.id })}>选取贡献改动</Button>}</>;
          }
          if (target.kind === "mcp") {
            return <>{selectButton}{onOpenPublishForCopy
              ? <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("mcpRevision", target.id)}>提改进 / 发布新版</Button>
              : <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: "mcp", mode: "contribution", localId: target.id })}>选取 MCP 贡献改动</Button>}</>;
          }
          if (target.kind === "identity") {
            return <>{selectButton}{onOpenPublishForCopy
              ? <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("identityRevision", target.id)}>提改进 / 发布新版</Button>
              : <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: "identity", mode: "contribution", localId: target.id })}>选取身份贡献改动</Button>}</>;
          }
          const tplRow = p.templateInstances?.find((row) => row.localId === target.id);
          if (tplRow) {
            return <>
              {selectButton}
              {onOpenPublishForCopy ? (
                <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy(`${tplRow.resourceType}Revision`, tplRow.localId)}>
                  提改进 / 发布新版
                </Button>
              ) : (
                <>
                  <Button size="small" variant="quiet" onClick={() => setDraftAction({ resourceType: tplRow.resourceType, localId: tplRow.localId })}>编辑公开字段</Button>
                  <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: tplRow.resourceType, mode: "contribution", localId: tplRow.localId })}>选取模板贡献改动</Button>
                </>
              )}
            </>;
          }
          return selectButton;
        }}
        renderInstalledFooter={({ pkg: p, options, current }) => <>
          {p.skillUpgrade && <div className="market-actions"><Button size="small" disabled={!current} onClick={() => setSkillAction({ mode: "merge", localId: p.skillUpgrade!,
            target: { id: p.id, version: p.version, commit: p.commit } })}>{pt("path.install.upgradeSkill")}</Button></div>}
          {p.mcpUpgrade && <div className="market-actions"><Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "mcp", mode: "merge", localId: p.mcpUpgrade!,
            workspace: options.workspace, target: { id: p.id, version: p.version, commit: p.commit } })}>{pt("path.install.upgradeMcp")}</Button></div>}
          {p.identityUpgrade && <div className="market-actions"><Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "identity", mode: "merge",
            localId: p.identityUpgrade!, target: { id: p.id, version: p.version, commit: p.commit } })}>{pt("path.install.upgradeIdentity")}</Button></div>}
          {p.type !== "provider_preset" && p.templateUpgrade && templateTypes.filter(type => p.type === type).map(type => <div key={type} className="market-actions"><Button size="small" disabled={!current}
            onClick={() => setFieldAction({ resource: type, mode: "merge", localId: p.templateUpgrade!, target: { id: p.id, version: p.version, commit: p.commit } })}>
            {pt("path.install.upgradeTemplate")}</Button></div>)}
          {p.type === "provider_preset" && (
            <div className="market-provider-local-footer">
              <p className="market-field-note">{pt("path.lifecycle.installProviderLocalNote")}</p>
              {bridge && (
                <div className="market-actions">
                  <Button size="small" variant="quiet" onClick={openGateOfAi}>{pt("path.adopted.openGateOfAi")}</Button>
                </div>
              )}
            </div>
          )}
        </>}
        renderPackageControls={({ pkg: p, options, edit, current }) => {
          const supplyOpts = options as MarketInstallOptionsWithSupply;
          const allConfirmed = [...new Set([...(options.confirmations ?? []), ...supplyConfirmations])];
          const supplyPlan = p.supplyPlan;
          const supplySection = supplyPlan ? (
            <MarketSupplyPanel
              plan={supplyPlan}
              choice={supplyOpts.supplyChoices?.[p.id]}
              confirmedIds={allConfirmed}
              busy={!current}
              refreshing={refreshingSupply}
              hideRefreshBar={p.id !== pin.id && Boolean(latestPreview?.supplyRefresh)}
              compact={p.id !== pin.id}
              onSelectCandidate={(candidate: SupplyCandidate) => {
                const candidateConfIds = new Set(
                  supplyPlan.candidates.map((c) => c.confirmationId).filter((v): v is string => Boolean(v)),
                );
                if (candidateConfIds.size > 0) {
                  const pruned = supplyConfirmationsRef.current.filter((id) => !candidateConfIds.has(id));
                  supplyConfirmationsRef.current = pruned;
                  setSupplyConfirmations(pruned);
                }
                const nextChoice: IdentitySupplyChoice = {
                  candidateId: candidate.id,
                  harnessId: candidate.harnessId,
                  gatewayId: candidate.mode === "gateway" ? (candidate.gatewayId ?? null) : null,
                  accountId: candidate.mode === "account" ? (candidate.accountId ?? null) : null,
                };
                const remainingKept = supplyOpts.keepExisting?.filter((id) => id !== p.id);
                const nextOptions: MarketInstallOptionsWithSupply = {
                  ...supplyOpts,
                  keepExisting: remainingKept && remainingKept.length > 0 ? remainingKept : undefined,
                  supplyChoices: {
                    ...supplyOpts.supplyChoices,
                    [p.id]: nextChoice,
                  },
                };
                edit(nextOptions);
              }}
              onToggleConfirm={toggleSupplyConfirmation}
              onForceRefresh={triggerForceRefresh}
              onOpenGateOfAi={bridge ? openGateOfAi : undefined}
              onClearModelOverride={() => {
                const nextSupply = supplyOpts.supplyChoices ? { ...supplyOpts.supplyChoices } : undefined;
                if (nextSupply) delete nextSupply[p.id];
                const nextOptions: MarketInstallOptionsWithSupply = {
                  ...supplyOpts,
                  supplyChoices: nextSupply && Object.keys(nextSupply).length > 0 ? nextSupply : undefined,
                  identities: {
                    ...options.identities,
                    [p.id]: {
                      ...options.identities?.[p.id],
                      model: "",
                      reasoningEffort: "",
                    },
                  },
                };
                edit(nextOptions);
              }}
            />
          ) : null;

          if (p.id === pin.id) return supplySection;
          return <>
            {supplySection}
            {!!p.skillInstances?.length && p.skillInstances.length > 1 && <ul className="market-skill-copies" aria-label={pt("path.install.localSkillCopies")}>{p.skillInstances.map(row => <li key={row.localId}>
              <code>{row.localId}</code> <small>v{row.base.version}</small>
              <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>{pt("path.install.selectCopy")}</Button>
            </li>)}</ul>}
            {p.skillUpgrade && <Button size="small" disabled={!current} onClick={() => setSkillAction({ mode: "merge", localId: p.skillUpgrade!,
              target: { id: p.id, version: p.version, commit: p.commit } })}>{pt("path.install.upgradeSkill")}</Button>}
            {!!p.mcpInstances?.length && p.mcpInstances.length > 1 && <ul className="market-skill-copies" aria-label={pt("path.install.localMcpCopies")}>{p.mcpInstances.map(row => <li key={row.localId}>
              <code>{row.localId}</code> <small>v{row.base.version}</small>
              <Button size="small" onClick={() => edit({ ...options, workspace: undefined, localIds: { ...options.localIds, [p.id]: row.localId } })}>{pt("path.install.selectCopy")}</Button>
            </li>)}</ul>}
            {p.mcpUpgrade && <Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "mcp", mode: "merge", localId: p.mcpUpgrade!,
              workspace: options.workspace, target: { id: p.id, version: p.version, commit: p.commit } })}>{pt("path.install.upgradeMcp")}</Button>}
            {!!p.identityInstances?.length && p.identityInstances.length > 1 && <ul className="market-skill-copies" aria-label={pt("path.install.localIdentityCopies")}>{p.identityInstances.map(row => <li key={row.localId}>
              <code>{row.localId}</code> <small>v{row.base.version}</small>
              <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>{pt("path.install.selectCopy")}</Button>
            </li>)}</ul>}
            {p.identityUpgrade && <Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "identity", mode: "merge",
              localId: p.identityUpgrade!, target: { id: p.id, version: p.version, commit: p.commit } })}>{pt("path.install.upgradeIdentity")}</Button>}
          </>;
        }} renderResultActions={p => <>
      {p.type === "secretary_template" && p.targets.filter(t => t.kind === "secretary").map(t => (
        <span key={`sec-handoff-${t.id}`} style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
          <Button
            size="small"
            variant="primary"
            onClick={() => {
              const firstTask = `你好，请先简要介绍你的岗位职责与协作方式，然后帮我梳理今天最重要的 3 件事并给出执行建议。（${p.name || t.id}首条任务）`;
              void bridge?.invoke("shell.navigate", {
                pageId: "written-chat",
                section: "chat",
                secretaryId: t.id,
                action: "enable-and-chat",
                firstTask,
              }).catch(() => undefined);
            }}
          >
            去启用并发送首条任务
          </Button>
          <Button
            size="small"
            onClick={() => {
              void bridge?.invoke("shell.navigate", {
                pageId: "written-secretary",
                section: "secretary",
                secretaryId: t.id,
                tab: "mine",
              }).catch(() => undefined);
            }}
          >
            查看秘书档案
          </Button>
        </span>
      ))}
      {p.type === "group_template" && p.targets.filter(t => t.kind === "group-template").map(t => (
        <Button
          key={`tpl-handoff-${t.id}`}
          size="small"
          variant="primary"
          onClick={() => {
            const firstTask = `各位好，我们先做一次快速开场对齐：请各自简要说明你在「${p.name || t.id}」中的分工边界，并由负责人给出首轮推进步骤。`;
            void bridge?.invoke("shell.navigate", {
              pageId: "written-templates",
              section: "templates",
              tab: "mine",
              itemId: t.id,
              action: "instantiate-template",
              firstTask,
            }).catch(() => undefined);
          }}
        >
          去创建项目组并试用
        </Button>
      ))}
      {p.type === "channel" && (
        <Button
          size="small"
          variant="primary"
          onClick={() => {
            void bridge?.invoke("shell.navigate", {
              pageId: "written-secretary",
              section: "secretary",
              tab: "channels",
            }).catch(() => undefined);
          }}
        >
          前往外部渠道配置
        </Button>
      )}
      {p.targets.filter(t => t.kind === "skill" || t.kind === "mcp").map(t => (
        <Button
          key={`hand-handoff-${t.kind}-${t.id}`}
          size="small"
          variant="primary"
          onClick={() => {
            void bridge?.invoke("shell.navigate", {
              pageId: "plugin-shiko-hand-of-ai",
              itemId: t.id,
              tab: t.kind,
            }).catch(() => undefined);
          }}
        >
          前往 AI之手 查看
        </Button>
      ))}
      {p.targets.filter(t => t.kind === "gateway").map(t => (
        <Button
          key={`gate-handoff-${t.id}`}
          size="small"
          variant="primary"
          onClick={() => {
            void bridge?.invoke("shell.navigate", {
              pageId: "plugin-shiko-gate-of-ai",
              itemId: t.id,
            }).catch(() => undefined);
          }}
        >
          前往 万径通AI 启用
        </Button>
      ))}
      {p.id === pin.id && assessmentType && (
        <span className="market-result-eval-actions">
          <Button
            size="small"
            variant="quiet"
            onClick={() => openMarketEvaluation({ id: p.id, version: p.version, commit: p.commit }, "run")}
          >
            运行情景评测
          </Button>
          <Button
            size="small"
            variant="quiet"
            onClick={() => openMarketEvaluation({ id: p.id, version: p.version, commit: p.commit }, "import")}
          >
            提交已有评测
          </Button>
        </span>
      )}
      {p.targets.filter(t => t.kind === "skill").map(t => <Button key={t.id} size="small" onClick={() => setSkillAction({ mode: "contribution", localId: t.id })}>选取贡献改动</Button>)}
      {p.targets.filter(t => t.kind === "mcp").map(t => <Button key={t.id} size="small" onClick={() => setFieldAction({ resource: "mcp", mode: "contribution", localId: t.id })}>选取 MCP 贡献改动</Button>)}
      {p.targets.filter(t => t.kind === "identity").map(t => <Button key={t.id} size="small"
        onClick={() => setFieldAction({ resource: "identity", mode: "contribution", localId: t.id })}>选取身份贡献改动</Button>)}
      {templateTypes.filter(type => p.type === type).flatMap(type => p.targets.filter(t => t.kind === templateTargets[type]).map(t =>
        <Button key={t.id} size="small" onClick={() => setDraftAction({ resourceType: type, localId: t.id })}>编辑公开字段</Button>))}
        </>}/>
    </div>
  </>;
}
