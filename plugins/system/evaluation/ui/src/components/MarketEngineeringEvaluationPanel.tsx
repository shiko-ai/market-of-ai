import { useEffect, useRef, useState } from "react";
import { Button, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { EngineeringOptions, EngineeringRun } from "../../../src/market-engineering-contract.js";
import { errorText } from "../identity-model.js";
import { SelectField } from "./EvalFormFields.js";
import { scoreLabels, verdictLabels } from "./evaluation-labels.js";

const activeRun = (run?: EngineeringRun | null) =>
  run?.status === "preparing" || run?.status === "running" || run?.status === "grading";
const stateLabels = {
  preparing: "正在准备工作区", running: "正在作答", grading: "正在验收与评分",
  completed: "评测已完成", failed: "评测未完成", cancelled: "评测已取消",
} satisfies Record<EngineeringRun["status"], string>;

interface Props {
  pin: MarketPin;
  subjectName: string;
  backLabel?: string;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
}

function EngineeringReport({ report }: { report: NonNullable<EngineeringRun["report"]> }) {
  const participationLabel = { lead: "负责人", assigned: "受派执行", standby: "待命" };
  const standby = report.members?.filter(member => member.participation === "standby").length ?? 0;
  const passed = report.checks.filter(check => check.status === "passed").length;
  return <>
    <h4>工程评测报告</h4>
    <p><strong>程序检查{report.passed ? "通过" : "未通过"}</strong> · 通过 {passed} / {report.checks.length} 项</p>
    {report.branch && <div className="market-engineering-branch">
      <h4>远端交付分支</h4>
      <p><code>{report.branch.name}</code></p>
      <dl>
        <dt>交付提交</dt><dd><code>{report.branch.commit}</code></dd>
        {report.branch.mainCommit && <><dt>远端 main</dt><dd><code>{report.branch.mainCommit}</code></dd></>}
      </dl>
    </div>}
    <details className="market-engineering-checks">
      <summary>逐项检查与证据</summary>
      <ul>{report.checks.map(check => <li key={check.id}>
        <strong>{check.status === "passed" ? "通过" : "失败"}</strong> · <code>{check.id}</code>
        {check.evidence && <pre>{check.evidence}</pre>}
      </li>)}</ul>
    </details>
    <h4>裁判结论</h4>
    <p><strong>{verdictLabels[report.verdict] ?? report.verdict}</strong> · {report.scoreScale} 分制</p>
    <p className="market-purpose-text">{report.summary}</p>
    <dl className="market-evaluation-scores">{Object.entries(scoreLabels).map(([name, label]) =>
      <div key={name}><dt>{label}</dt><dd>{report.scores[name] ?? "未观察到"}</dd></div>)}</dl>
    <p className="market-field-note">参评成员 {report.memberCount} 人{standby > 0 && `（其中 ${standby} 人待命）`} · 裁判模型 {report.judgeModel}</p>
    {!!report.members?.length && <details className="market-engineering-checks">
      <summary>查看 {report.members.length} 位成员的会话与交付</summary>
      <ul>{report.members.map(member => <li key={member.id}>
        <strong>{member.name}</strong>{member.participation && ` · ${participationLabel[member.participation]}`} · {member.model}
        <p className="market-purpose-text">{member.summary}</p>
        <small>会话 <code>{member.sessionId}</code></small>
        {member.nativeSessionId && <p><small>原生会话 <code>{member.nativeSessionId}</code></small></p>}
      </li>)}</ul>
    </details>}
    <details><summary>本机完整报告</summary><code>{report.reportPath}</code></details>
  </>;
}

export function MarketEngineeringEvaluationPanel({ pin, subjectName, backLabel = "返回安装预览", onClose, onBusy }: Props) {
  const bridge = useUiBridge();
  const [options, setOptions] = useState<EngineeringOptions>();
  const [run, setRun] = useState<EngineeringRun | null>(null);
  const [selection, setSelection] = useState("");
  const [newAttempt, setNewAttempt] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const mounted = useRef(false);
  const locked = useRef(false);
  const epoch = useRef(0);
  const attempt = useRef<{ key: string; requestId: string } | null>(null);
  const scenario = options?.scenarios.find(item => item.id === selection) ?? options?.scenarios[0];
  const running = activeRun(run);
  const runId = run?.id;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setError("");
    void bridge.invoke<EngineeringOptions>("evaluation.engineering.inspect", { pin }).then(result => {
      if (!live) return;
      setOptions(result);
      setRun(result.latest);
    }, cause => { if (live) setError(errorText(cause)); });
    return () => { live = false; };
  }, [bridge, pin, reload]);

  useEffect(() => {
    if (!bridge || !runId || !running) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const generation = epoch.current;
      try {
        const next = await bridge.invoke<EngineeringRun>("evaluation.engineering.get", { pin, id: runId });
        if (!live) return;
        if (generation === epoch.current && !locked.current) {
          setRun(next);
          setError("");
          if (!activeRun(next)) return;
        }
      } catch (cause) {
        if (live && generation === epoch.current && !locked.current) setError(errorText(cause));
      }
      if (live) timer = setTimeout(poll, 1800);
    };
    timer = setTimeout(poll, 600);
    return () => { live = false; clearTimeout(timer); };
  }, [bridge, pin, runId, running]);

  async function changeRun(command: "start" | "cancel") {
    if (!bridge || locked.current || (command === "start" ? !scenario || running : !runId || !running)) return;
    locked.current = true;
    ++epoch.current;
    setError("");
    setBusy(true);
    onBusy(true);
    try {
      let next: EngineeringRun;
      if (command === "cancel") {
        next = await bridge.invoke<EngineeringRun>("evaluation.engineering.cancel", { pin, id: runId });
      } else {
        const key = JSON.stringify([pin, scenario!.id, scenario!.commit, scenario!.judge]);
        if (attempt.current?.key !== key) attempt.current = { key, requestId: crypto.randomUUID() };
        next = await bridge.invoke<EngineeringRun>("evaluation.engineering.start", {
          pin, scenarioId: scenario!.id, scenarioCommit: scenario!.commit, judge: scenario!.judge, requestId: attempt.current.requestId,
        });
        attempt.current = null;
      }
      if (mounted.current) { setRun(next); setNewAttempt(false); }
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      locked.current = false;
      if (mounted.current) { setBusy(false); onBusy(false); }
    }
  }

  return <section className="market-inspector market-evaluation" aria-label="工程情景评测">
    <h2>运行工程评测</h2>
    <p className="market-purpose-text">{subjectName}</p>
    <p className="market-field-note">工程评测在隔离的本地 Git 与浏览器环境中运行，完整报告与交付分支保存在本机（暂不提交到线上公开档案）。</p>
    <div className="market-evaluation-run">
      {!options && !error && <p role="status">正在核对工程题与本机场次…</p>}
      {options && (!run || newAttempt) && (scenario ? <>
        <SelectField label="选择工程题" value={scenario.id} disabled={busy} onChange={setSelection}
          options={options.scenarios.map(item => ({ value: item.id, label: item.name + " · v" + item.version }))}/>
        <details key={scenario.commit + scenario.id}><summary>题面与裁判版本</summary>
          <p>题面 {scenario.id} · v{scenario.version}</p><code>{scenario.commit}</code>
          <p>裁判 {scenario.judge.id} · v{scenario.judge.version}</p><code>{scenario.judge.commit}</code>
        </details>
        <Button size="small" variant="primary" busy={busy} onClick={() => void changeRun("start")}>开始工程评测</Button>
      </> : <p role="status">当前目录没有适用于这个参评对象的工程题。</p>)}
      {run && !newAttempt && <>
        <h3>{run.scenario.name}</h3>
        <p role={run.status === "failed" ? "alert" : "status"}><strong>{stateLabels[run.status]}</strong> {run.message}</p>
        {run.progress && run.progress.total > 0 && running && <p>成员会话完成 {run.progress.completed} / {run.progress.total}</p>}
        {run.report && <EngineeringReport report={run.report}/>}
        <details><summary>场次与工作区</summary><p>场次 <code>{run.id}</code></p>
          <p>题面 {run.scenario.id} · v{run.scenario.version}</p><code>{run.scenario.commit}</code>
          <p>裁判 {run.scenario.judge.id} · v{run.scenario.judge.version}</p><code>{run.scenario.judge.commit}</code>
          {run.workspace && <p>工作区 <code>{run.workspace}</code></p>}
        </details>
        {running ? <>
          <p className="market-field-note">返回市场后，仍可在此参评对象下查看进度与报告。</p>
          <Button size="small" variant="quiet" disabled={busy} onClick={() => void changeRun("cancel")}>取消本次评测</Button>
        </> : options?.scenarios.length ? <Button size="small" disabled={busy}
          onClick={() => { setNewAttempt(true); setError(""); }}>再做一场</Button> : null}
      </>}
      {error && <p role="alert">{error}</p>}
      {error && !running && <Button size="small" disabled={busy}
        onClick={() => setReload(value => value + 1)}>重新读取工程评测</Button>}
      <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>{backLabel}</Button>
    </div>
  </section>;
}
