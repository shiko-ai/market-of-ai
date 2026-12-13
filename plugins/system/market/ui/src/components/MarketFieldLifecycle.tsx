import { useEffect, useState } from "react";
import { Button, useUiBridge, useUiLocale } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPackageType, MarketPin } from "@shiko-ai/system-shared/browser";
import type { McpContribution, McpContributionPreview, McpValue } from "@shiko-ai/system-shared/browser";
import type { IdentityContribution, IdentityContributionPreview } from "@shiko-ai/system-shared/browser";
import {
  templateLabels,
  type TemplateContribution,
  type TemplateContributionPreview,
  type TemplateType,
} from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketContributionOutput } from "./MarketContributionOutput.js";
import { MarketOnePageUpgradePreview } from "./MarketOnePageUpgradePreview.js";

export type FieldAction = (
  | { mode: "merge"; localId: string; target: MarketPin; expectedBase?: MarketPin; workspace?: string }
  | { mode: "contribution"; localId: string }
) & { resource: "identity" | "mcp" | TemplateType };

type ContributionPreview = McpContributionPreview | IdentityContributionPreview | TemplateContributionPreview;

function Value({ title, value, en }: { title: string; value: McpValue; en: boolean }) {
  return (
    <section>
      <h4>{title}</h4>
      <pre>{value === null ? (en ? "Unset" : "未设置") : JSON.stringify(value, null, 2)}</pre>
    </section>
  );
}

function toMarketPackageType(resource: FieldAction["resource"]): MarketPackageType {
  if (resource === "identity") return "identity_template";
  return resource;
}

export function MarketFieldLifecycle({
  action,
  onClose,
  onApplied,
  onBusy,
  onAuthorRevision,
  onViewLocalIdentity,
  closeLabel,
  inline = false,
  stageMode = "revision",
}: {
  action: FieldAction;
  onClose?: () => void;
  onApplied?: () => void;
  onBusy: (busy: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  onViewLocalIdentity?: (localId: string) => void;
  closeLabel?: string;
  inline?: boolean;
  stageMode?: "revision" | "contribution";
}) {
  const en = useUiLocale().startsWith("en");

  if (action.mode === "merge") {
    return (
      <MarketOnePageUpgradePreview
        pin={action.target}
        localId={action.localId}
        resourceType={toMarketPackageType(action.resource)}
        expectedBase={action.expectedBase}
        initialWorkspace={action.workspace}
        closeLabel={closeLabel ?? (en ? "Back to preview" : "返回安装预览")}
        onClose={onClose}
        onApplied={onApplied}
        onBusy={onBusy}
        onViewLocalIdentity={onViewLocalIdentity}
      />
    );
  }

  return (
    <MarketFieldContributionPicker
      action={action}
      onClose={onClose}
      onBusy={onBusy}
      onAuthorRevision={onAuthorRevision}
      closeLabel={closeLabel ?? (en ? "Back to preview" : "返回安装预览")}
      inline={inline}
      stageMode={stageMode}
    />
  );
}

function MarketFieldContributionPicker({
  action,
  onClose,
  onBusy,
  onAuthorRevision,
  closeLabel,
  inline,
  stageMode,
}: {
  action: Extract<FieldAction, { mode: "contribution" }>;
  onClose?: () => void;
  onBusy: (busy: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  closeLabel: string;
  inline: boolean;
  stageMode: "revision" | "contribution";
}) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const mcp = action.resource === "mcp";
  const resourceType = action.resource !== "mcp" && action.resource !== "identity" ? action.resource : undefined;
  const capability = resourceType ? "market.templates" : mcp ? "market.mcps" : "market.identities";
  const [reply, setReply] = useState<ContributionPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setReply(undefined);
    setError("");
    setSelected([]);
    setOutput("");
    const copy = { localId: action.localId, ...(resourceType ? { resourceType } : {}) };
    void bridge
      .invoke<ContributionPreview>(`${capability}.contributionPreview`, copy)
      .then((value) => {
        if (live) setReply(value);
      })
      .catch((value) => {
        if (live) setError(errorText(value));
      });
    return () => {
      live = false;
    };
  }, [action, bridge, attempt, capability, resourceType]);

  const name = resourceType ? templateLabels[resourceType] : mcp ? " MCP " : en ? "Identity" : "身份模板";
  const title = en ? `Select ${name} changes` : `选取${name}贡献改动`;
  const ready = Boolean(reply && !busy && !error && selected.length > 0);

  async function apply(asAuthorRevision = false) {
    if (!ready || !reply || !bridge) return;
    setBusy(true);
    onBusy(true);
    setError("");
    setOutput("");
    try {
      const params = { localId: action.localId, previewId: reply.previewId, ...(resourceType ? { resourceType } : {}) };
      if (asAuthorRevision) {
        const suffix = stageMode === "contribution" ? "Contribution" : "Revision";
        await bridge.invoke(`market.publish.${action.resource}${suffix}.stage`, {
          localId: action.localId,
          previewId: reply.previewId,
          selected,
        });
        onAuthorRevision?.(action.resource);
      } else {
        const result = await bridge.invoke<McpContribution | IdentityContribution | TemplateContribution>(
          `${capability}.contributionExport`,
          { ...params, selected },
        );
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
    <section className={inline ? "market-pub-subcard" : "market-inspector"} aria-label={title}>
      {!inline && (
        <header>
          <h2>{title}</h2>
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
      {!reply && !error && (
        <p role="status">{en ? "Loading published base and local copy…" : "正在读取封存发行和本机副本…"}</p>
      )}
      {reply?.changes.length === 0 && (
        <p className="market-field-note">
          {en
            ? "No new local changes compared to the published base. Edit and save locally first."
            : "该副本相对已发布基线暂无新的改动。请先在本地工作台修改并保存后再来提交更新。"}
        </p>
      )}
      {reply?.changes.map((row) => (
        <article className="market-skill-hunk" key={row.id}>
          <h3>
            <code>{row.path.join(".")}</code>
          </h3>
          <div className="market-skill-diff">
            <Value title={en ? "Published base" : "已发布基线"} value={row.before} en={en} />
            <Value title={en ? "Local change" : "本机改动"} value={row.after} en={en} />
          </div>
          {row.selectable ? (
            <label className="market-check">
              <input
                type="checkbox"
                disabled={busy}
                checked={selected.includes(row.id)}
                onChange={(event) => {
                  setOutput("");
                  setSelected(
                    event.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id),
                  );
                }}
              />
              {en ? "Include this field change" : "包含此字段改动"}
            </label>
          ) : (
            <p className="market-field-note">
              {en ? "This field is not suitable for public export." : "此字段不适合公开导出。"}
            </p>
          )}
        </article>
      ))}
      {output && <MarketContributionOutput localId={action.localId} output={output} />}
      <div className="market-actions">
        {onAuthorRevision && (
          <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void apply(true)}>
            {inline
              ? stageMode === "contribution"
                ? en ? "Stage changes & continue" : "选定改动并继续提建议"
                : en ? "Stage changes & continue" : "选定改动并继续更新"
              : en ? "Stage as author revision" : "作为作者修订"}
          </Button>
        )}
        <Button
          variant={onAuthorRevision ? "quiet" : "primary"}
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
