import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, Field, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { publishedPurpose } from "@shiko-ai/system-shared/browser";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { PublicPurposeTemplate } from "../../../src/market-purpose-prompt.js";
import { PURPOSE_LABEL, PURPOSE_LENGTH_HINT, templatePurpose } from "@shiko-ai/system-shared/browser";

type Published = NonNullable<ReturnType<typeof publishedPurpose>>;
type Run = { requestId: number; operationId: string; draftKey: string; baselineEditEpoch: number };
let nextRequestId = 0;

export interface PurposeFieldContext {
  draftKey: string;
  formVersion: object;
  publicTemplate: PublicPurposeTemplate;
  publishedPin?: MarketPin;
  strictLength?: boolean;
  label?: string;
}

export function MarketPurposeField({ draftKey, formVersion, publicTemplate, publishedPin, strictLength = true, label = PURPOSE_LABEL, value, onChange }: PurposeFieldContext & {
  value: string; onChange: (value: string) => void;
}) {
  const bridge = useUiBridge();
  const fieldId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const scope = useRef({ draftKey, formVersion, epoch: 0 });
  const active = useRef<Run | undefined>(undefined);
  const open = useRef(true);
  const viewRequest = useRef(0);
  const [available, setAvailable] = useState<boolean>();
  const [generating, setGenerating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [message, setMessage] = useState("");
  const [suggestion, setSuggestion] = useState("");
  const [showDraft, setShowDraft] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [published, setPublished] = useState<Published>();
  const [publishedLoading, setPublishedLoading] = useState(false);
  const purpose = templatePurpose(value);
  const lengthInvalid = strictLength ? !purpose.valid : purpose.count > 240;
  const issue = attempted && purpose.count === 0 ? "请先填写用途说明，再预览市场详情效果。"
    : purpose.count > 0 && lengthInvalid ? PURPOSE_LENGTH_HINT : "";

  useLayoutEffect(() => {
    if (scope.current.formVersion === formVersion && scope.current.draftKey === draftKey) return;
    scope.current = { draftKey, formVersion, epoch: scope.current.epoch + 1 };
    setSuggestion("");
  }, [draftKey, formVersion]);

  useLayoutEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
      viewRequest.current++;
      const pending = active.current;
      active.current = undefined;
      if (pending) void bridge?.invoke("market.publication.cancelPurpose", { operationId: pending.operationId }).catch(() => {});
    };
  }, [bridge, draftKey]);

  useEffect(() => {
    let live = true;
    if (bridge) void bridge.invoke<{ available: boolean }>("market.publication.purposeStatus").then(
      result => { if (live) setAvailable(result.available === true); },
      () => { if (live) setAvailable(false); },
    );
    else setAvailable(false);
    return () => { live = false; };
  }, [bridge]);

  function edit(text: string) {
    scope.current.epoch++;
    setSuggestion("");
    onChange(text);
  }

  async function generate() {
    if (!bridge || !available || active.current || cancelling) return;
    const request: Run = { requestId: ++nextRequestId, operationId: crypto.randomUUID(),
      draftKey, baselineEditEpoch: scope.current.epoch };
    active.current = request;
    setGenerating(true);
    setSuggestion("");
    setMessage("");
    try {
      const result = await bridge.invoke<{ requestId: number; text: string }>("market.publication.summarizePurpose", {
        operationId: request.operationId, requestId: request.requestId, publicTemplate,
      });
      if (active.current !== request || result.requestId !== request.requestId || scope.current.draftKey !== request.draftKey) return;
      if (scope.current.epoch !== request.baselineEditEpoch) setMessage("起草期间已有编辑，已保留你的手稿。");
      else setSuggestion(result.text);
    } catch (error) {
      if (active.current === request) {
        const details = (error as { details?: { code?: string } } | null)?.details;
        if (details?.code === "TOOL_FREE_SUMMARIZER_UNAVAILABLE") setAvailable(false);
        else setMessage(details?.code === "PUBLICATION_PURPOSE_PRIVATE_INPUT"
          ? "请先从公开字段移除本机路径或凭据，手稿已保留。"
          : "起草未完成，手稿已保留。");
      }
    } finally {
      if (active.current === request) {
        active.current = undefined;
        setGenerating(false);
      }
    }
  }

  async function cancel() {
    const request = active.current;
    if (!bridge || !request) return;
    active.current = undefined;
    setGenerating(false);
    setCancelling(true);
    setMessage("正在取消起草…");
    const receipt = await bridge.invoke<{ closed: boolean }>("market.publication.cancelPurpose", { operationId: request.operationId })
      .catch(() => ({ closed: false }));
    if (open.current && scope.current.draftKey === request.draftKey) {
      setMessage(receipt.closed ? "已取消起草，手稿已保留。" : "已停止接收结果，宿主尚未确认关闭。手稿已保留。");
      setCancelling(false);
    }
  }

  async function readPublished() {
    if (!bridge || !publishedPin) return;
    const sequence = ++viewRequest.current;
    setPublishedLoading(true);
    setMessage("");
    try {
      const result = await bridge.invoke<Published>("market.publication.publishedPurpose", { ...publishedPin });
      if (sequence === viewRequest.current && result.commit === publishedPin.commit) setPublished(result);
    } catch {
      if (sequence === viewRequest.current) setMessage("无法读回这份封存版本。");
    } finally {
      if (sequence === viewRequest.current) setPublishedLoading(false);
    }
  }

  function closePreview() {
    viewRequest.current++;
    setPublishedLoading(false);
    setPublished(undefined);
    setShowDraft(false);
  }

  return <div className="market-purpose-field">
    {showDraft ? <section className="market-purpose-preview" aria-label={published ? "已发行原文" : "作者草稿预览（未发布）"}>
      <h3>{published ? "已发行原文（" + published.commit.slice(0, 8) + "）" : "作者草稿预览（未发布）"}</h3>
      <p className="market-purpose-label">{label}</p>
      <p className="market-purpose-text">{published?.summary ?? purpose.text}</p>
      {published && <details><summary>查看 {published.fileName} 原件 · {published.bytes} B</summary><pre>{published.source}</pre></details>}
      <div className="market-actions">
        {published ? <Button size="small" onClick={() => setPublished(undefined)}>返回作者草稿</Button>
          : publishedPin && <Button size="small" busy={publishedLoading} disabled={publishedLoading} onClick={() => void readPublished()}>看已发行版本</Button>}
        <Button size="small" variant="quiet" onClick={closePreview}>返回编辑</Button>
      </div>
    </section> : <>
      <Field label={label} htmlFor={fieldId} required>
        <textarea id={fieldId} ref={field} required rows={4} className="sp-input" value={value} onChange={event => edit(event.target.value)}
          aria-invalid={!!issue} aria-describedby={fieldId + "-hint"} placeholder="写清它适合解决什么任务、能带来什么可核对的结果。"/>
      </Field>
      <div className="market-purpose-hint" id={fieldId + "-hint"}>
        <span>{strictLength ? "写清适合交给它的任务和可核对的结果。建议 24–110 字，模型名本身说明不了用途。" : "写清它适合解决什么场景和用法，方便他人在市场卡片一眼看懂（建议 24–110 字）。"}</span>
        <span className={issue ? "market-issue" : undefined}>{purpose.count} / 240 字</span>
      </div>
      {issue && <p className="market-issue" role="alert">{issue}</p>}
      <div className="market-actions market-purpose-actions">
        {available && !generating && (
          <Button type="button" size="small" className="market-ai-btn" disabled={cancelling} onClick={() => void generate()}>
            ✦ AI 帮我总结
          </Button>
        )}
        {generating && (
          <Button type="button" size="small" className="market-ai-btn" busy onClick={() => void cancel()}>
            正在总结…（点此取消）
          </Button>
        )}
        <Button type="button" size="small" onClick={() => {
          setAttempted(true);
          if (purpose.count) setShowDraft(true);
          else field.current?.focus();
        }}>预览市场卡片效果</Button>
      </div>
      {available === false && <p className="market-purpose-hint">当前本机未配置受限纯文本总结能力，请直接手动填写用途说明。</p>}
      {suggestion && <section className="market-purpose-preview" aria-label="AI 建议">
        <h3>AI 建议</h3><p className="market-purpose-text">{suggestion}</p>
        <Button size="small" onClick={() => edit(suggestion)}>采用这段建议</Button>
      </section>}
    </>}
    {message && <p className="market-purpose-hint" role="status">{message}</p>}
  </div>;
}
