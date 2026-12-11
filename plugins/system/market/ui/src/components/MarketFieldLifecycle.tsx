import { useEffect, useState } from "react";
import { Button, DirectoryPickerField, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { McpContribution, McpContributionPreview, McpMergeApply, McpMergePreview, McpValue } from "@shiko-ai/system-shared/browser";
import type { IdentityContribution, IdentityContributionPreview, IdentityMergePreview } from "@shiko-ai/system-shared/browser";
import { templateLabels, type TemplateContribution, type TemplateContributionPreview, type TemplateMergePreview, type TemplateType } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { assertAdoptedBase } from "../market-model.js";
import { MarketContributionOutput } from "./MarketContributionOutput.js";
import { SelectField } from "./MarketPublicationForms.js";

export type FieldAction = ({ mode: "merge"; localId: string; target: MarketPin; expectedBase?: MarketPin; workspace?: string }
  | { mode: "contribution"; localId: string }) & { resource: "identity" | "mcp" | TemplateType };
type FieldPreview = McpMergePreview | McpContributionPreview | IdentityMergePreview | IdentityContributionPreview | TemplateMergePreview | TemplateContributionPreview;

function Value({ title, value }: { title: string; value: McpValue }) {
  return <section><h4>{title}</h4><pre>{value === null ? "未设置" : JSON.stringify(value, null, 2)}</pre></section>;
}

export function MarketFieldLifecycle({ action, onClose, onApplied, onBusy, onAuthorRevision, closeLabel = "返回安装预览", inline = false, stageMode = "revision" }: {
  action: FieldAction; onClose?: () => void; onApplied?: () => void; onBusy: (busy: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  closeLabel?: string;
  inline?: boolean;
  stageMode?: "revision" | "contribution";
}) {
  const bridge = useUiBridge();
  const mcp = action.resource === "mcp", resourceType = action.resource !== "mcp" && action.resource !== "identity" ? action.resource : undefined;
  const capability = resourceType ? "market.templates" : mcp ? "market.mcps" : "market.identities";
  const [workspace, setWorkspace] = useState(action.mode === "merge" ? action.workspace : undefined);
  const [reply, setReply] = useState<FieldPreview>();
  const [choices, setChoices] = useState<NonNullable<McpMergeApply["choices"]>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setReply(undefined); setError(""); setChoices({}); setSelected([]); setOutput("");
    const copy = { localId: action.localId, ...(resourceType ? { resourceType } : {}) };
    const args = action.mode === "merge" ? { ...copy, target: action.target, ...(mcp ? { workspace } : {}) } : copy;
    const method = capability + (action.mode === "merge" ? ".mergePreview" : ".contributionPreview");
    const timer = window.setTimeout(() => {
      void bridge.invoke<FieldPreview>(method, args)
        .then(value => {
          if (action.mode === "merge" && "fields" in value) assertAdoptedBase(action.expectedBase, value.base);
          if (live) setReply(value);
        })
        .catch(value => { if (live) setError(errorText(value)); });
    }, workspace ? 160 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [action, bridge, attempt, workspace, capability, mcp, resourceType]);

  const merge = reply && "fields" in reply ? reply : undefined;
  const contribution = reply && "changes" in reply ? reply : undefined;
  const name = resourceType ? templateLabels[resourceType] : mcp ? " MCP " : "身份模板";
  const title = action.mode === "merge" ? `${name.trimStart()}升级预览` : `选取${name}贡献改动`;
  const workspacePlan = merge && "requiresWorkspace" in merge ? merge : undefined;
  const needsWorkspace = !!workspacePlan?.requiresWorkspace && !workspacePlan.workspace;
  const ready = !!reply && !busy && !error && (merge
    ? !needsWorkspace && merge.fields.every(field => field.kind === "upstream" || field.kind === "local" || !!choices[field.id])
    : selected.length > 0);

  async function apply(asAuthorRevision = false) {
    if (!ready || !reply || !bridge) return;
    setBusy(true); onBusy(true); setError(""); setOutput("");
    try {
      const params = { localId: action.localId, previewId: reply.previewId, ...(resourceType ? { resourceType } : {}) };
      if (action.mode === "merge") {
        await bridge.invoke(capability + ".mergeApply", { ...params, target: action.target, ...(mcp ? { workspace } : {}), choices });
        onApplied?.();
      } else if (asAuthorRevision) {
        const suffix = stageMode === "contribution" ? "Contribution" : "Revision";
        await bridge.invoke(`market.publish.${action.resource}${suffix}.stage`, { localId: action.localId, previewId: reply.previewId, selected });
        onAuthorRevision?.(action.resource);
      } else {
        const result = await bridge.invoke<McpContribution | IdentityContribution | TemplateContribution>(capability + ".contributionExport", { ...params, selected });
        setOutput(JSON.stringify(result, null, 2) + "\n");
      }
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); onBusy(false); }
  }

  return <section className={inline ? "market-pub-subcard" : "market-inspector"} aria-label={title}>
    {!inline && <header><h2>{title}</h2><p className="market-pin"><code>{action.localId}</code></p></header>}
    {error && <p className="market-issue" role="alert">{error}</p>}
    {!reply && !error && <p role="status">正在读取封存发行和本机副本…</p>}
    {merge && <p className={merge.status === "no-base" ? "market-issue" : "market-field-note"}>
      {merge.status === "no-base" ? "基线不可用。逐字段选择，或另装一个副本。" :
        (merge.status === "fast-forward" ? "本机与基线一致" : "字段三方合并") + " · " + merge.base?.version + " → " + merge.target.version}
    </p>}
    {mcp && action.mode === "merge" && (needsWorkspace || workspace !== undefined || workspacePlan?.workspace) &&
      <DirectoryPickerField title="本机工作目录" value={workspace ?? workspacePlan?.workspace ?? ""}
        onChange={value => { setReply(undefined); setWorkspace(value); }}/>}
    {merge?.fields.length === 0 && <p>无需调整字段即可更新封存基线。</p>}
    {merge?.fields.map(row => <article className="market-skill-hunk" key={row.id}>
      <h3><code>{row.path.join(".")}</code></h3>
      <div className="market-skill-diff"><Value title="封存基线" value={row.base}/><Value title="本机" value={row.local}/>
        <Value title="上游新版" value={row.upstream}/></div>
      <SelectField label="处理此字段" disabled={busy} value={choices[row.id] ??
        (row.kind === "local" ? "keep-local" : row.kind === "upstream" ? "use-upstream" : "")}
        options={[{ value: "", label: "请选择", disabled: true },
          { value: "keep-local", label: "保留本机" }, { value: "use-upstream", label: "采用上游" }]}
        onChange={choice => setChoices({ ...choices, [row.id]: choice as "keep-local" | "use-upstream" })}/>
    </article>)}
    {contribution?.changes.length === 0 && <p className="market-field-note">该副本相对已发布基线暂无新的改动。请先在本地工作台修改并保存后再来提交更新。</p>}
    {contribution?.changes.map(row => <article className="market-skill-hunk" key={row.id}>
      <h3><code>{row.path.join(".")}</code></h3>
      <div className="market-skill-diff"><Value title="已发布基线" value={row.before}/><Value title="本机改动" value={row.after}/></div>
      {row.selectable ? <label className="market-check"><input type="checkbox" disabled={busy} checked={selected.includes(row.id)}
        onChange={event => { setOutput(""); setSelected(event.target.checked ? [...selected, row.id] : selected.filter(id => id !== row.id)); }}/>
        包含此字段改动</label> : <p className="market-field-note">此字段不适合公开导出。</p>}
    </article>)}
    {output && <MarketContributionOutput localId={action.localId} output={output}/>}
    <div className="market-actions">
      {action.mode === "contribution" && onAuthorRevision && (
        <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void apply(true)}>
          {inline ? (stageMode === "contribution" ? "选定改动并继续提建议" : "选定改动并继续更新") : "作为作者修订"}
        </Button>
      )}
      <Button variant={action.mode === "contribution" && onAuthorRevision ? "quiet" : "primary"} busy={busy} disabled={!ready} onClick={() => void apply()}>
        {action.mode === "merge" ? "应用升级" : "导出改动片段（JSON）"}
      </Button>
      {error && <Button disabled={busy} onClick={() => setAttempt(value => value + 1)}>重新预览</Button>}
      {onClose && <Button variant="quiet" disabled={busy} onClick={onClose}>{closeLabel}</Button>}
    </div>
  </section>;
}
