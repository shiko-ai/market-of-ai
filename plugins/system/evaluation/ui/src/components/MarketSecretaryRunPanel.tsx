import { useEffect, useMemo, useRef, useState } from "react";
import { Button, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import { assessmentSubjectType, type MarketPin } from "@shiko-ai/system-shared/browser";
import type { ScenarioLock, ScenarioOption } from "../../../src/market-assessment-library.js";
import type { EngineeringOptions, EngineeringRun } from "../../../src/market-engineering-contract.js";
import type { SecretaryEvaluationRun } from "../../../src/market-secretary-run.js";
import { MarketEvaluationCost } from "./MarketEvaluationCost.js";
import { errorText } from "../identity-model.js";
import type { EvaluationOptions } from "./MarketSecretaryEvaluationPanel.js";
import { SelectField } from "./EvalFormFields.js";
import { scenarioLabels, scoreLabels, verdictLabels } from "./evaluation-labels.js";
import { ScenarioReadmePreview } from "./ScenarioReadmePreview.js";
import {
  matchWorkspaceScenario,
  recommendDesktopScenarios,
  scenarioDomainTags,
  scenarioEffortLabel,
  type EvaluationSubjectMeta,
} from "./scenario-recommendations.js";

export type RunBackend = "standard" | "workspace";

const inProgress = (run?: SecretaryEvaluationRun | null) => run?.state === "answering" || run?.state === "judging";
const workspaceActive = (run?: EngineeringRun | null) =>
  run?.status === "preparing" || run?.status === "running" || run?.status === "grading";
const workspaceStateLabels: Record<EngineeringRun["status"], string> = {
  preparing: "正在准备评测环境",
  running: "正在阅读题目并作答…",
  grading: "已交卷，正在验收与评分…",
  completed: "评测已完成",
  failed: "评测未完成",
  cancelled: "已取消本次评测",
};
const participationLabels = { lead: "负责人", assigned: "受派执行", standby: "待命" } as const;

const scenarioLock = (row: ScenarioOption): ScenarioLock =>
  "private_scenario_id" in row
    ? { id: row.id, version: row.version, privateScenarioId: row.private_scenario_id, contentSha256: row.content_sha256 }
    : { id: row.id, version: row.version, commit: row.commit_sha, ...(row.content_sha256 && { contentSha256: row.content_sha256 }) };
const scenarioKey = (row: ScenarioOption) => JSON.stringify(scenarioLock(row));
const label = (key: string) => scenarioLabels[key] ?? key;
const usesWorkspaceLab = (row: ScenarioOption) =>
  row.scenario_spec?.assessment_profile.environments.some(
    (environment) => environment === "local_git" || environment === "browser",
  ) ?? false;

interface Props {
  pin: MarketPin;
  subjectMeta?: EvaluationSubjectMeta;
  options: EvaluationOptions;
  busy: boolean;
  canPrepare: boolean;
  onPrepare: (id: string, backend: RunBackend) => void;
  onSignIn: () => void;
  onNewRun: () => void;
}

export function MarketSecretaryRunPanel({
  pin,
  subjectMeta,
  options,
  busy,
  canPrepare,
  onPrepare,
  onSignIn,
  onNewRun,
}: Props) {
  const bridge = useUiBridge();
  const subjectType = assessmentSubjectType(pin.id);
  const supportsWorkspaceLab = subjectType === "identity" || subjectType === "team";

  const [selection, setSelection] = useState("");
  const [scope, setScope] = useState("all");
  const [track, setTrack] = useState("");
  const [focus, setFocus] = useState("");
  const [selectedEquipment, setEquipment] = useState<{ key: string; value: string }>();
  const [standardRun, setStandardRun] = useState<SecretaryEvaluationRun | null>();
  const [workspaceOptions, setWorkspaceOptions] = useState<EngineeringOptions | null>();
  const [workspaceError, setWorkspaceError] = useState("");
  const [workspaceRun, setWorkspaceRun] = useState<EngineeringRun | null>();
  const [activeBackend, setActiveBackend] = useState<RunBackend | null>(null);
  const [newAttempt, setNewAttempt] = useState(false);
  const [reload, setReload] = useState(0);
  const [command, setCommand] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const locked = useRef(false);
  const attempt = useRef<{ key: string; id: string } | null>(null);

  const testedScenarioIds = useMemo(() => {
    const ids = new Set<string>();
    if (standardRun?.state === "ready") ids.add(standardRun.scenario.id);
    if (workspaceRun?.status === "completed") ids.add(workspaceRun.scenarioId);
    return ids;
  }, [standardRun, workspaceRun]);

  const recommendedScenarios = useMemo(
    () => recommendDesktopScenarios(subjectMeta, subjectType, options.scenarios, testedScenarioIds, 3),
    [subjectMeta, subjectType, options.scenarios, testedScenarioIds],
  );

  const scoped = options.scenarios.filter(
    (row) => scope === "all" || (scope === "private") === ("private_scenario_id" in row),
  );
  const tracks = [
    ...new Set(
      scoped
        .filter((row) => !focus || row.scenario_spec?.assessment_profile.focus_tags.includes(focus))
        .flatMap((row) => (row.scenario_spec ? [row.scenario_spec.assessment_profile.track] : [])),
    ),
  ];
  const focuses = [
    ...new Set(
      scoped
        .filter((row) => !track || row.scenario_spec?.assessment_profile.track === track)
        .flatMap((row) => row.scenario_spec?.assessment_profile.focus_tags ?? []),
    ),
  ];
  const scenarios = scoped.filter(
    (row) =>
      (!track || row.scenario_spec?.assessment_profile.track === track) &&
      (!focus || row.scenario_spec?.assessment_profile.focus_tags.includes(focus)),
  );

  const defaultScenario =
    recommendedScenarios.find((entry) => scenarios.includes(entry.scenario))?.scenario ?? scenarios[0];
  const scenario = scenarios.find((row) => scenarioKey(row) === selection) ?? defaultScenario;

  const [rubric, setRubric] = useState<{
    key: string;
    judge?: EvaluationOptions["judges"][number] & { scenario_readme_markdown?: string };
    error?: string;
  }>();
  const [workspaceReadme, setWorkspaceReadme] = useState<{ key: string; markdown?: string }>();
  const selectedKey = scenario && scenarioKey(scenario);
  const judge = rubric?.key === selectedKey ? rubric?.judge : undefined;
  const profile = scenario?.scenario_spec?.assessment_profile;
  const recommendedEquipment = profile?.recommended_equipment ?? [];
  const equipmentOptions = options.equipment.filter((row) => recommendedEquipment.includes(row.itemId));
  const equipmentKey = (row: EvaluationOptions["equipment"][number]) =>
    JSON.stringify([row.itemId, row.localId, row.version, row.commit, row.contentSha256]);
  const equipmentValue = selectedEquipment?.key === selectedKey ? (selectedEquipment?.value ?? "") : "";
  const equipment = equipmentOptions.find((row) => equipmentKey(row) === equipmentValue);
  const staleEquipment = !!equipmentValue && !equipment;

  const scenarioNeedsWorkspace = Boolean(scenario && usesWorkspaceLab(scenario));
  const workspaceMatch = useMemo(() => {
    if (!scenario || !scenarioNeedsWorkspace) return {};
    return matchWorkspaceScenario(scenario, workspaceOptions?.scenarios);
  }, [scenario, scenarioNeedsWorkspace, workspaceOptions]);
  const matchedWorkspaceScenario = workspaceMatch.matched;

  const resolvedBackend: RunBackend | null = useMemo(() => {
    if (activeBackend === "standard" && standardRun) return "standard";
    if (activeBackend === "workspace" && workspaceRun) return "workspace";
    if (inProgress(standardRun)) return "standard";
    if (workspaceActive(workspaceRun)) return "workspace";
    if (standardRun && workspaceRun) {
      return standardRun.updatedAt >= workspaceRun.updatedAt ? "standard" : "workspace";
    }
    if (standardRun) return "standard";
    if (workspaceRun) return "workspace";
    return null;
  }, [activeBackend, standardRun, workspaceRun]);

  const loadingRuns = standardRun === undefined || (supportsWorkspaceLab && workspaceRun === undefined);
  const choosing = !loadingRuns && (resolvedBackend === null || newAttempt);
  const standardRunning = inProgress(standardRun);
  const workspaceRunning = workspaceActive(workspaceRun);
  const running = resolvedBackend === "workspace" ? workspaceRunning : standardRunning;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!bridge || !scenario || !selectedKey || !choosing || scenarioNeedsWorkspace) return;
    let live = true;
    setRubric(undefined);
    void bridge
      .invoke<EvaluationOptions["judges"][number] & { scenario_readme_markdown?: string }>("evaluation.secretary.scenarioJudge", {
        scenario: scenarioLock(scenario),
        subject: pin,
      })
      .then(
        (found) => {
          if (live) setRubric({ key: selectedKey, judge: found });
        },
        (cause) => {
          if (live) setRubric({ key: selectedKey, error: errorText(cause) });
        },
      );
    return () => {
      live = false;
    };
  }, [bridge, scenario, selectedKey, choosing, pin, reload, scenarioNeedsWorkspace]);

  useEffect(() => {
    if (!bridge || !scenario || !selectedKey || !choosing || !scenarioNeedsWorkspace) return;
    let live = true;
    setWorkspaceReadme(undefined);
    void bridge
      .invoke<{ readme_markdown?: string }>("evaluation.secretary.scenarioReadme", {
        scenario: scenarioLock(scenario),
      })
      .then(
        (found) => {
          if (live) setWorkspaceReadme({ key: selectedKey, markdown: found.readme_markdown });
        },
        () => {
          if (live) setWorkspaceReadme({ key: selectedKey });
        },
      );
    return () => {
      live = false;
    };
  }, [bridge, scenario, selectedKey, choosing, reload, scenarioNeedsWorkspace]);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    setStandardRun(undefined);
    setWorkspaceRun(supportsWorkspaceLab ? undefined : null);
    setWorkspaceError("");
    setError("");
    void bridge
      .invoke<SecretaryEvaluationRun | null>("evaluation.secretary.run", { pin })
      .then(
        (found) => {
          if (live) setStandardRun(found);
        },
        (cause) => {
          if (live) {
            setStandardRun(null);
            setError(errorText(cause));
          }
        },
      );
    if (supportsWorkspaceLab) {
      void bridge
        .invoke<EngineeringOptions>("evaluation.engineering.inspect", { pin })
        .then(
          (result) => {
            if (live) {
              setWorkspaceOptions(result);
              setWorkspaceRun(result.latest);
              setWorkspaceError("");
            }
          },
          (cause) => {
            if (live) {
              setWorkspaceOptions(null);
              setWorkspaceRun(null);
              setWorkspaceError(errorText(cause));
            }
          },
        );
    }
    return () => {
      live = false;
    };
  }, [bridge, pin, reload, supportsWorkspaceLab]);

  const standardRunId = standardRun?.id;
  useEffect(() => {
    if (!bridge || !standardRunId || !standardRunning) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await bridge.invoke<SecretaryEvaluationRun | null>("evaluation.secretary.run", {
          pin,
          requestId: standardRunId,
        });
        if (!live) return;
        setStandardRun(next);
        setError("");
        if (inProgress(next)) timer = setTimeout(() => void poll(), 1000);
      } catch (cause) {
        if (!live) return;
        setError(errorText(cause));
        timer = setTimeout(() => void poll(), 2000);
      }
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [bridge, pin, standardRunId, standardRunning]);

  const workspaceRunId = workspaceRun?.id;
  useEffect(() => {
    if (!bridge || !workspaceRunId || !workspaceRunning) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await bridge.invoke<EngineeringRun>("evaluation.engineering.get", {
          pin,
          id: workspaceRunId,
        });
        if (!live) return;
        setWorkspaceRun(next);
        setError("");
        if (workspaceActive(next)) timer = setTimeout(() => void poll(), 1000);
      } catch (cause) {
        if (!live) return;
        setError(errorText(cause));
        timer = setTimeout(() => void poll(), 2000);
      }
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [bridge, pin, workspaceRunId, workspaceRunning]);

  function selectRecommended(row: ScenarioOption) {
    setScope("all");
    setTrack("");
    setFocus("");
    setSelection(scenarioKey(row));
  }

  async function startSelectedScenario() {
    if (!bridge || locked.current || busy || !scenario) return;
    locked.current = true;
    setCommand(true);
    setError("");
    try {
      if (scenarioNeedsWorkspace) {
        if (workspaceError) {
          throw new Error(`读取本地工作区实验失败：${workspaceError}`);
        }
        if (!matchedWorkspaceScenario) {
          throw new Error(workspaceMatch.message ?? "当前目录暂未匹配到该情景题的可用题版，请重新核对目录后重试。");
        }
        const key = JSON.stringify([pin, matchedWorkspaceScenario.id, matchedWorkspaceScenario.commit, matchedWorkspaceScenario.judge]);
        if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
        const next = await bridge.invoke<EngineeringRun>("evaluation.engineering.start", {
          pin,
          scenarioId: matchedWorkspaceScenario.id,
          scenarioCommit: matchedWorkspaceScenario.commit,
          judge: matchedWorkspaceScenario.judge,
          requestId: attempt.current.id,
        });
        if (!mounted.current) return;
        attempt.current = null;
        setWorkspaceRun(next);
        setActiveBackend("workspace");
        setNewAttempt(false);
        onNewRun();
      } else {
        if (!judge) return;
        const lock = scenarioLock(scenario);
        const selectedJudge = { id: judge.item_id, version: judge.version, commit: judge.commit_sha };
        const key = JSON.stringify([pin, lock, equipment, selectedJudge]);
        if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
        const next = await bridge.invoke<SecretaryEvaluationRun>("evaluation.secretary.start", {
          pin,
          scenario: lock,
          ...(equipment && { equipment }),
          judge: selectedJudge,
          requestId: attempt.current.id,
        });
        if (!mounted.current) return;
        attempt.current = null;
        setStandardRun(next);
        setActiveBackend("standard");
        setNewAttempt(false);
        onNewRun();
      }
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      locked.current = false;
      if (mounted.current) setCommand(false);
    }
  }

  async function cancelActiveRun() {
    if (!bridge || locked.current || busy) return;
    locked.current = true;
    setCommand(true);
    setError("");
    try {
      if (resolvedBackend === "workspace" && workspaceRunId) {
        const next = await bridge.invoke<EngineeringRun>("evaluation.engineering.cancel", { pin, id: workspaceRunId });
        if (!mounted.current) return;
        setWorkspaceRun(next);
      } else if (resolvedBackend === "standard" && standardRunId) {
        const next = await bridge.invoke<SecretaryEvaluationRun>("evaluation.secretary.cancel", { pin, id: standardRunId });
        if (!mounted.current) return;
        setStandardRun(next);
      }
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      locked.current = false;
      if (mounted.current) setCommand(false);
    }
  }

  const standardReport = standardRun?.report;
  const standardRunScenario =
    standardRun && options.scenarios.find((row) => scenarioKey(row) === JSON.stringify(standardRun.scenario));
  const workspaceReport = workspaceRun?.report;
  const workspacePassedCount = workspaceReport?.checks.filter((check) => check.status === "passed").length ?? 0;

  const canStart = scenarioNeedsWorkspace
    ? Boolean(matchedWorkspaceScenario) && !workspaceError
    : Boolean(judge && !staleEquipment);

  return (
    <div className="market-evaluation-run">
      {loadingRuns && !error && <p role="status">正在读取本机评测记录…</p>}

      {choosing && (
        <>
          {recommendedScenarios.length > 0 && (
            <div className="market-rec-section" aria-label="推荐情景题">
              <div className="market-rec-head">
                <h4>推荐情景题</h4>
                <span className="market-field-note">按当前岗位情景匹配，点击即可切换</span>
              </div>
              <div className="market-rec-grid">
                {recommendedScenarios.map((entry) => {
                  const key = scenarioKey(entry.scenario);
                  const active = selectedKey === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`market-rec-card${active ? " is-active" : ""}`}
                      disabled={command}
                      onClick={() => selectRecommended(entry.scenario)}
                    >
                      <div className="market-rec-title-row">
                        <strong>{entry.scenario.name}</strong>
                        {entry.effortLabel && <span className="market-rec-effort">{entry.effortLabel}</span>}
                      </div>
                      <div className="market-rec-tags">
                        {entry.domainTags.map((tag) => (
                          <span key={tag} className="market-rec-tag">{tag}</span>
                        ))}
                        {entry.tested && <span className="market-rec-tag is-tested">本版已测</span>}
                      </div>
                      <small>{entry.reason}</small>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <SelectField
            label="题库"
            value={scope}
            disabled={command}
            onChange={(value) => {
              setScope(value);
              setTrack("");
              setFocus("");
            }}
            options={[
              { value: "all", label: "全部适用题" },
              { value: "public", label: "公共题" },
              { value: "private", label: "本人私题" },
            ]}
          />
          {scope === "private" && options.account.state !== "logged-in" && (
            <Button size="small" onClick={onSignIn}>
              登录以选择本人私题
            </Button>
          )}
          {scope === "private" && options.privateCatalogUnavailable && (
            <p role="status">暂时无法读取本人私题。</p>
          )}
          {tracks.length > 0 && (
            <SelectField
              label="情景方向"
              value={track}
              disabled={command}
              onChange={(nextTrack) => {
                setTrack(nextTrack);
                if (
                  focus &&
                  nextTrack &&
                  !scoped.some(
                    (row) =>
                      row.scenario_spec?.assessment_profile.track === nextTrack &&
                      row.scenario_spec.assessment_profile.focus_tags.includes(focus),
                  )
                ) {
                  setFocus("");
                }
              }}
              options={[
                { value: "", label: "全部方向" },
                ...tracks.map((value) => ({ value, label: label(value) })),
              ]}
            />
          )}
          {focuses.length > 0 && (
            <SelectField
              label="考察重点"
              value={focus}
              disabled={command}
              onChange={(nextFocus) => {
                setFocus(nextFocus);
                if (
                  track &&
                  nextFocus &&
                  !scoped.some(
                    (row) =>
                      row.scenario_spec?.assessment_profile.track === track &&
                      row.scenario_spec.assessment_profile.focus_tags.includes(nextFocus),
                  )
                ) {
                  setTrack("");
                }
              }}
              options={[
                { value: "", label: "全部重点" },
                ...focuses.map((value) => ({ value, label: label(value) })),
              ]}
            />
          )}
          {!scenario && (
            <p role="status">当前筛选下没有适用的题。已在网页新建私题时，可返回后重新核对。</p>
          )}
        </>
      )}

      {choosing && scenario && (
        <>
          <SelectField
            label="选择情景题"
            value={scenarioKey(scenario)}
            disabled={command}
            onChange={setSelection}
            options={scenarios.map((row) => ({
              value: scenarioKey(row),
              label:
                row.name +
                " · v" +
                row.version +
                ("private_scenario_id" in row
                  ? " · 本人私题 " + row.private_scenario_id.slice(0, 8)
                  : row.scenario_spec?.assessment_profile.track
                    ? " · " + label(row.scenario_spec.assessment_profile.track)
                    : ""),
            }))}
          />
          {profile && (
            <p className="market-field-note">
              {[
                ...scenarioDomainTags(scenario),
                scenarioEffortLabel(scenario),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          {((scenarioNeedsWorkspace && workspaceReadme?.key === selectedKey && workspaceReadme.markdown) ||
            (!scenarioNeedsWorkspace && judge?.scenario_readme_markdown)) && (
            <details open>
              <summary>考题说明</summary>
              <ScenarioReadmePreview
                markdown={
                  scenarioNeedsWorkspace
                    ? (workspaceReadme?.markdown ?? "")
                    : (judge?.scenario_readme_markdown ?? "")
                }
              />
            </details>
          )}
          {recommendedEquipment.length > 0 && !scenarioNeedsWorkspace && (
            <p className="market-field-note">
              题目推荐装备 {recommendedEquipment.join("、")}。实际调用以本场收据为准。
            </p>
          )}
          {(equipmentOptions.length > 0 || staleEquipment) && !scenarioNeedsWorkspace && (
            <SelectField
              label="本场装备"
              value={equipmentValue}
              disabled={command}
              onChange={(value) => setEquipment({ value, key: selectedKey! })}
              options={[
                { value: "", label: "不加装推荐装备" },
                ...(staleEquipment ? [{ value: equipmentValue, label: "所选副本已变化，请重新选择" }] : []),
                ...equipmentOptions.map((row) => ({
                  value: equipmentKey(row),
                  label: row.localId + " · v" + row.version + (row.itemId.startsWith("skills/") ? " · Skill" : " · MCP"),
                })),
              ]}
            />
          )}

          {scenarioNeedsWorkspace ? (
            <>
              <p>
                {subjectType === "team" ? "锁定席位分别作答和交接，领队定稿。" : "所选模板按封存配置在隔离工作区作答。"}
                {workspaceError
                  ? `读取本地工作区实验失败：${workspaceError}`
                  : matchedWorkspaceScenario
                    ? `裁判 ${matchedWorkspaceScenario.judge.id}（v${matchedWorkspaceScenario.judge.version}）在独立会话评分。`
                    : (workspaceMatch.message ?? "当前目录暂未匹配到本题的可用题版。")}
              </p>
              {matchedWorkspaceScenario && (
                <details>
                  <summary>查看裁判和题版</summary>
                  <p>
                    {matchedWorkspaceScenario.judge.id} · v{matchedWorkspaceScenario.judge.version} ·{" "}
                    {matchedWorkspaceScenario.judge.commit}
                  </p>
                  <p>
                    {matchedWorkspaceScenario.id} · v{matchedWorkspaceScenario.version} ·{" "}
                    {matchedWorkspaceScenario.commit}
                  </p>
                </details>
              )}
            </>
          ) : (
            <>
              <p>
                {subjectType === "team" ? "锁定席位分别作答和交接，领队定稿。" : "所选模板按封存配置作答。"}
                {judge
                  ? judge.name + "（v" + judge.version + "）在独立会话评分。"
                  : (rubric?.key === selectedKey && rubric?.error) || "正在核对本题指定裁判。"}
              </p>
              {profile && (
                <p className="market-field-note">
                  {equipment
                    ? "仅加装本场所选装备，运行限制仍生效。"
                    : "作答限本场原件和本地工作稿，外部通知与真实派单关闭。"}
                  耗时和用量以运行回执为准。
                </p>
              )}
              {judge && (
                <details>
                  <summary>查看裁判和题版</summary>
                  <p>
                    {judge.item_id} · v{judge.version} · {judge.commit_sha}
                  </p>
                  {"private_scenario_id" in scenario && <p>私题 {scenario.private_scenario_id}</p>}
                  {scenario.content_sha256 && <code>{scenario.content_sha256}</code>}
                  {Object.entries(profile?.focus_tag_checks ?? {}).map(([tag, checks]) => (
                    <p key={tag}>
                      {label(tag)} · {checks.join("、")}
                    </p>
                  ))}
                </details>
              )}
            </>
          )}

          <Button
            variant="primary"
            size="small"
            disabled={command || busy || !canStart}
            onClick={() => void startSelectedScenario()}
          >
            开始作答
          </Button>
        </>
      )}

      {!newAttempt && resolvedBackend === "standard" && standardRun && (
        <>
          <h3>
            {standardRunScenario?.name ?? standardRun.scenario.id} · v{standardRun.scenario.version}
          </h3>
          {standardRunning && (
            <>
              <p role="status">
                {standardRun.state === "judging" ? "已交卷，独立裁判正在评分…" : "正在阅读题目并作答…"}
              </p>
              <p className="market-field-note">可以先返回安装预览，再次打开这里可查看进度。</p>
              <Button size="small" variant="quiet" disabled={command || busy} onClick={() => void cancelActiveRun()}>
                取消本次评测
              </Button>
            </>
          )}
          {standardRun.state === "failed" && <p role="alert">本次评测未完成。{standardRun.error}</p>}
          {standardRun.state === "cancelled" && <p role="status">已取消本次评测。</p>}
          {standardRun.state === "ready" && standardReport && (
            <>
              <h4>本次裁判报告</h4>
              {standardReport.judge && (
                <p>
                  裁判 {standardReport.judge.id} · v{standardReport.judge.version}
                  {standardReport.judgeModel ? " · 模型 " + standardReport.judgeModel : ""}
                </p>
              )}
              <p>
                <strong>{verdictLabels[standardReport.verdict] ?? standardReport.verdict}</strong> ·{" "}
                {standardReport.scoreScale} 分制
              </p>
              <p className="market-purpose-text">{standardReport.summary}</p>
              {standardReport.checks.total > 0 && (
                <p>
                  题目检查通过 {standardReport.checks.passed} / {standardReport.checks.total} 项
                </p>
              )}
              {standardReport.metrics && (
                <p>
                  作答 {standardReport.metrics.duration_sec} 秒 · 总 Token{" "}
                  {standardReport.metrics.token_usage?.total_tokens?.toLocaleString() ?? "未上报"}
                </p>
              )}
              <MarketEvaluationCost
                cost={standardReport.cost}
                coverage={standardReport.costCoverage}
                total={standardReport.metrics?.cost_amount}
                currency={standardReport.metrics?.cost_currency}
              />
              {standardReport.equipment?.map((row) => (
                <p key={row.item_id}>
                  {row.skill_delivery ? "已选 Skill" : "已选装备"} {row.item_id} v{row.version}
                  {row.skill_delivery && " · 已向 " + row.skill_delivery.turns.length + " 轮提供正文"}
                  {" · " +
                    (row.invocation_count === undefined
                      ? row.invoked
                        ? "已核实读取 · 精确次数未上报"
                        : "原生读取未上报"
                      : row.skill_delivery
                        ? "原生读取 " + row.invocation_count + " 次"
                        : row.invoked
                          ? "已调用 " + row.invocation_count + " 次"
                          : "未调用")}
                </p>
              ))}
              {standardReport.unobservedEquipment && (
                <p>本场装备 {standardReport.unobservedEquipment} 的实际调用未核实。</p>
              )}
              {!!standardReport.missingFiles?.length && (
                <p>本次未交付 {standardReport.missingFiles.join("、")}</p>
              )}
              <dl className="market-evaluation-scores">
                {(Object.keys(scoreLabels) as (keyof typeof scoreLabels)[]).map((key) => (
                  <div key={key}>
                    <dt>{scoreLabels[key]}</dt>
                    <dd>{standardReport.scores[key] ?? "未观察到"}</dd>
                  </div>
                ))}
              </dl>
              {standardReport.artifacts.map((file) => (
                <details key={file.filename}>
                  <summary>{file.filename}</summary>
                  <pre>{file.text}</pre>
                  {file.truncated && <small>此处显示节选，完整内容保存在本机原件目录。</small>}
                </details>
              ))}
              <details>
                <summary>本机原件与报告编号</summary>
                <p>
                  <code>{standardReport.directory}</code>
                </p>
                <p>
                  <code>{standardReport.id}</code>
                </p>
                <ul>
                  {standardReport.files.map((file) => (
                    <li key={file}>{file}</li>
                  ))}
                </ul>
              </details>
              {canPrepare && (
                <Button variant="primary" size="small" disabled={busy} onClick={() => onPrepare(standardRun.id, "standard")}>
                  提交到网页（选择私有 / 公开）
                </Button>
              )}
              {options.account.state !== "logged-in" && (
                <Button size="small" onClick={onSignIn}>
                  登录市场账号以提交报告
                </Button>
              )}
            </>
          )}
          {!standardRunning && scenario && (
            <Button
              size="small"
              variant="quiet"
              disabled={command || busy}
              onClick={() => {
                onNewRun();
                setNewAttempt(true);
                setError("");
              }}
            >
              再做一场
            </Button>
          )}
        </>
      )}

      {!newAttempt && resolvedBackend === "workspace" && workspaceRun && (
        <>
          <h3>
            {workspaceRun.scenario.name} · v{workspaceRun.scenario.version}
          </h3>
          <p role="status">
            {workspaceStateLabels[workspaceRun.status]} · {workspaceRun.message}
            {workspaceRun.progress ? `（已完成 ${workspaceRun.progress.completed} / ${workspaceRun.progress.total}）` : ""}
          </p>
          {workspaceRunning && (
            <>
              <p className="market-field-note">可以先返回安装预览，再次打开这里可查看进度。</p>
              <Button size="small" variant="quiet" disabled={command || busy} onClick={() => void cancelActiveRun()}>
                取消本次评测
              </Button>
            </>
          )}
          {workspaceRun.status === "completed" && workspaceReport && (
            <>
              <h4>本次裁判报告</h4>
              <p>
                <strong>{verdictLabels[workspaceReport.verdict] ?? workspaceReport.verdict}</strong> ·{" "}
                {workspaceReport.scoreScale} 分制
              </p>
              <p className="market-purpose-text">{workspaceReport.summary}</p>
              <p>
                题目检查{workspaceReport.passed ? "通过" : "未通过"} · 通过 {workspacePassedCount} /{" "}
                {workspaceReport.checks.length} 项
              </p>
              <dl className="market-evaluation-scores">
                {(Object.keys(scoreLabels) as (keyof typeof scoreLabels)[]).map((key) => (
                  <div key={key}>
                    <dt>{scoreLabels[key]}</dt>
                    <dd>{workspaceReport.scores[key] ?? "未观察到"}</dd>
                  </div>
                ))}
              </dl>
              <p className="market-field-note">
                参评成员 {workspaceReport.memberCount} 人 · 裁判模型 {workspaceReport.judgeModel}
              </p>
              {workspaceReport.branch && (
                <div className="market-engineering-branch">
                  <h4>交付分支</h4>
                  <p>
                    <code>{workspaceReport.branch.name}</code>
                  </p>
                  <dl>
                    <dt>交付提交</dt>
                    <dd>
                      <code>{workspaceReport.branch.commit}</code>
                    </dd>
                    {workspaceReport.branch.mainCommit && (
                      <>
                        <dt>基线 main</dt>
                        <dd>
                          <code>{workspaceReport.branch.mainCommit}</code>
                        </dd>
                      </>
                    )}
                  </dl>
                </div>
              )}
              {workspaceReport.checks.length > 0 && (
                <details className="market-engineering-checks">
                  <summary>逐项检查与证据</summary>
                  <ul>
                    {workspaceReport.checks.map((check) => (
                      <li key={check.id}>
                        <strong>{check.status === "passed" ? "通过" : "失败"}</strong> · <code>{check.id}</code>
                        {check.evidence && <pre>{check.evidence}</pre>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {!!workspaceReport.members?.length && (
                <details className="market-engineering-checks">
                  <summary>查看 {workspaceReport.members.length} 位成员的会话与交付</summary>
                  <ul>
                    {workspaceReport.members.map((member) => (
                      <li key={member.id}>
                        <strong>{member.name}</strong>
                        {member.participation && ` · ${participationLabels[member.participation]}`} · {member.model}
                        <p className="market-purpose-text">{member.summary}</p>
                        <small>
                          会话 <code>{member.sessionId}</code>
                        </small>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <details>
                <summary>本机完整报告</summary>
                <code>{workspaceReport.reportPath}</code>
              </details>
              {canPrepare && (
                <Button variant="primary" size="small" disabled={busy} onClick={() => onPrepare(workspaceRun.id, "workspace")}>
                  提交到网页（选择私有 / 公开）
                </Button>
              )}
              {options.account.state !== "logged-in" && (
                <Button size="small" onClick={onSignIn}>
                  登录市场账号以提交报告
                </Button>
              )}
            </>
          )}
          {!workspaceRunning && scenario && (
            <Button
              size="small"
              variant="quiet"
              disabled={command || busy}
              onClick={() => {
                onNewRun();
                setNewAttempt(true);
                setError("");
              }}
            >
              再做一场
            </Button>
          )}
        </>
      )}

      {error && <p role="alert">{error}</p>}
      {error && !running && (
        <Button
          size="small"
          disabled={command || busy}
          onClick={() => {
            setNewAttempt(false);
            setReload((value) => value + 1);
          }}
        >
          重新读取评测
        </Button>
      )}
    </div>
  );
}
