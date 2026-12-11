import { useEffect, useId, useRef, useState } from "react";
import { PLATFORM_ACCOUNT_CHANGED_EVENT } from "@vortex-of-ai/ai-law-contracts";
import { Button, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { MarketSecretaryEvaluation, SecretaryEvaluationVisibility } from "../../../src/market-secretary-evaluation.js";
import { MarketEvaluationCost } from "./MarketEvaluationCost.js";
import { errorText } from "../identity-model.js";
import { MarketSecretaryRunPanel, type RunBackend } from "./MarketSecretaryRunPanel.js";
import type { EvaluationSubjectMeta } from "./scenario-recommendations.js";

export type EvaluationOptions = Awaited<ReturnType<MarketSecretaryEvaluation["inspect"]>>;
export type EvaluationMode = "run" | "import";
type Prepared = Awaited<ReturnType<MarketSecretaryEvaluation["prepare"]>>;
type Receipt = Awaited<ReturnType<MarketSecretaryEvaluation["submit"]>>;
type Confirmation = Awaited<ReturnType<MarketSecretaryEvaluation["confirmPreview"]>>;

export function MarketSecretaryEvaluationPanel({ pin, mode, subjectMeta, backLabel = "返回安装预览", drawerMode = false, onBusy, onClose }: { pin: MarketPin; mode: EvaluationMode; subjectMeta?: EvaluationSubjectMeta; backLabel?: string; drawerMode?: boolean; onBusy: (busy: boolean) => void; onClose: () => void }) {
  const bridge = useUiBridge();
  const formId = useId();
  const [options, setOptions] = useState<EvaluationOptions>();
  const [refresh, setRefresh] = useState(0);
  const [prepared, setPrepared] = useState<Prepared>();
  const [visibility, setVisibility] = useState<SecretaryEvaluationVisibility>("private");
  const [publicConsent, setPublicConsent] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const accountGeneration = useRef(0);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    void bridge.invoke<EvaluationOptions>("evaluation.secretary.inspect", { subject: pin }).then(
      result => { if (live) { setOptions(result); setLoadError(""); } },
      cause => { if (live) { setOptions(undefined); setLoadError(errorText(cause)); } },
    );
    const off = bridge.onEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, () => {
      ++accountGeneration.current;
      setOptions(undefined);
      setPrepared(undefined);
      setReceipt(undefined);
      setVisibility("private");
      setPublicConsent(false);
      setError("");
      setRefresh(value => value + 1);
    });
    return () => { live = false; ++accountGeneration.current; off(); };
  }, [bridge, pin, refresh]);

  function resetConsent() {
    setVisibility("private");
    setPublicConsent(false);
  }

  function clearSubmission() {
    setPrepared(undefined);
    setReceipt(undefined);
    resetConsent();
    setError("");
  }

  async function prepare(runId?: string, backend: RunBackend = "standard") {
    if (!bridge || busy) return;
    const generation = accountGeneration.current;
    setError("");
    setBusy(true);
    onBusy(true);
    try {
      let result: Prepared;
      if (runId) {
        clearSubmission();
        const method = backend === "workspace" ? "evaluation.engineering.prepareRun" : "evaluation.secretary.prepareRun";
        result = await bridge.invoke<Prepared>(method, { pin, id: runId });
      } else {
        if (!bridge.chooseDirectoryTarget) throw new Error("请用支持本机目录核验的 Shiko 打开评测入口。");
        const directory = await bridge.chooseDirectoryTarget({ createDirectory: false });
        if (!directory || generation !== accountGeneration.current) return;
        clearSubmission();
        result = await bridge.invoke<Prepared>("evaluation.secretary.prepare", { pin, directory });
      }
      if (generation !== accountGeneration.current) return;
      setPrepared(result);
      resetConsent();
      setReceipt(undefined);
    } catch (cause) { if (generation === accountGeneration.current) setError(errorText(cause)); }
    finally { setBusy(false); onBusy(false); }
  }

  async function submit() {
    if (!bridge || busy || !prepared || visibility === "public" && !publicConsent) return;
    const generation = accountGeneration.current;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const result = await bridge.invoke<Confirmation>("evaluation.secretary.confirmPreview", { id: prepared.id, visibility, publicConsent });
      if (generation !== accountGeneration.current) return;
      if (result.status === "reselect") {
        clearSubmission();
        setError(result.message);
      } else {
        setReceipt(result.receipt);
      }
    } catch (cause) {
      if (generation === accountGeneration.current) setError(errorText(cause));
    }
    finally { setBusy(false); onBusy(false); }
  }

  const privateScenario = prepared && "private_scenario_id" in prepared.scenario;
  const isWorkspacePrepared = prepared?.executionMode === "workspace_summary";
  const fileLabels = isWorkspacePrepared
    ? { transcript: "过程摘要", work_artifact: "工作产物", team_board_log: "交接摘要", judge_raw: "原始判词" }
    : { transcript: "原始对话", work_artifact: "工作产物", team_board_log: "交接记录", judge_raw: "原始判词" };
  const missingScenarios = options?.scenarios.length === 0;
  const missingJudge = options?.judges.length === 0;
  const loggedIn = options?.account.state === "logged-in";
  const canChoose = loggedIn && !loadError;
  function signIn() {
    void bridge?.invoke("evaluation.signIn").then(() => setRefresh(value => value + 1), cause => setError(errorText(cause)));
  }
  return <section className="market-inspector market-evaluation" aria-label="情景评测">
    {!drawerMode && <h2>{mode === "run" ? "运行情景评测" : "提交已有评测"}</h2>}
    {!options && !loadError && <p role="status">正在核对题包与裁判…</p>}
    {loadError && <p role="alert">{loadError}</p>}
    {missingScenarios && <p role="status">当前目录没有适用于所选评测对象的情景题。</p>}
    {!!options?.unavailableScenarioCount && <p role="status">有 {options.unavailableScenarioCount} 道题暂时无法核对，可重新核对目录。</p>}
    {missingJudge && <p role="status">当前目录暂无可用裁判。</p>}
    {mode === "import" && (missingScenarios || missingJudge) && <p className="market-field-note">选择已有报告后，将按报告引用的版本核对材料。</p>}
    {mode === "import" && options && !loggedIn && <Button size="small" onClick={signIn}>
      登录市场账号
    </Button>}
    {options && mode === "run" && <MarketSecretaryRunPanel
      key={JSON.stringify([options.account.origin, options.account.user?.id, pin])} pin={pin} subjectMeta={subjectMeta} options={options}
      busy={busy} canPrepare={canChoose && !prepared && !receipt} onPrepare={(id, backend) => void prepare(id, backend)} onSignIn={signIn} onNewRun={clearSubmission}/>}
    {canChoose && <>
      {mode === "import" && <>
        <p className="market-field-note">选择实际情景评测生成的目录。目录内须有裁判报告 report.json、原始对话和工作产物。</p>
        <Button size="small" disabled={busy} onClick={() => void prepare()}>选择评测目录</Button>
      </>}
      {prepared && !receipt && <>
        <ul className="market-evaluation-files">
          {prepared.files.map(file => <li key={file.kind}>
            {fileLabels[file.kind]} · <code>{file.filename}</code> · {file.size_bytes.toLocaleString()} B
          </li>)}
        </ul>
        {isWorkspacePrepared && (
          <p className="market-field-note">
            本场为隔离工作区执行，附带的 <code>transcript.json</code> 与交接记录为执行过程摘要（成员、交接与动作），不参与官方团队参考榜单核验。
          </p>
        )}
        <p className="market-field-note">考题版本 v{prepared.scenario.version} · 裁判：{prepared.judge.name} v{prepared.judge.version}</p>
        <MarketEvaluationCost cost={prepared.cost} coverage={prepared.costCoverage}
          total={prepared.metrics?.cost_amount} currency={prepared.metrics?.cost_currency}/>
        <fieldset className="market-evaluation-visibility" disabled={busy}>
          <legend>可见范围</legend>
          <label><input type="radio" name={formId + "-visibility"} checked={visibility === "private"}
            onChange={resetConsent}/>{privateScenario ? "私有，仅本人可见" : "私有，报告仅本人和管理员可见"}</label>
          {!privateScenario && <>
            <p id={formId + "-public-note"} className="market-field-note">
              {isWorkspacePrepared
                ? "公开前服务端会扫描报告及全部公开材料（含过程摘要、交接摘要与裁判原文），通过脱敏核验后访客均可查看与复用。"
                : "公开前服务端会扫描报告及全部公开材料（含对话记录、交接记录与裁判原文），通过脱敏核验后访客均可查看与复用。"}
            </p>
            <label><input type="radio" name={formId + "-visibility"} aria-describedby={formId + "-public-note"}
              checked={visibility === "public"} onChange={() => setVisibility("public")}/>公开</label>
            {visibility === "public" && <label><input type="checkbox" checked={publicConsent}
              onChange={event => setPublicConsent(event.currentTarget.checked)}/>
              {isWorkspacePrepared
                ? "我同意公开通过脱敏核验的报告、过程摘要、交接摘要、裁判原文与工作产物"
                : "我同意公开通过脱敏核验的报告、对话、交接记录、裁判原文与工作产物"}
            </label>}
          </>}
        </fieldset>
        <Button variant="primary" size="small" busy={busy} disabled={busy || visibility === "public" && !publicConsent}
          onClick={() => void submit()}>{visibility === "public" ? "提交公开评测" : "提交私有评测"}</Button>
      </>}
    </>}
    {loggedIn && receipt && <p role="status">
      {receipt.visibility === "public" ? "已核验并发布公开评测报告" : "已核验并保存私有评测报告"}{" "}
      {bridge?.openExternal && <Button size="small" variant="primary" onClick={() => void bridge.openExternal?.(receipt.reportUrl).catch(cause => setError(errorText(cause)))}>
        {receipt.visibility === "public" ? "在 Web 查看公开报告 ↗" : "在 Web 查看私有报告 ↗"}
      </Button>}
    </p>}
    {error && <p role="alert">{error}</p>}
    <div className="market-actions">
      {!drawerMode && <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>{backLabel}</Button>}
      {(loadError || options?.privateCatalogUnavailable || missingJudge || missingScenarios || !!options?.unavailableScenarioCount || mode === "import" && !canChoose) && <Button size="small" disabled={busy} onClick={() => setRefresh(value => value + 1)}>重新核对</Button>}
    </div>
  </section>;
}
