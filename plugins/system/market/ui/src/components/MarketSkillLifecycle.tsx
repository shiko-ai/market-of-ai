import { useEffect, useState } from "react";
import { Button, useUiBridge, useUiLocale } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { SkillContribution, SkillContributionPreview, SkillHunk } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketContributionOutput } from "./MarketContributionOutput.js";
import { MarketOnePageUpgradePreview } from "./MarketOnePageUpgradePreview.js";

export type SkillAction =
  | { localId: string; mode: "merge"; target: MarketPin; expectedBase?: MarketPin }
  | { localId: string; mode: "contribution" };

function Diff({ hunk, en }: { hunk: SkillHunk; en: boolean }) {
  return (
    <div className="market-skill-diff">
      <section>
        <h4>{en ? "Published base" : "封存基线"}</h4>
        <pre>{hunk.base || (en ? "(empty)" : "（空）")}</pre>
      </section>
      <section>
        <h4>{en ? "Local change" : "所改内容"}</h4>
        <pre>{hunk.upstream || (en ? "(empty)" : "（空）")}</pre>
      </section>
    </div>
  );
}

export function MarketSkillLifecycle({
  action,
  onClose,
  onApplied,
  onBusy,
  onContribution,
  onViewLocalIdentity,
  closeLabel,
  inline = false,
}: {
  action: SkillAction;
  onClose?: () => void;
  onApplied?: () => void;
  onBusy: (busy: boolean) => void;
  onContribution?: () => void;
  onViewLocalIdentity?: (localId: string) => void;
  closeLabel?: string;
  inline?: boolean;
}) {
  const en = useUiLocale().startsWith("en");

  if (action.mode === "merge") {
    return (
      <MarketOnePageUpgradePreview
        pin={action.target}
        localId={action.localId}
        resourceType="skill"
        expectedBase={action.expectedBase}
        closeLabel={closeLabel ?? (en ? "Back to preview" : "返回安装预览")}
        onClose={onClose}
        onApplied={onApplied}
        onBusy={onBusy}
        onViewLocalIdentity={onViewLocalIdentity}
      />
    );
  }

  return (
    <MarketSkillContributionPicker
      action={action}
      onClose={onClose}
      onBusy={onBusy}
      onContribution={onContribution}
      closeLabel={closeLabel ?? (en ? "Back to preview" : "返回安装预览")}
      inline={inline}
    />
  );
}

function MarketSkillContributionPicker({
  action,
  onClose,
  onBusy,
  onContribution,
  closeLabel,
  inline,
}: {
  action: Extract<SkillAction, { mode: "contribution" }>;
  onClose?: () => void;
  onBusy: (busy: boolean) => void;
  onContribution?: () => void;
  closeLabel: string;
  inline: boolean;
}) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const [preview, setPreview] = useState<SkillContributionPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState("");

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setPreview(undefined);
    setError("");
    setSelected([]);
    setOutput("");
    void bridge
      .invoke<SkillContributionPreview>("market.skills.contributionPreview", { localId: action.localId })
      .then((value) => {
        if (live) setPreview(value);
      })
      .catch((value) => {
        if (live) setError(errorText(value));
      });
    return () => {
      live = false;
    };
  }, [action, bridge, attempt]);

  const ready = Boolean(preview && !busy && !error && selected.length > 0);

  async function apply(inShiko = false) {
    if (!preview || !bridge || !ready) return;
    setBusy(true);
    onBusy(true);
    setError("");
    setOutput("");
    try {
      const params = { localId: action.localId, previewId: preview.previewId };
      if (inShiko) {
        await bridge.invoke("market.publish.skillContribution.stage", { ...params, selected });
        onContribution?.();
      } else {
        const result = await bridge.invoke<SkillContribution>("market.skills.contributionExport", {
          ...params,
          selected,
        });
        setOutput(JSON.stringify(result, null, 2) + "\n");
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <section
      className={inline ? "market-pub-subcard" : "market-inspector"}
      aria-label={en ? "Select contribution changes" : "选取贡献改动"}
    >
      {!inline && (
        <header>
          <h2>{en ? "Select contribution changes" : "选取贡献改动"}</h2>
          <p className="market-pin">
            <code>{action.localId}</code>
          </p>
        </header>
      )}
      {error && (
        <p className="market-issue" role="alert">
          {error}
        </p>
      )}
      {!preview && !error && (
        <p role="status">{en ? "Loading approved release and local copy…" : "正在读取已审版本和本机副本…"}</p>
      )}
      {preview && (
        <p className="market-pin">
          {en ? "Target " : "目标 "}
          <code>
            {preview.target.repository}
            {preview.target.path && "/" + preview.target.path}
          </code>
        </p>
      )}
      {preview?.hunks.length === 0 && (
        <p className="market-field-note">
          {en
            ? "No new file changes compared to the published base."
            : "该 Skill 副本相对已发布基线暂无新的文件改动。"}
        </p>
      )}
      {preview?.hunks.map((item) => (
        <article key={item.id} className="market-skill-hunk">
          <h3>
            <code>{item.path}</code>
            {item.line && <small>{en ? ` · Line ${item.line}` : ` · 第 ${item.line} 行`}</small>}
          </h3>
          <Diff hunk={item} en={en} />
          <label className="market-check">
            <input
              type="checkbox"
              disabled={busy}
              checked={selected.includes(item.id)}
              onChange={(event) => {
                setOutput("");
                setSelected(
                  event.target.checked ? [...selected, item.id] : selected.filter((id) => id !== item.id),
                );
              }}
            />
            {en ? "Export this change" : "导出此改动"}
          </label>
        </article>
      ))}
      {output && <MarketContributionOutput localId={action.localId} output={output} />}
      <div className="market-actions">
        {onContribution && (
          <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void apply(true)}>
            {inline
              ? en ? "Stage changes & continue" : "选定改动并继续提交"
              : en ? "Submit selected changes in Shiko" : "在 Shiko 回传所选改动"}
          </Button>
        )}
        <Button
          variant={onContribution ? "quiet" : "primary"}
          busy={busy}
          disabled={!ready}
          onClick={() => void apply()}
        >
          {en ? "Export diff snippet (JSON)" : "导出改动片段（JSON）"}
        </Button>
        {error && (
          <Button disabled={busy} onClick={() => setAttempt((value) => value + 1)}>
            {en ? "Retry preview" : "重新预览"}
          </Button>
        )}
        {onClose && (
          <Button variant="quiet" disabled={busy} onClick={onClose}>
            {closeLabel}
          </Button>
        )}
      </div>
    </section>
  );
}
