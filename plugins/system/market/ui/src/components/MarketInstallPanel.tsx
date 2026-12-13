import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  MarketInstallPanel as SharedMarketInstallPanel,
  useUiBridge,
  useUiLocale,
  type MarketInstaller,
} from "@vortex-of-ai/ai-weaver-ui/react";
import type {
  MarketInstallResult,
  MarketPackageType,
  MarketPin,
  MarketPreview,
  MarketPreviewPackage,
  MarketRelease,
} from "@shiko-ai/system-shared/browser";
import { assessmentSubjectType, PURPOSE_LABEL } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketSkillLifecycle, type SkillAction } from "./MarketSkillLifecycle.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import { MarketOnePageUpgradePreview } from "./MarketOnePageUpgradePreview.js";
import { isOnePageManagedType, isProviderPresetType, previewNeedsOnePageUpgrade } from "./market-upgrade-model.js";
import type { MarketPublicationMode } from "./MarketPublicationPanel.js";

interface SubjectOverviewMeta {
  id: string;
  name?: string;
  type?: string;
}

type EvaluationMode = "run" | "import";

interface UpgradeAction {
  pin: MarketPin;
  localId?: string;
  resourceType?: MarketPackageType;
  workspace?: string;
}

interface Props {
  pin: MarketPin;
  subjectMeta?: SubjectOverviewMeta;
  versions: MarketRelease[];
  onSelect: (pin: MarketPin) => void;
  active: boolean;
  onCancel: () => void;
  onReturn?: () => void;
  returnLabel?: string;
  autoOpenUpgradeOnFocus?: boolean;
  onInstalled: () => void;
  onBusy: (busy: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  onSkillContribution?: () => void;
  onOpenPublishForCopy?: (mode: MarketPublicationMode, localId: string) => void;
  onViewLocalIdentity?: (localId: string) => void;
}

function resolveOnePageType(pinId: string, type?: string): MarketPackageType | undefined {
  if (isOnePageManagedType(type)) return type as MarketPackageType;
  if (pinId.startsWith("identity-templates/")) return "identity_template";
  if (pinId.startsWith("group-templates/")) return "group_template";
  if (pinId.startsWith("secretary-templates/")) return "secretary_template";
  return undefined;
}

function upgradeLocalIdFor(pkg: MarketPreviewPackage, preview?: MarketPreview): string | undefined {
  if (isProviderPresetType(pkg.type)) return undefined;
  const legacy = pkg.templateUpgrade ?? pkg.identityUpgrade ?? pkg.mcpUpgrade ?? pkg.skillUpgrade;
  if (legacy) return legacy;
  const item = preview?.upgrades?.find(
    (u) => u.packageId === pkg.id && u.status !== "install" && u.status !== "up-to-date",
  );
  return item?.localId;
}

export function MarketInstallPanel({
  pin,
  subjectMeta,
  versions,
  onSelect,
  active,
  onCancel,
  onReturn,
  returnLabel,
  autoOpenUpgradeOnFocus,
  onInstalled,
  onBusy,
  onDirtyChange,
  onAuthorRevision,
  onSkillContribution,
  onOpenPublishForCopy,
  onViewLocalIdentity,
}: Props) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const [latestPreview, setLatestPreview] = useState<MarketPreview>();
  const installer = useMemo<MarketInstaller<MarketPreviewPackage> | null>(
    () =>
      bridge && {
        preview: async (request) => {
          const next = await bridge.invoke<MarketPreview>("market.preview", { ...request });
          setLatestPreview(next);
          return next;
        },
        install: (request) => bridge.invoke<MarketInstallResult>("market.install", { ...request }),
      },
    [bridge],
  );
  const [skillAction, setSkillAction] = useState<SkillAction>();
  const [fieldAction, setFieldAction] = useState<FieldAction>();
  const [upgradeAction, setUpgradeAction] = useState<UpgradeAction>();
  const [refreshKey, setRefreshKey] = useState(0);
  const autoOpenedFocusRef = useRef(false);
  const editing = Boolean(skillAction || fieldAction || upgradeAction);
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
    setUpgradeAction(undefined);
    setRefreshKey((key) => key + 1);
    onInstalled();
    onReturn?.();
  }

  const openUpgrade = (next: UpgradeAction) => {
    if (isProviderPresetType(next.resourceType)) return;
    setUpgradeAction(next);
  };

  const directOnePageType = resolveOnePageType(pin.id, subjectMeta?.type);

  useEffect(() => {
    if (
      !autoOpenUpgradeOnFocus ||
      autoOpenedFocusRef.current ||
      directOnePageType ||
      !latestPreview ||
      latestPreview.pin.id !== pin.id ||
      latestPreview.pin.commit !== pin.commit ||
      isProviderPresetType(latestPreview.target.type) ||
      !previewNeedsOnePageUpgrade(latestPreview)
    ) {
      return;
    }
    autoOpenedFocusRef.current = true;
    setUpgradeAction({
      pin,
      localId: upgradeLocalIdFor(latestPreview.target, latestPreview),
      resourceType: latestPreview.target.type,
    });
  }, [autoOpenUpgradeOnFocus, directOnePageType, latestPreview, pin]);

  if (directOnePageType && !skillAction && !fieldAction && !upgradeAction) {
    return (
      <MarketOnePageUpgradePreview
        key={[pin.id, pin.version, pin.commit, refreshKey].join("/")}
        pin={pin}
        resourceType={directOnePageType}
        versions={versions}
        subjectName={subjectMeta?.name}
        onSelectVersion={onSelect}
        onDirtyChange={onDirtyChange}
        onOpenPublishForCopy={onOpenPublishForCopy}
        closeLabel={returnLabel ?? (en ? "Back to market" : "返回市场")}
        onBusy={onBusy}
        onClose={onCancel}
        onApplied={applied}
        onViewLocalIdentity={onViewLocalIdentity}
      />
    );
  }

  const showOnePageBanner = Boolean(
    latestPreview &&
      latestPreview.pin.id === pin.id &&
      latestPreview.pin.commit === pin.commit &&
      previewNeedsOnePageUpgrade(latestPreview),
  );

  return (
    <>
      {upgradeAction && (
        <MarketOnePageUpgradePreview
          key={[upgradeAction.pin.id, upgradeAction.pin.commit, upgradeAction.localId ?? ""].join("/")}
          pin={upgradeAction.pin}
          localId={upgradeAction.localId}
          resourceType={upgradeAction.resourceType}
          initialWorkspace={upgradeAction.workspace}
          closeLabel={autoOpenedFocusRef.current && returnLabel ? returnLabel : en ? "Back to preview" : "返回安装预览"}
          onBusy={onBusy}
          onClose={() => {
            if (autoOpenedFocusRef.current && onReturn) {
              setUpgradeAction(undefined);
              onReturn();
            } else {
              setUpgradeAction(undefined);
            }
          }}
          onApplied={applied}
          onViewLocalIdentity={onViewLocalIdentity}
        />
      )}
      {skillAction && (
        <MarketSkillLifecycle
          action={skillAction}
          onBusy={onBusy}
          onClose={() => setSkillAction(undefined)}
          onApplied={applied}
          onContribution={onSkillContribution}
          onViewLocalIdentity={onViewLocalIdentity}
        />
      )}
      {fieldAction && (
        <MarketFieldLifecycle
          action={fieldAction}
          onBusy={onBusy}
          onClose={() => setFieldAction(undefined)}
          onApplied={applied}
          onAuthorRevision={onAuthorRevision}
          onViewLocalIdentity={onViewLocalIdentity}
        />
      )}
      <div hidden={editing} className="market-preview-container">
        <SharedMarketInstallPanel
          pin={pin}
          active={active && !editing}
          versions={versions}
          installer={installer}
          refreshKey={refreshKey}
          onSelect={onSelect}
          onCancel={onCancel}
          onInstalled={onInstalled}
          onBusy={onBusy}
          onDirtyChange={onDirtyChange}
          formatError={errorText}
          onViewLocal={
            onViewLocalIdentity
              ? (target) => {
                  if (target.kind === "identity") onViewLocalIdentity(target.id);
                }
              : undefined
          }
          onUninstallLocal={
            bridge
              ? async (target, uninstallOptions) => {
                  if (target.kind !== "identity") {
                    throw new Error(
                      en
                        ? "Uninstall this resource from its local module page or Market."
                        : "请前往对应模块的本地页面或市场中卸载该资源。",
                    );
                  }
                  await bridge.invoke("core.identities.remove", {
                    identity: target.id,
                    removeBrowsers: Boolean(uninstallOptions?.removeBrowsers),
                  });
                  await bridge
                    .invoke("market.adopted.forget", { type: "identity_template", localId: target.id })
                    .catch(() => undefined);
                  try {
                    onInstalled();
                  } catch {
                    // Deletion succeeded; refresh errors must not turn uninstall into a failure.
                  }
                }
              : undefined
          }
          allowHarnessRegistration
          renderTargetOverview={(p) => (
            <>
              {showOnePageBanner && p.id === pin.id && !isProviderPresetType(p.type) && (
                <section className="mup-callout mup-callout--info mup-entry-banner" aria-label={en ? "One-page upgrade available" : "一页式升级与合并预览"}>
                  <strong>
                    {en
                      ? "Upgrade merge, model compatibility, or collision review detected"
                      : "检测到可原地升级、模型兼容性或撞名二选一项"}
                  </strong>
                  <p>
                    {en
                      ? "Review all deduplicated identities, dependency changes, field conflicts, and local model checks on one page before writing anything to disk."
                      : "在一页中统一查看去重身份模型三态检查、依赖变化、存量漂移、字段冲突与撞名二选一，确认前零落盘。"}
                  </p>
                  <div className="mup-inline-actions">
                    <Button
                      size="small"
                      variant="primary"
                      onClick={() =>
                        openUpgrade({
                          pin,
                          localId: upgradeLocalIdFor(p, latestPreview),
                          resourceType: p.type,
                        })
                      }
                    >
                      {en ? "Open one-page upgrade preview" : "打开一页式升级预览"}
                    </Button>
                  </div>
                </section>
              )}
              {!p.secretarySource && !p.groupSource && !p.identitySource && p.publishedPurpose && (
                <section className="market-purpose-preview" aria-label={en ? "Template purpose" : "模板用途说明"}>
                  <h3>{PURPOSE_LABEL}</h3>
                  <p className="market-purpose-text">{p.publishedPurpose}</p>
                </section>
              )}
              {p.id === pin.id && assessmentType && (
                <div className="market-evaluation">
                  <h4>{en ? "Scenario evaluation" : "情景评测"}</h4>
                  <p className="market-field-note">
                    {en
                      ? "Evaluation responses and reports are saved locally first; you decide whether to keep them local or share them."
                      : "情景评测作答与报告先保存在本机，完成后可由你自行决定保留本机，或提交为网页私有 / 公开报告。"}
                  </p>
                  <div className="market-actions">
                    <Button size="small" variant="primary" onClick={() => openMarketEvaluation(pin, "run")}>
                      {en ? "Start evaluation" : "开始评测"}
                    </Button>
                    <Button size="small" variant="quiet" onClick={() => openMarketEvaluation(pin, "import")}>
                      {en ? "Submit existing eval" : "提交已有评测"}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
          renderInstalledActions={({ target }, { pkg: p, options, edit, totalCopies }) => {
            const selectButton =
              totalCopies > 1 ? (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() =>
                    edit({
                      ...options,
                      ...(target.kind === "mcp" ? { workspace: undefined } : {}),
                      localIds: { ...options.localIds, [p.id]: target.id },
                    })
                  }
                >
                  {en ? "Select copy" : "选择此副本"}
                </Button>
              ) : null;
            if (target.kind === "skill") {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("skillContribution", target.id)}>
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button size="small" variant="quiet" onClick={() => setSkillAction({ mode: "contribution", localId: target.id })}>
                      {en ? "Select contribution changes" : "选取贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            if (target.kind === "mcp") {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("mcpRevision", target.id)}>
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: "mcp", mode: "contribution", localId: target.id })}>
                      {en ? "Select MCP changes" : "选取 MCP 贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            if (target.kind === "identity") {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button size="small" variant="quiet" onClick={() => onOpenPublishForCopy("identityRevision", target.id)}>
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button size="small" variant="quiet" onClick={() => setFieldAction({ resource: "identity", mode: "contribution", localId: target.id })}>
                      {en ? "Select identity changes" : "选取身份贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            const tplRow = p.templateInstances?.find((row) => row.localId === target.id);
            if (tplRow) {
              return (
                <>
                  {selectButton}
                  {onOpenPublishForCopy ? (
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => onOpenPublishForCopy(`${tplRow.resourceType}Revision`, tplRow.localId)}
                    >
                      {en ? "Propose / Publish update" : "提改进 / 发布新版"}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => setFieldAction({ resource: tplRow.resourceType, mode: "contribution", localId: tplRow.localId })}
                    >
                      {en ? "Select template changes" : "选取模板贡献改动"}
                    </Button>
                  )}
                </>
              );
            }
            return selectButton;
          }}
          renderInstalledFooter={({ pkg: p, options, current }) => {
            if (isProviderPresetType(p.type)) {
              return (
                <p className="market-field-note">
                  {en
                    ? "Provider presets are installed once and maintained locally in Gate of AI."
                    : "供应商预设仅安装一次，安装后在万径通AI中自行维护，不提供升级入口。"}
                </p>
              );
            }
            const upgradeLocalId = upgradeLocalIdFor(p, latestPreview);
            if (!upgradeLocalId) return null;
            return (
              <div className="market-actions">
                <Button
                  size="small"
                  variant="primary"
                  disabled={!current}
                  onClick={() =>
                    openUpgrade({
                      pin: { id: p.id, version: p.version, commit: p.commit },
                      localId: upgradeLocalId,
                      resourceType: p.type,
                      workspace: p.type === "mcp" ? options.workspace : undefined,
                    })
                  }
                >
                  {en ? "Preview one-page upgrade" : "查看此副本的一页式升级预览"}
                </Button>
              </div>
            );
          }}
          renderPackageControls={({ pkg: p, options, edit, current }) =>
            p.id === pin.id ? null : (
              <>
                {!!p.skillInstances?.length && p.skillInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local Skill copies" : "本机 Skill 副本"}>
                    {p.skillInstances.map((row) => (
                      <li key={row.localId}>
                        <code>{row.localId}</code> <small>v{row.base.version}</small>
                        <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>
                          {en ? "Select copy" : "选择此副本"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {(() => {
                  const skillUpgradeId = p.type === "skill" ? upgradeLocalIdFor(p, latestPreview) : undefined;
                  return skillUpgradeId ? (
                    <Button
                      size="small"
                      disabled={!current}
                      onClick={() =>
                        openUpgrade({
                          pin: { id: p.id, version: p.version, commit: p.commit },
                          localId: skillUpgradeId,
                          resourceType: "skill",
                        })
                      }
                    >
                      {en ? "Preview Skill upgrade" : "查看此副本的升级预览"}
                    </Button>
                  ) : null;
                })()}
                {!!p.mcpInstances?.length && p.mcpInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local MCP copies" : "本机 MCP 副本"}>
                    {p.mcpInstances.map((row) => (
                      <li key={row.localId}>
                        <code>{row.localId}</code> <small>v{row.base.version}</small>
                        <Button
                          size="small"
                          onClick={() => edit({ ...options, workspace: undefined, localIds: { ...options.localIds, [p.id]: row.localId } })}
                        >
                          {en ? "Select copy" : "选择此副本"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {(() => {
                  const mcpUpgradeId = p.type === "mcp" ? upgradeLocalIdFor(p, latestPreview) : undefined;
                  return mcpUpgradeId ? (
                    <Button
                      size="small"
                      disabled={!current}
                      onClick={() =>
                        openUpgrade({
                          pin: { id: p.id, version: p.version, commit: p.commit },
                          localId: mcpUpgradeId,
                          resourceType: "mcp",
                          workspace: options.workspace,
                        })
                      }
                    >
                      {en ? "Preview MCP upgrade" : "查看此副本的升级预览"}
                    </Button>
                  ) : null;
                })()}
                {!!p.identityInstances?.length && p.identityInstances.length > 1 && (
                  <ul className="market-skill-copies" aria-label={en ? "Local identity copies" : "本机身份模板副本"}>
                    {p.identityInstances.map((row) => (
                      <li key={row.localId}>
                        <code>{row.localId}</code> <small>v{row.base.version}</small>
                        <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>
                          {en ? "Select copy" : "选择此副本"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {(() => {
                  const identityUpgradeId = p.type === "identity_template" ? upgradeLocalIdFor(p, latestPreview) : undefined;
                  return identityUpgradeId ? (
                    <Button
                      size="small"
                      disabled={!current}
                      onClick={() =>
                        openUpgrade({
                          pin: { id: p.id, version: p.version, commit: p.commit },
                          localId: identityUpgradeId,
                          resourceType: "identity_template",
                        })
                      }
                    >
                      {en ? "Preview identity upgrade" : "查看此身份副本的升级预览"}
                    </Button>
                  ) : null;
                })()}
              </>
            )
          }
          renderResultActions={(p) => (
            <>
              {p.type === "secretary_template" &&
                p.targets
                  .filter((t) => t.kind === "secretary")
                  .map((t) => (
                    <span key={`sec-handoff-${t.id}`} className="market-result-handoff">
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => {
                          const firstTask = `你好，请先简要介绍你的岗位职责与协作方式，然后帮我梳理今天最重要的 3 件事并给出执行建议。（${p.name || t.id}首条任务）`;
                          void bridge
                            ?.invoke("shell.navigate", {
                              pageId: "written-chat",
                              section: "chat",
                              secretaryId: t.id,
                              action: "enable-and-chat",
                              firstTask,
                            })
                            .catch(() => undefined);
                        }}
                      >
                        {en ? "Enable & send first task" : "去启用并发送首条任务"}
                      </Button>
                      <Button
                        size="small"
                        onClick={() => {
                          void bridge
                            ?.invoke("shell.navigate", {
                              pageId: "written-secretary",
                              section: "secretary",
                              secretaryId: t.id,
                              tab: "mine",
                            })
                            .catch(() => undefined);
                        }}
                      >
                        {en ? "Open secretary profile" : "查看秘书档案"}
                      </Button>
                    </span>
                  ))}
              {p.type === "group_template" &&
                p.targets
                  .filter((t) => t.kind === "group-template")
                  .map((t) => (
                    <Button
                      key={`tpl-handoff-${t.id}`}
                      size="small"
                      variant="primary"
                      onClick={() => {
                        const firstTask = `各位好，我们先做一次快速开场对齐：请各自简要说明你在「${p.name || t.id}」中的分工边界，并由负责人给出首轮推进步骤。`;
                        void bridge
                          ?.invoke("shell.navigate", {
                            pageId: "written-templates",
                            section: "templates",
                            tab: "mine",
                            itemId: t.id,
                            action: "instantiate-template",
                            firstTask,
                          })
                          .catch(() => undefined);
                      }}
                    >
                      {en ? "Create group & try it" : "去创建项目组并试用"}
                    </Button>
                  ))}
              {p.type === "channel" && (
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => {
                    void bridge
                      ?.invoke("shell.navigate", {
                        pageId: "written-secretary",
                        section: "secretary",
                        tab: "channels",
                      })
                      .catch(() => undefined);
                  }}
                >
                  {en ? "Configure channel" : "前往外部渠道配置"}
                </Button>
              )}
              {p.targets
                .filter((t) => t.kind === "skill" || t.kind === "mcp")
                .map((t) => (
                  <Button
                    key={`hand-handoff-${t.kind}-${t.id}`}
                    size="small"
                    variant="primary"
                    onClick={() => {
                      void bridge
                        ?.invoke("shell.navigate", {
                          pageId: "plugin-shiko-hand-of-ai",
                          itemId: t.id,
                          tab: t.kind,
                        })
                        .catch(() => undefined);
                    }}
                  >
                    {en ? "Open in Hand of AI" : "前往 AI之手 查看"}
                  </Button>
                ))}
              {p.targets
                .filter((t) => t.kind === "gateway")
                .map((t) => (
                  <Button
                    key={`gate-handoff-${t.id}`}
                    size="small"
                    variant="primary"
                    onClick={() => {
                      void bridge
                        ?.invoke("shell.navigate", {
                          pageId: "plugin-shiko-gate-of-ai",
                          itemId: t.id,
                        })
                        .catch(() => undefined);
                    }}
                  >
                    {en ? "Open in Gate of AI" : "前往 万径通AI 启用"}
                  </Button>
                ))}
              {p.id === pin.id && assessmentType && (
                <span className="market-result-eval-actions">
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => openMarketEvaluation({ id: p.id, version: p.version, commit: p.commit }, "run")}
                  >
                    {en ? "Run evaluation" : "运行情景评测"}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    onClick={() => openMarketEvaluation({ id: p.id, version: p.version, commit: p.commit }, "import")}
                  >
                    {en ? "Submit existing eval" : "提交已有评测"}
                  </Button>
                </span>
              )}
              {p.targets
                .filter((t) => t.kind === "skill")
                .map((t) => (
                  <Button key={t.id} size="small" onClick={() => setSkillAction({ mode: "contribution", localId: t.id })}>
                    {en ? "Select contribution changes" : "选取贡献改动"}
                  </Button>
                ))}
              {p.targets
                .filter((t) => t.kind === "mcp")
                .map((t) => (
                  <Button
                    key={t.id}
                    size="small"
                    onClick={() => setFieldAction({ resource: "mcp", mode: "contribution", localId: t.id })}
                  >
                    {en ? "Select MCP changes" : "选取 MCP 贡献改动"}
                  </Button>
                ))}
              {p.targets
                .filter((t) => t.kind === "identity")
                .map((t) => (
                  <Button
                    key={t.id}
                    size="small"
                    onClick={() => setFieldAction({ resource: "identity", mode: "contribution", localId: t.id })}
                  >
                    {en ? "Select identity changes" : "选取身份贡献改动"}
                  </Button>
                ))}
            </>
          )}
        />
      </div>
    </>
  );
}
