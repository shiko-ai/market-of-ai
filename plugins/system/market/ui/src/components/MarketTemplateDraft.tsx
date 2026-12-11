import { useEffect, useState } from "react";
import { Button, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { TemplateCopy } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";

type Draft = { previewId: string; fields: string[]; document: Record<string, unknown> };

export function MarketTemplateDraft({ copy, onClose, onApplied, onBusy }: {
  copy: TemplateCopy; onClose: () => void; onApplied: () => void; onBusy: (busy: boolean) => void;
}) {
  const bridge = useUiBridge();
  const [draft, setDraft] = useState<Draft>();
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setDraft(undefined); setError("");
    void bridge.invoke<Draft>("market.templates.draftPreview", { ...copy }).then(value => {
      if (!live) return;
      setDraft(value);
      setInput(JSON.stringify(value.document, null, 2));
    }).catch(failure => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [bridge, copy, attempt]);

  async function save() {
    if (!draft || !bridge || busy) return;
    setBusy(true); onBusy(true); setError("");
    try {
      await bridge.invoke("market.templates.draftSave", { ...copy, previewId: draft.previewId, document: JSON.parse(input) });
      onApplied();
    } catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); onBusy(false); }
  }

  return <section className="market-inspector" aria-label="编辑公开模板字段">
    <header><h2>编辑公开模板字段</h2><p className="market-pin"><code>{copy.localId}</code></p></header>
    {error && <p className="market-issue" role="alert">{error}</p>}
    {!draft && !error && <p role="status">正在读公开模板…</p>}
    {draft && <label className="sp-field">
      <span className="sp-field-label">公开字段 JSON</span>
      <span className="market-field-note">{draft.fields.join("、")}</span>
      <textarea className="sp-input" rows={12} value={input} onChange={event => setInput(event.target.value)} disabled={busy}/>
    </label>}
    <div className="market-actions">
      <Button variant="primary" busy={busy} disabled={!draft || busy} onClick={() => void save()}>保存公开字段</Button>
      {error && <Button disabled={busy} onClick={() => setAttempt(value => value + 1)}>重新读取</Button>}
      <Button variant="quiet" disabled={busy} onClick={onClose}>返回安装预览</Button>
    </div>
  </section>;
}
