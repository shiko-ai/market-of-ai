import { useEffect, useState } from "react";
import { Button, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { SkillContribution, SkillContributionPreview, SkillHunk, SkillMergeChoice, SkillMergePreview } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { assertAdoptedBase } from "../market-model.js";
import { MarketContributionOutput } from "./MarketContributionOutput.js";
import { SelectField } from "./MarketPublicationForms.js";

export type SkillAction = { localId: string; mode: "merge"; target: MarketPin; expectedBase?: MarketPin } | { localId: string; mode: "contribution" };

function Diff({ hunk, contribution }: { hunk: SkillHunk; contribution: boolean }) {
  return <div className="market-skill-diff">
    <section><h4>封存基线</h4><pre>{hunk.base || "（空）"}</pre></section>
    {!contribution && <section><h4>本机</h4><pre>{hunk.local || "（空）"}</pre></section>}
    <section><h4>{contribution ? "所改内容" : "上游新版"}</h4><pre>{hunk.upstream || "（空）"}</pre></section>
  </div>;
}

export function MarketSkillLifecycle({ action, onClose, onApplied, onBusy, onContribution, closeLabel = "返回安装预览", inline = false }: {
  action: SkillAction; onClose?: () => void; onApplied?: () => void; onBusy: (busy: boolean) => void;
  onContribution?: () => void;
  closeLabel?: string;
  inline?: boolean;
}) {
  const bridge = useUiBridge();
  const [preview, setPreview] = useState<SkillMergePreview | SkillContributionPreview>();
  const [choices, setChoices] = useState<Record<string, SkillMergeChoice>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState("");
  const contribution = action.mode === "contribution";

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setPreview(undefined); setError(""); setChoices({}); setSelected([]); setOutput("");
    const args = action.mode === "merge" ? { localId: action.localId, target: action.target } : { localId: action.localId };
    void bridge.invoke<SkillMergePreview | SkillContributionPreview>(`market.skills.${contribution ? "contributionPreview" : "mergePreview"}`, args)
      .then(value => {
        if (action.mode === "merge" && "status" in value) assertAdoptedBase(action.expectedBase, value.base);
        if (live) setPreview(value);
      })
      .catch(value => { if (live) setError(errorText(value)); });
    return () => { live = false; };
  }, [action, bridge, contribution, attempt]);

  const ready = !!preview && !busy && !error && (contribution ? selected.length > 0 : preview.hunks.every(h => h.suggested || choices[h.id]));
  async function apply(inShiko = false) {
    if (!preview || !bridge || !ready) return;
    setBusy(true); onBusy(true); setError(""); setOutput("");
    try {
      const params = { localId: action.localId, previewId: preview.previewId };
      if (action.mode === "merge") {
        await bridge.invoke("market.skills.mergeApply", { ...params, target: action.target, choices });
        onApplied?.();
      } else if (inShiko) {
        await bridge.invoke("market.publish.skillContribution.stage", { ...params, selected });
        onContribution?.();
      } else {
        const result = await bridge.invoke<SkillContribution>("market.skills.contributionExport", { ...params, selected });
        setOutput(JSON.stringify(result, null, 2) + "\n");
      }
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); onBusy(false); }
  }

  return <section className={inline ? "market-pub-subcard" : "market-inspector"} aria-label={contribution ? "选取贡献改动" : "Skill 升级预览"}>
    {!inline && <header><h2>{contribution ? "选取贡献改动" : "Skill 升级预览"}</h2><p className="market-pin"><code>{action.localId}</code></p></header>}
    {error && <p className="market-issue" role="alert">{error}</p>}
    {!preview && !error && <p role="status">正在读取已审版本和本机副本…</p>}
    {action.mode === "merge" && preview && "status" in preview && <p className={preview.status === "no-base" ? "market-issue" : "market-field-note"}>
      {preview.status === "no-base" ? "基线不可用。逐文件选择，或返回改用新本机 ID。" :
        `${preview.status === "fast-forward" ? "本机与基线一致" : "三方合并"} · ${preview.base?.version ?? ""} → ${action.target.version}`}
    </p>}
    {contribution && preview && !("status" in preview) && <p className="market-pin">目标 <code>{preview.target.repository}{preview.target.path && "/" + preview.target.path}</code></p>}
    {preview?.hunks.length === 0 && <p className="market-field-note">{contribution ? "该 Skill 副本相对已发布基线暂无新的文件改动。" : "无需调整文件即可更新封存基线。"}</p>}
    {preview?.hunks.map(item => <article key={item.id} className="market-skill-hunk">
      <h3><code>{item.path}</code>{item.line && <small> · 第 {item.line} 行</small>}{!contribution && item.conflict && <small> · 待选择</small>}</h3>
      <Diff hunk={item} contribution={contribution} />
      {contribution ? <label className="market-check"><input type="checkbox" disabled={busy} checked={selected.includes(item.id)}
        onChange={event => { setOutput(""); setSelected(event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id)); }}/>
        导出此改动</label> : <>
        <SelectField label="处理此改动" disabled={busy} value={choices[item.id]?.resolution ?? item.suggested ?? ""}
          options={[{ value: "", label: "请选择", disabled: true },
            { value: "keep-local", label: "保留本机" }, { value: "use-upstream", label: "采用上游" },
            ...(item.kind === "text" ? [{ value: "manual", label: "手动合并" }] : [])]}
          onChange={choice => {
            const resolution = choice as SkillMergeChoice["resolution"];
            setChoices({ ...choices, [item.id]: { resolution, ...(resolution === "manual" ? { text: item.local } : {}) } });
          }}/>
        {choices[item.id]?.resolution === "manual" && <textarea className="sp-input market-skill-editor" aria-label={`${item.path} 合并内容`}
          disabled={busy} value={choices[item.id].text ?? ""}
          onChange={event => setChoices({ ...choices, [item.id]: { resolution: "manual", text: event.target.value } })}/>}
      </>}
    </article>)}
    {output && <MarketContributionOutput localId={action.localId} output={output}/>}
    <div className="market-actions">
      {contribution && onContribution && <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void apply(true)}>
        {inline ? "选定改动并继续提交" : "在 Shiko 回传所选改动"}
      </Button>}
      <Button variant={contribution && onContribution ? "quiet" : "primary"} busy={busy} disabled={!ready} onClick={() => void apply()}>
        {contribution ? "导出改动片段（JSON）" : "应用升级"}
      </Button>
      {error && <Button disabled={busy} onClick={() => setAttempt(value => value + 1)}>重新预览</Button>}
      {onClose && <Button variant="quiet" disabled={busy} onClick={onClose}>{closeLabel}</Button>}
    </div>
  </section>;
}
