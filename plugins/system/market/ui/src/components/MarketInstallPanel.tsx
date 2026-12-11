import { useMemo, useState } from "react";
import { Button, MarketInstallPanel as SharedMarketInstallPanel, useUiBridge, type MarketInstaller } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketInstallResult, MarketPin, MarketPreview, MarketPreviewPackage, MarketRelease } from "@shiko-ai/system-shared/browser";
import { assessmentSubjectType } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketSkillLifecycle, type SkillAction } from "./MarketSkillLifecycle.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import type { MarketPublicationMode } from "./MarketPublicationPanel.js";
import { MarketTemplateDraft } from "./MarketTemplateDraft.js";
import { templateTargets, templateTypes, type TemplateCopy } from "@shiko-ai/system-shared/browser";
import { PURPOSE_LABEL } from "@shiko-ai/system-shared/browser";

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

export function MarketInstallPanel({ pin, subjectMeta, versions, onSelect, active, onCancel, onInstalled, onBusy, onDirtyChange, onAuthorRevision, onSkillContribution, onOpenPublishForCopy, onViewLocalIdentity }: Props) {
  const bridge = useUiBridge();
  const installer = useMemo<MarketInstaller<MarketPreviewPackage> | null>(() => bridge && ({
    preview: request => bridge.invoke<MarketPreview>("market.preview", { ...request }),
    install: request => bridge.invoke<MarketInstallResult>("market.install", { ...request }),
  }), [bridge]);
  const [skillAction, setSkillAction] = useState<SkillAction>();
  const [fieldAction, setFieldAction] = useState<FieldAction>();
  const [draftAction, setDraftAction] = useState<TemplateCopy>();
  const [refreshKey, setRefreshKey] = useState(0);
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
      .then(res => {
        if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
      })
      .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
  };
  function applied() {
    setSkillAction(undefined);
    setFieldAction(undefined);
    setDraftAction(undefined);
    setRefreshKey(key => key + 1);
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
        onSelect={onSelect} onCancel={onCancel} onInstalled={onInstalled} onBusy={onBusy} onDirtyChange={onDirtyChange} formatError={errorText}
        onViewLocal={onViewLocalIdentity ? (target) => {
          if (target.kind === "identity") onViewLocalIdentity(target.id);
        } : undefined}
        onUninstallLocal={bridge ? async (target, uninstallOptions) => {
          if (target.kind !== "identity") {
            throw new Error("请前往对应模块的本地页面或市场中卸载该资源。");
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
        renderTargetOverview={(p) => <>
          {!p.secretarySource && !p.groupSource && !p.identitySource && p.publishedPurpose && <section className="market-purpose-preview" aria-label="模板用途说明">
            <h3>{PURPOSE_LABEL}</h3><p className="market-purpose-text">{p.publishedPurpose}</p>
          </section>}
          {p.id === pin.id && assessmentType && <div className="market-evaluation">
            <h4>情景评测</h4>
            <p className="market-field-note">情景评测作答与报告先保存在本机，完成后可由你自行决定保留本机，或提交为网页私有 / 公开报告。</p>
            <div className="market-actions">
              <Button size="small" variant="primary" onClick={() => openMarketEvaluation(pin, "run")}>开始评测</Button>
              <Button size="small" variant="quiet" onClick={() => openMarketEvaluation(pin, "import")}>提交已有评测</Button>
            </div>
          </div>}
        </>}
        renderInstalledActions={({ target }, { pkg: p, options, edit, totalCopies }) => {
          const selectButton = totalCopies > 1 ? (
            <Button size="small" variant="quiet" onClick={() => edit({
              ...options,
              ...(target.kind === "mcp" ? { workspace: undefined } : {}),
              localIds: { ...options.localIds, [p.id]: target.id },
            })}>选择此副本</Button>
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
            target: { id: p.id, version: p.version, commit: p.commit } })}>查看此副本的升级与差异</Button></div>}
          {p.mcpUpgrade && <div className="market-actions"><Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "mcp", mode: "merge", localId: p.mcpUpgrade!,
            workspace: options.workspace, target: { id: p.id, version: p.version, commit: p.commit } })}>查看此副本的字段升级</Button></div>}
          {p.identityUpgrade && <div className="market-actions"><Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "identity", mode: "merge",
            localId: p.identityUpgrade!, target: { id: p.id, version: p.version, commit: p.commit } })}>查看此身份副本的字段升级</Button></div>}
          {p.templateUpgrade && templateTypes.filter(type => p.type === type).map(type => <div key={type} className="market-actions"><Button size="small" disabled={!current}
            onClick={() => setFieldAction({ resource: type, mode: "merge", localId: p.templateUpgrade!, target: { id: p.id, version: p.version, commit: p.commit } })}>
            查看此模板副本的字段升级</Button></div>)}
        </>}
        renderPackageControls={({ pkg: p, options, edit, current }) => (
          p.id === pin.id ? null : <>
            {!!p.skillInstances?.length && p.skillInstances.length > 1 && <ul className="market-skill-copies" aria-label="本机 Skill 副本">{p.skillInstances.map(row => <li key={row.localId}>
              <code>{row.localId}</code> <small>v{row.base.version}</small>
              <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>选择此副本</Button>
            </li>)}</ul>}
            {p.skillUpgrade && <Button size="small" disabled={!current} onClick={() => setSkillAction({ mode: "merge", localId: p.skillUpgrade!,
              target: { id: p.id, version: p.version, commit: p.commit } })}>查看此副本的升级与差异</Button>}
            {!!p.mcpInstances?.length && p.mcpInstances.length > 1 && <ul className="market-skill-copies" aria-label="本机 MCP 副本">{p.mcpInstances.map(row => <li key={row.localId}>
              <code>{row.localId}</code> <small>v{row.base.version}</small>
              <Button size="small" onClick={() => edit({ ...options, workspace: undefined, localIds: { ...options.localIds, [p.id]: row.localId } })}>选择此副本</Button>
            </li>)}</ul>}
            {p.mcpUpgrade && <Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "mcp", mode: "merge", localId: p.mcpUpgrade!,
              workspace: options.workspace, target: { id: p.id, version: p.version, commit: p.commit } })}>查看此副本的字段升级</Button>}
            {!!p.identityInstances?.length && p.identityInstances.length > 1 && <ul className="market-skill-copies" aria-label="本机身份模板副本">{p.identityInstances.map(row => <li key={row.localId}>
              <code>{row.localId}</code> <small>v{row.base.version}</small>
              <Button size="small" onClick={() => edit({ ...options, localIds: { ...options.localIds, [p.id]: row.localId } })}>选择此副本</Button>
            </li>)}</ul>}
            {p.identityUpgrade && <Button size="small" disabled={!current} onClick={() => setFieldAction({ resource: "identity", mode: "merge",
              localId: p.identityUpgrade!, target: { id: p.id, version: p.version, commit: p.commit } })}>查看此身份副本的字段升级</Button>}
          </>
        )} renderResultActions={p => <>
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
