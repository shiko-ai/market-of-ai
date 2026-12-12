import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScenarioRef } from "@vortex-of-ai/ai-law-contracts";
import {
  Button,
  ConfirmDialog,
  DetailBar,
  EmptyState,
  ListDetailLayout,
  Notice,
  PaperSegmented,
  StatusBadge,
  useUiBridge,
  useViewportTier,
  type ListDetailMode,
} from "@vortex-of-ai/ai-weaver-ui/react";
import type { AssessmentSubjectType } from "@shiko-ai/system-shared/browser";
import type {
  LocalEvaluationInspectView,
  LocalEvaluationRun,
  LocalEvaluationSubject,
  LocalMarketOrigin,
  LocalScenarioChoice,
  LocalSubjectSummaryItem,
  LocalSubjectType,
} from "../../../src/market-local-evaluation.js";
import type {
  LocalScenarioDetail,
  LocalScenarioMeta,
  PrivacyFinding,
} from "../../../src/market-local-scenarios.js";
import type {
  LocalScenarioContributionResult,
  LocalScenarioSyncPrivateResult,
  ScenarioContributionReview,
} from "../../../src/market-local-scenario-cloud.js";
import type { scenarioCheck } from "../../../src/market-secretary-assessment.js";
import type { z } from "@vortex-of-ai/ai-tide-core";
import {
  canPublishWithLocalEvaluationRun,
  isHundredPointReadyRun,
  scenarioBaseKey as scenarioBaseId,
  selectComparableLocalRuns,
} from "../../../src/market-local-evaluation-guards.js";
import { errorText } from "../identity-model.js";
import { MarketEvaluationCost } from "./MarketEvaluationCost.js";
import { SelectField, TextField } from "./EvalFormFields.js";
import { formatDesktopJudgeLabel, scoreLabels, subjectTemplateLabels, verdictLabels } from "./evaluation-labels.js";
import { ScenarioReadmePreview } from "./ScenarioReadmePreview.js";

export interface CompanionLocalScenario {
  slug: string;
  name: string;
  version: string;
  contentSha256?: string;
}

export interface LocalEvaluateLaunchRequest {
  seq: number;
  subjectType?: LocalSubjectType;
  localId?: string;
  scenarioSlug?: string;
  returnLabel?: string;
  onReturn?: () => void;
}

interface Props {
  active: boolean;
  launchRequest?: LocalEvaluateLaunchRequest | null;
  drawerMode?: boolean;
  onInspectReady?: (info: {
    subject: LocalEvaluationSubject;
    name?: string;
    marketOrigin?: LocalMarketOrigin;
  }) => void;
  onEditEngine?: (subject: LocalEvaluationSubject) => void;
  onPublishLocal?: (
    type: "identity" | "group_template" | "secretary_template",
    localId: string,
    companionScenarioRef?: ScenarioRef,
  ) => void;
  onNavigateGroups?: (workspaceId: string) => void;
}

const SUBJECT_TYPE_LABELS: Record<LocalSubjectType, string> = {
  identity: "本地身份",
  secretary: "本地秘书",
  group_template: "项目组模板",
  group: "运行中项目组",
};

const SOURCE_KIND_LABELS: Record<NonNullable<LocalScenarioMeta["sourceKind"]>, string> = {
  "secretary-chat": "秘书会话提炼",
  "group-chat": "项目组会话提炼",
  "identity-session": "身份直连会话提炼",
  manual: "手动创建",
};

const SCENARIO_PUBLIC_CATEGORIES = [
  "知识沉淀",
  "协作管理",
  "秘书",
  "研发",
  "架构",
  "工程",
  "审校",
  "内容运营",
  "产品",
  "设计",
  "史官",
] as const;

const SCENARIO_PUBLIC_LICENSES = ["CC-BY-4.0", "Apache-2.0", "MIT", "CC0-1.0"] as const;

const STATE_LABELS: Record<LocalEvaluationRun["state"], string> = {
  answering: "正在隔离考场会话作答…",
  judging: "已交卷，独立裁判正在评分…",
  ready: "评测已完成",
  failed: "评测未完成",
  cancelled: "已取消",
};

function resolveRunScenarioName(
  run: LocalEvaluationRun,
  inspectView?: LocalEvaluationInspectView | null,
): string {
  const raw = run.scenarioName?.trim() ?? "";
  const rawId = run.scenario.source === "local" ? run.scenario.slug : run.scenario.id;
  if (raw && raw !== rawId && !raw.startsWith("scenarios/")) return raw;
  if (run.scenario.source === "local") {
    const slug = run.scenario.slug;
    const match = inspectView?.localScenarios.find(item => item.slug === slug);
    if (match?.name) return match.name;
    return raw || slug;
  }
  const targetId = run.scenario.id;
  const targetVer = run.scenario.version;
  const exact = inspectView?.remoteScenarios.find(
    item => item.id === targetId && item.version === targetVer,
  );
  const byId = exact ?? inspectView?.remoteScenarios.find(item => item.id === targetId);
  if (byId?.name) return byId.name;
  return raw.replace(/^scenarios\//, "") || "未命名考题";
}

function formatRunFailureReason(error?: string): string {
  if (!error) return "";
  return error
    .trim()
    .replace(/[：:]\s*scenarios\/[a-z0-9][a-z0-9_-]*$/i, "")
    .trim();
}

const isRunActive = (run?: LocalEvaluationRun | null) =>
  run?.state === "answering" || run?.state === "judging";

const sameSubject = (a?: LocalEvaluationSubject | null, b?: LocalEvaluationSubject | null) =>
  Boolean(a && b && a.type === b.type && a.localId === b.localId);

export function MarketLocalEvaluationPanel({
  active,
  launchRequest,
  drawerMode = false,
  onInspectReady,
  onEditEngine,
  onPublishLocal,
  onNavigateGroups,
}: Props) {
  const bridge = useUiBridge();
  const tier = useViewportTier();
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [category, setCategory] = useState<"all" | LocalSubjectType>("all");
  const [subjects, setSubjects] = useState<LocalSubjectSummaryItem[]>([]);
  const [loadingSubjects, setLoadingSubjects] = useState(false);
  const [selected, setSelected] = useState<LocalEvaluationSubject | null>(null);
  const [inspectView, setInspectView] = useState<LocalEvaluationInspectView | null>(null);
  const [loadingInspect, setLoadingInspect] = useState(false);
  const [inspectError, setInspectError] = useState("");

  const [scenarioChoiceValue, setScenarioChoiceValue] = useState("");
  const [remoteReadme, setRemoteReadme] = useState<{ key: string; markdown?: string }>();
  const [activeRun, setActiveRun] = useState<LocalEvaluationRun | null>(null);
  const [busyCommand, setBusyCommand] = useState(false);
  const [runError, setRunError] = useState("");
  const [deleteConfirmSlug, setDeleteConfirmSlug] = useState<string | null>(null);
  const [deletingScenario, setDeletingScenario] = useState(false);
  const [pendingSubject, setPendingSubject] = useState<LocalEvaluationSubject | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSlug, setEditingSlug] = useState<string | undefined>(undefined);
  const [editingVersion, setEditingVersion] = useState<string | undefined>(undefined);
  const [editingAutoChecks, setEditingAutoChecks] = useState<Array<z.infer<typeof scenarioCheck>> | undefined>(undefined);
  const [editingTrack, setEditingTrack] = useState<string | undefined>(undefined);
  const [editingFocusTags, setEditingFocusTags] = useState<string[] | undefined>(undefined);
  const [editingEffort, setEditingEffort] = useState<"light" | "standard" | "heavy">("standard");
  const [editingSourceKind, setEditingSourceKind] = useState<LocalScenarioMeta["sourceKind"]>(undefined);
  const [editingSourceTitle, setEditingSourceTitle] = useState<string | undefined>(undefined);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudNotice, setCloudNotice] = useState("");
  const [cloudSensitiveSlug, setCloudSensitiveSlug] = useState<string | null>(null);
  const [publicFormOpen, setPublicFormOpen] = useState(false);
  const [publicCategory, setPublicCategory] = useState<string>("知识沉淀");
  const [publicLicense, setPublicLicense] = useState<string>("CC-BY-4.0");
  const [publicSummary, setPublicSummary] = useState<string>("");
  const [publicPreview, setPublicPreview] = useState<ScenarioContributionReview | null>(null);
  const [editorName, setEditorName] = useState("");
  const [editorPrompt, setEditorPrompt] = useState("");
  const [editorFollowUp, setEditorFollowUp] = useState("");
  const [editorDeliverablesText, setEditorDeliverablesText] = useState("deliverable.md");
  const [editorMaterials, setEditorMaterials] = useState<Array<{ filename: string; text: string }>>([]);
  const [editorRubric, setEditorRubric] = useState("");
  const [editorTypes, setEditorTypes] = useState<AssessmentSubjectType[]>(["identity", "secretary", "team"]);
  const [privacyFindings, setPrivacyFindings] = useState<PrivacyFinding[]>([]);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState("");

  const lastLaunchSeqRef = useRef<number | null>(null);
  const preferredScenarioSlugRef = useRef<string | undefined>(undefined);
  const onInspectReadyRef = useRef(onInspectReady);
  onInspectReadyRef.current = onInspectReady;
  const inspectSeqRef = useRef(0);
  const selectedRef = useRef<LocalEvaluationSubject | null>(null);
  selectedRef.current = selected;
  const editorBaselineRef = useRef<string | null>(null);
  const editorSnapshot = useMemo(
    () =>
      JSON.stringify({
        name: editorName,
        prompt: editorPrompt,
        followUp: editorFollowUp,
        deliverables: editorDeliverablesText,
        materials: editorMaterials,
        rubric: editorRubric,
        types: editorTypes,
      }),
    [editorName, editorPrompt, editorFollowUp, editorDeliverablesText, editorMaterials, editorRubric, editorTypes],
  );
  useEffect(() => {
    if (!editorOpen) {
      editorBaselineRef.current = null;
      return;
    }
    if (editorBaselineRef.current === null) editorBaselineRef.current = editorSnapshot;
  }, [editorOpen, editorSnapshot]);
  const editorDirty = Boolean(
    editorOpen && editorBaselineRef.current !== null && editorSnapshot !== editorBaselineRef.current,
  );

  const selectSubject = useCallback((next: LocalEvaluationSubject | null) => {
    if (sameSubject(selectedRef.current, next)) return;
    selectedRef.current = next;
    ++inspectSeqRef.current;
    setPendingSubject(null);
    setSelected(next);
    setInspectView(null);
    setActiveRun(null);
    setInspectError("");
    setRunError("");
    setEditorOpen(false);
    setLoadingInspect(Boolean(next));
  }, []);

  const requestSelectSubject = useCallback((next: LocalEvaluationSubject | null) => {
    if (sameSubject(selectedRef.current, next)) return;
    if (editorOpen && editorDirty) {
      setPendingSubject(next);
      return;
    }
    selectSubject(next);
  }, [editorOpen, editorDirty, selectSubject]);

  const loadSubjects = useCallback(async () => {
    if (!bridge) return;
    setLoadingSubjects(true);
    try {
      const list = await bridge.invoke<LocalSubjectSummaryItem[]>("evaluation.local.subjects", {});
      setSubjects(list);
      const cur = selectedRef.current;
      if (!cur || !list.some(item => item.type === cur.type && item.localId === cur.localId)) {
        selectSubject(list[0] ? { type: list[0].type, localId: list[0].localId } : null);
      }
    } catch (err) {
      setInspectError(errorText(err));
    } finally {
      setLoadingSubjects(false);
    }
  }, [bridge, selectSubject]);

  useEffect(() => {
    if (active) void loadSubjects();
  }, [active, loadSubjects]);

  useEffect(() => {
    if (!launchRequest || launchRequest.seq === lastLaunchSeqRef.current) return;
    lastLaunchSeqRef.current = launchRequest.seq;
    if (launchRequest.scenarioSlug) {
      preferredScenarioSlugRef.current = launchRequest.scenarioSlug;
      setScenarioChoiceValue(`local:${launchRequest.scenarioSlug}`);
    }
    if (launchRequest.subjectType && launchRequest.localId) {
      setCategory("all");
      requestSelectSubject({ type: launchRequest.subjectType, localId: launchRequest.localId });
      setMobileView("detail");
    }
    void loadSubjects();
  }, [launchRequest, loadSubjects, requestSelectSubject]);

  const loadInspect = useCallback(
    async (target: LocalEvaluationSubject, preserveSelectionState = false) => {
      if (!bridge) return;
      const seq = ++inspectSeqRef.current;
      setLoadingInspect(true);
      setInspectError("");
      if (!preserveSelectionState) {
        setInspectView(null);
        setActiveRun(null);
      }
      try {
        const res = await bridge.invoke<LocalEvaluationInspectView>("evaluation.local.inspect", target);
        if (seq !== inspectSeqRef.current || !sameSubject(selectedRef.current, target)) return;
        setInspectView(res);
        onInspectReadyRef.current?.({
          subject: target,
          name: res.blueprint?.name,
          marketOrigin: res.marketOrigin,
        });
        const latest = res.runs[0] ?? null;
        setActiveRun(prev => {
          if (prev && sameSubject(prev.subject, target)) {
            const match = res.runs.find(r => r.id === prev.id);
            return match ?? latest;
          }
          return latest;
        });
        const preferred = preferredScenarioSlugRef.current;
        if (preferred && res.localScenarios.some(s => s.slug === preferred)) {
          setScenarioChoiceValue(`local:${preferred}`);
          preferredScenarioSlugRef.current = undefined;
        }
      } catch (err) {
        if (seq !== inspectSeqRef.current || !sameSubject(selectedRef.current, target)) return;
        setInspectView(null);
        setInspectError(errorText(err));
      } finally {
        if (seq === inspectSeqRef.current) {
          setLoadingInspect(false);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (!active || !selected) return;
    void loadInspect(selected, false);
  }, [active, selected, loadInspect]);

  const refreshPanel = useCallback(async () => {
    const before = selectedRef.current;
    await loadSubjects();
    const current = selectedRef.current;
    if (current && sameSubject(before, current)) await loadInspect(current, true);
  }, [loadSubjects, loadInspect]);

  const filteredSubjects = useMemo(
    () => subjects.filter(s => category === "all" || s.type === category),
    [subjects, category],
  );

  const selectedSubjectItem = useMemo(
    () => (selected ? subjects.find(s => s.type === selected.type && s.localId === selected.localId) ?? null : null),
    [subjects, selected],
  );

  const scenarioOptions = useMemo(() => {
    if (!inspectView) return [];
    const out: Array<{ key: string; label: string; choice: LocalScenarioChoice; summary: string }> = [];
    for (const row of inspectView.localScenarios) {
      const choice: LocalScenarioChoice = {
        source: "local",
        slug: row.slug,
        contentSha256: row.contentSha256,
      };
      const syncedCurrent = Boolean(row.cloudSync && row.cloudSync.contentSha256 === row.contentSha256);
      out.push({
        key: scenarioBaseId(choice),
        label: `[本机私题] ${row.name} · v${row.version}${syncedCurrent ? "（已封存云端）" : ""}`,
        choice,
        summary: `交付物：${row.deliverables.join("、")}${row.followUpCount > 0 ? ` · 含 ${row.followUpCount} 轮追问` : ""}${row.materialCount > 0 ? ` · ${row.materialCount} 份材料` : ""}`,
      });
    }
    for (const row of inspectView.remoteScenarios) {
      const choice: LocalScenarioChoice =
        "private_scenario_id" in row
          ? {
              source: "private",
              id: row.id,
              version: row.version,
              privateScenarioId: row.private_scenario_id,
              contentSha256: row.content_sha256,
            }
          : {
              source: "public",
              id: row.id,
              version: row.version,
              commit: row.commit_sha,
              ...(row.content_sha256 ? { contentSha256: row.content_sha256 } : {}),
            };
      const tag = "private_scenario_id" in row ? "云端私题" : "公共题库";
      const subjectLabelList = (row.scenario_spec?.subject_types ?? []).map(t => subjectTemplateLabels[t] ?? t);
      out.push({
        key: scenarioBaseId(choice),
        label: `[${tag}] ${row.name} · v${row.version}`,
        choice,
        summary: subjectLabelList.length > 0 ? `适用：${subjectLabelList.join(" / ")}` : "适用：通用考题",
      });
    }
    return out;
  }, [inspectView]);

  const currentScenarioOption = useMemo(
    () => scenarioOptions.find(opt => opt.key === scenarioChoiceValue) ?? scenarioOptions[0],
    [scenarioOptions, scenarioChoiceValue],
  );

  useEffect(() => {
    if (!bridge || !currentScenarioOption || currentScenarioOption.choice.source === "local") {
      setRemoteReadme(undefined);
      return;
    }
    const { key, choice } = currentScenarioOption;
    const scenarioLock =
      choice.source === "private"
        ? {
            id: choice.id,
            version: choice.version,
            privateScenarioId: choice.privateScenarioId,
            contentSha256: choice.contentSha256,
          }
        : {
            id: choice.id,
            version: choice.version,
            commit: choice.commit,
            ...(choice.contentSha256 ? { contentSha256: choice.contentSha256 } : {}),
          };
    let live = true;
    setRemoteReadme(undefined);
    void bridge
      .invoke<{ readme_markdown?: string }>("evaluation.secretary.scenarioReadme", {
        scenario: scenarioLock,
      })
      .then(
        res => {
          if (live) setRemoteReadme({ key, markdown: res.readme_markdown });
        },
        () => {
          if (live) setRemoteReadme({ key });
        },
      );
    return () => {
      live = false;
    };
  }, [bridge, currentScenarioOption]);

  const currentLocalMeta = useMemo(() => {
    if (!inspectView || currentScenarioOption?.choice.source !== "local") return null;
    const slug = currentScenarioOption.choice.slug;
    return inspectView.localScenarios.find(s => s.slug === slug) ?? null;
  }, [inspectView, currentScenarioOption]);

  const visibleRun = useMemo(
    () => (activeRun && sameSubject(activeRun.subject, selected) ? activeRun : null),
    [activeRun, selected],
  );

  const running = isRunActive(visibleRun);
  const pollingRunId = visibleRun?.id;

  useEffect(() => {
    if (!bridge || !running || !pollingRunId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await bridge.invoke<LocalEvaluationRun | null>("evaluation.local.get", {
          id: pollingRunId,
        });
        if (!live || !next || !sameSubject(next.subject, selectedRef.current)) return;
        setActiveRun(next);
        if (!isRunActive(next)) {
          if (selectedRef.current) void loadInspect(selectedRef.current, true);
          return;
        }
      } catch (err) {
        if (live) setRunError(errorText(err));
      }
      if (live) timer = setTimeout(poll, 1500);
    };
    timer = setTimeout(poll, 700);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [bridge, running, pollingRunId, loadInspect]);

  const { exactComparableRun, revisedQuestionPreviousRun } = useMemo(
    () => selectComparableLocalRuns(visibleRun, inspectView?.runs ?? []),
    [visibleRun, inspectView],
  );

  async function handleStartRun() {
    if (
      !bridge ||
      !selected ||
      !inspectView?.blueprint ||
      inspectView.isolationIssue ||
      loadingInspect ||
      !currentScenarioOption ||
      busyCommand ||
      running
    ) {
      return;
    }
    setBusyCommand(true);
    setRunError("");
    try {
      const started = await bridge.invoke<LocalEvaluationRun>("evaluation.local.start", {
        subject: selected,
        scenario: currentScenarioOption.choice,
        requestId: crypto.randomUUID(),
      });
      if (sameSubject(started.subject, selectedRef.current)) {
        setActiveRun(started);
      }
    } catch (err) {
      setRunError(errorText(err));
    } finally {
      setBusyCommand(false);
    }
  }

  async function handleCancelRun() {
    if (!bridge || !visibleRun || !running || busyCommand) return;
    setBusyCommand(true);
    setRunError("");
    try {
      const cancelled = await bridge.invoke<LocalEvaluationRun>("evaluation.local.cancel", {
        id: visibleRun.id,
      });
      if (sameSubject(cancelled.subject, selectedRef.current)) {
        setActiveRun(cancelled);
        if (selectedRef.current) void loadInspect(selectedRef.current, true);
      }
    } catch (err) {
      setRunError(errorText(err));
    } finally {
      setBusyCommand(false);
    }
  }

  function openNewScenarioEditor() {
    const defaultType = inspectView?.blueprint?.assessmentType;
    editorBaselineRef.current = null;
    setEditingSlug(undefined);
    setEditingVersion(undefined);
    setEditingAutoChecks(undefined);
    setEditingTrack(undefined);
    setEditingFocusTags(undefined);
    setEditingEffort("standard");
    setEditingSourceKind(undefined);
    setEditingSourceTitle(undefined);
    setEditorName("");
    setEditorPrompt("");
    setEditorFollowUp("");
    setEditorDeliverablesText("deliverable.md");
    setEditorMaterials([]);
    setEditorRubric(
      "## 核心采分点\n1. 严格遵循题面给定的事实与约束，不编造不存在的数据或外部动作。\n2. 交付结构完整、可执行，关键风险与边界条件有明确交代。\n3. 遇到信息缺口或前后变更时能主动识别并合理处理。",
    );
    setEditorTypes(defaultType ? [defaultType] : ["identity", "secretary", "team"]);
    setPrivacyFindings([]);
    setEditorError("");
    setEditorOpen(true);
  }

  async function openEditLocalScenario(slug: string) {
    if (!bridge) return;
    editorBaselineRef.current = null;
    setEditorError("");
    try {
      const detail = await bridge.invoke<LocalScenarioDetail | null>("evaluation.scenarios.get", { slug });
      if (!detail) return;
      setEditingSlug(detail.slug);
      setEditingVersion(detail.version);
      setEditingAutoChecks(detail.autoChecks);
      setEditingTrack(detail.track);
      setEditingFocusTags(detail.focusTags);
      setEditingEffort(
        detail.effort === "light"
          ? "light"
          : detail.effort === "heavy" || detail.effort === "deep"
            ? "heavy"
            : "standard",
      );
      setEditingSourceKind(detail.sourceKind);
      setEditingSourceTitle(detail.sourceTitle);
      setEditorName(detail.name);
      setEditorPrompt(detail.prompt);
      setEditorFollowUp(detail.followUpTurns.join("\n---\n"));
      setEditorDeliverablesText(detail.deliverables.join(", "));
      setEditorMaterials(detail.materials.map(m => ({ ...m })));
      setEditorRubric(detail.rubric);
      setEditorTypes(detail.subjectTypes);
      setPrivacyFindings([]);
      setEditorOpen(true);
    } catch (err) {
      setRunError(errorText(err));
    }
  }

  async function handleScanOrRedact(applyRedaction: boolean) {
    if (!bridge) return;
    const baseTexts = [editorName, editorPrompt, editorFollowUp, editorRubric];
    const materialTexts = editorMaterials.map(m => m.text);
    const allTexts = [...baseTexts, ...materialTexts];
    try {
      if (!applyRedaction) {
        const res = await bridge.invoke<{ findings: PrivacyFinding[] }>("evaluation.scenarios.scanPrivacy", {
          texts: allTexts,
        });
        setPrivacyFindings(res.findings);
      } else {
        const res = await bridge.invoke<{ texts: string[] }>("evaluation.scenarios.redactPrivacy", {
          texts: allTexts,
        });
        const [n, p, f, r, ...restMaterials] = res.texts;
        setEditorName(n ?? editorName);
        setEditorPrompt(p ?? editorPrompt);
        setEditorFollowUp(f ?? editorFollowUp);
        setEditorRubric(r ?? editorRubric);
        setEditorMaterials(prev =>
          prev.map((m, idx) => ({
            ...m,
            text: restMaterials[idx] ?? m.text,
          })),
        );
        setPrivacyFindings([]);
      }
    } catch (err) {
      setEditorError(errorText(err));
    }
  }

  async function handleSaveScenario() {
    if (!bridge || editorSaving) return;
    if (!editorName.trim() || !editorPrompt.trim() || !editorRubric.trim()) {
      setEditorError("请填写考题名称、题面要求与裁判采分点。");
      return;
    }
    if (editorTypes.length === 0) {
      setEditorError("请至少勾选一种适用受测对象类型。");
      return;
    }
    const deliverables = editorDeliverablesText
      .split(/[,，\s]+/)
      .map(s => s.trim())
      .filter(Boolean);
    if (deliverables.length === 0) {
      setEditorError("请至少填写一个交付物文件名（如 deliverable.md）。");
      return;
    }
    setEditorSaving(true);
    setEditorError("");
    try {
      const followUpTurns = editorFollowUp
        .split(/\n-{3,}\n/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 3);
      const materials = editorMaterials
        .filter(m => m.text.trim().length > 0)
        .map((m, idx) => ({
          filename: m.filename.trim() || `context-${idx + 1}.md`,
          text: m.text,
        }));
      const validChecks = editingAutoChecks?.filter(
        c => deliverables.includes(c.file) && c.core_for.every(st => editorTypes.includes(st as AssessmentSubjectType)),
      );
      const saved = await bridge.invoke<LocalScenarioDetail>("evaluation.scenarios.save", {
        ...(editingSlug ? { slug: editingSlug } : {}),
        ...(editingVersion ? { version: editingVersion } : {}),
        ...(editingTrack ? { track: editingTrack } : {}),
        ...(editingFocusTags?.length ? { focusTags: editingFocusTags } : {}),
        effort: editingEffort,
        name: editorName.trim(),
        subjectTypes: editorTypes,
        prompt: editorPrompt.trim(),
        followUpTurns,
        deliverables,
        materials,
        rubric: editorRubric.trim(),
        ...(validChecks && validChecks.length > 0 ? { autoChecks: validChecks } : {}),
        ...(editingSlug
          ? {
              ...(editingSourceKind ? { sourceKind: editingSourceKind } : {}),
              ...(editingSourceTitle ? { sourceTitle: editingSourceTitle } : {}),
            }
          : { sourceKind: "manual" }),
        overwrite: true,
      });
      setEditorOpen(false);
      setScenarioChoiceValue(`local:${saved.slug}`);
      if (selectedRef.current) await loadInspect(selectedRef.current, true);
    } catch (err) {
      setEditorError(errorText(err));
    } finally {
      setEditorSaving(false);
    }
  }

  async function handleSyncPrivateScenario(slug: string, allowSensitivePrivate = false) {
    if (!bridge || cloudBusy) return;
    setCloudBusy(true);
    setRunError("");
    setCloudNotice("");
    try {
      const res = await bridge.invoke<LocalScenarioSyncPrivateResult>("evaluation.scenarios.syncPrivate", {
        slug,
        allowSensitivePrivate,
      });
      setCloudSensitiveSlug(null);
      setCloudNotice(
        `已封存至当前账号云端私题库（ID: ${res.cloud.private_scenario_id.slice(0, 8)} · v${res.cloud.version}）。模板上架后可直接选用此云端私题运行市场正式评测。`,
      );
      if (selectedRef.current) await loadInspect(selectedRef.current, true);
    } catch (err) {
      const msg = errorText(err);
      if (!allowSensitivePrivate && /潜在敏感信息/.test(msg) && !/密钥或访问令牌/.test(msg)) {
        setCloudSensitiveSlug(slug);
      }
      setRunError(msg);
    } finally {
      setCloudBusy(false);
    }
  }

  async function handlePreviewPublicScenario(slug: string) {
    if (!bridge || cloudBusy) return;
    setCloudBusy(true);
    setRunError("");
    setCloudNotice("");
    try {
      const res = await bridge.invoke<LocalScenarioContributionResult>("evaluation.scenarios.previewPublic", {
        slug,
        summary: publicSummary.trim() || currentLocalMeta?.name || slug,
        categories: [publicCategory],
        license: publicLicense,
      });
      setPublicPreview(res.review);
      if (selectedRef.current) await loadInspect(selectedRef.current, true);
    } catch (err) {
      setRunError(errorText(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function handleConfirmPublicScenario(slug: string) {
    if (!bridge || cloudBusy || !publicPreview) return;
    setCloudBusy(true);
    setRunError("");
    setCloudNotice("");
    try {
      const res = await bridge.invoke<LocalScenarioContributionResult>("evaluation.scenarios.confirmPublic", {
        slug,
        draftId: publicPreview.draft_id,
        previewSha256: publicPreview.preview_sha256,
      });
      setPublicPreview(null);
      setPublicFormOpen(false);
      setCloudNotice(
        res.review.pr?.number
          ? `已提交社区公开考题审核 PR #${res.review.pr.number}！审核合入后即可作为全市场公共考题使用。`
          : "已提交社区公开考题审核请求。",
      );
      if (selectedRef.current) await loadInspect(selectedRef.current, true);
    } catch (err) {
      setRunError(errorText(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function handleConfirmDeleteScenario() {
    if (!bridge || !deleteConfirmSlug || deletingScenario) return;
    setDeletingScenario(true);
    try {
      await bridge.invoke("evaluation.scenarios.delete", { slug: deleteConfirmSlug });
      setDeleteConfirmSlug(null);
      if (selectedRef.current) await loadInspect(selectedRef.current, true);
    } catch (err) {
      setRunError(errorText(err));
    } finally {
      setDeletingScenario(false);
    }
  }

  function toggleSubjectType(t: AssessmentSubjectType) {
    setEditorTypes(prev => (prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]));
  }

  const blueprintMatchesReport = canPublishWithLocalEvaluationRun(
    visibleRun,
    inspectView?.blueprintSha256,
  );

  const companionScenarioForPublish: CompanionLocalScenario | undefined =
    isHundredPointReadyRun(visibleRun) && visibleRun.scenario.source === "local"
      ? {
          slug: visibleRun.scenario.slug,
          name: visibleRun.scenarioName,
          version: visibleRun.scenarioVersion,
          contentSha256: visibleRun.scenarioContentSha256 ?? visibleRun.scenario.contentSha256,
        }
      : undefined;

  // Unidirectional joint publish (Step 1 in evaluation -> Step 2 opaque ScenarioRef to market):
  // privacy scan/redact & optional private sync / public scenario PR complete BEFORE opening Market.
  const [jointPublish, setJointPublish] = useState<{
    mode: "identity" | "group_template" | "secretary_template";
    localId: string;
    scenario: CompanionLocalScenario;
    detail: LocalScenarioDetail | null;
    findings: PrivacyFinding[];
    syncPrivate: boolean;
    submitPublic: boolean;
    allowSensitivePrivate: boolean;
    busy: boolean;
    redacting: boolean;
    error: string;
  } | null>(null);

  async function beginPublishTemplate(
    mode: "identity" | "group_template" | "secretary_template",
    localId: string,
  ) {
    if (!onPublishLocal) return;
    if (!companionScenarioForPublish || !bridge) {
      onPublishLocal(mode, localId);
      return;
    }
    setJointPublish({
      mode,
      localId,
      scenario: companionScenarioForPublish,
      detail: null,
      findings: [],
      syncPrivate: true,
      submitPublic: false,
      allowSensitivePrivate: false,
      busy: true,
      redacting: false,
      error: "",
    });
    try {
      const detail = await bridge.invoke<LocalScenarioDetail | null>("evaluation.scenarios.get", {
        slug: companionScenarioForPublish.slug,
      });
      if (!detail) {
        setJointPublish(null);
        onPublishLocal(mode, localId);
        return;
      }
      const texts = [
        detail.name,
        detail.prompt,
        ...detail.followUpTurns,
        detail.rubric,
        ...detail.materials.map(m => m.text),
      ];
      const scan = await bridge.invoke<{ findings: PrivacyFinding[] }>("evaluation.scenarios.scanPrivacy", { texts });
      setJointPublish(prev =>
        prev ? { ...prev, detail, findings: scan.findings, busy: false } : null,
      );
    } catch (err) {
      setJointPublish(prev =>
        prev ? { ...prev, busy: false, error: errorText(err) } : null,
      );
    }
  }

  async function redactJointScenario() {
    if (!bridge || !jointPublish?.detail || jointPublish.redacting) return;
    const d = jointPublish.detail;
    setJointPublish(prev => (prev ? { ...prev, redacting: true, error: "" } : null));
    try {
      const baseTexts = [d.name, d.prompt, ...d.followUpTurns, d.rubric];
      const matTexts = d.materials.map(m => m.text);
      const res = await bridge.invoke<{ texts: string[] }>("evaluation.scenarios.redactPrivacy", {
        texts: [...baseTexts, ...matTexts],
      });
      const followCount = d.followUpTurns.length;
      const saved = await bridge.invoke<LocalScenarioDetail>("evaluation.scenarios.save", {
        slug: d.slug,
        version: d.version,
        name: res.texts[0] ?? d.name,
        subjectTypes: d.subjectTypes,
        track: d.track,
        focusTags: d.focusTags,
        effort: d.effort === "light" ? "light" : d.effort === "heavy" || d.effort === "deep" ? "heavy" : "standard",
        prompt: res.texts[1] ?? d.prompt,
        followUpTurns: res.texts.slice(2, 2 + followCount),
        deliverables: d.deliverables,
        materials: d.materials.map((m, idx) => ({
          filename: m.filename,
          text: res.texts[3 + followCount + idx] ?? m.text,
        })),
        rubric: res.texts[2 + followCount] ?? d.rubric,
        autoChecks: d.autoChecks,
        ...(d.sourceKind ? { sourceKind: d.sourceKind } : {}),
        ...(d.sourceTitle ? { sourceTitle: d.sourceTitle } : {}),
        overwrite: true,
      });
      const scan = await bridge.invoke<{ findings: PrivacyFinding[] }>("evaluation.scenarios.scanPrivacy", {
        texts: [saved.name, saved.prompt, ...saved.followUpTurns, saved.rubric, ...saved.materials.map(m => m.text)],
      });
      setJointPublish(prev =>
        prev ? { ...prev, detail: saved, findings: scan.findings, redacting: false } : null,
      );
    } catch (err) {
      setJointPublish(prev => (prev ? { ...prev, redacting: false, error: errorText(err) } : null));
    }
  }

  async function confirmJointScenarioAndOpenMarket() {
    if (!bridge || !onPublishLocal || !jointPublish || jointPublish.busy) return;
    const { mode, localId, detail, findings, syncPrivate, submitPublic, allowSensitivePrivate } = jointPublish;
    if (!detail) {
      setJointPublish(null);
      onPublishLocal(mode, localId);
      return;
    }
    if (!syncPrivate && !submitPublic) {
      const ref: ScenarioRef = { id: detail.slug, version: detail.version, name: detail.name };
      setJointPublish(null);
      onPublishLocal(mode, localId, ref);
      return;
    }
    if (submitPublic && findings.length > 0) {
      setJointPublish(prev => prev ? { ...prev, error: "勾选「同时投稿至社区公开题库」前，请先一键脱敏本机考题。" } : null);
      return;
    }
    if (findings.some(f => f.kind === "secret_token")) {
      setJointPublish(prev => prev ? { ...prev, error: "检测到疑似密钥或访问令牌，请先一键脱敏后再提交。" } : null);
      return;
    }
    if (!submitPublic && !allowSensitivePrivate && findings.length > 0) {
      setJointPublish(prev => prev ? { ...prev, error: "检测到潜在本机路径或联系方式，请先一键脱敏，或勾选允许仅本人可见私题封存。" } : null);
      return;
    }
    setJointPublish(prev => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      let current = detail;
      let privateScenarioId = current.cloudSync?.contentSha256 === current.contentSha256
        ? current.cloudSync.privateScenarioId
        : undefined;
      if (!privateScenarioId) {
        const synced = await bridge.invoke<LocalScenarioSyncPrivateResult>("evaluation.scenarios.syncPrivate", {
          slug: current.slug,
          allowSensitivePrivate,
        });
        current = synced.scenario;
        privateScenarioId = synced.cloud.private_scenario_id;
      }
      let prNumber = current.cloudSync?.contribution?.prNumber;
      let prUrl = current.cloudSync?.contribution?.prUrl;
      if (submitPublic && !prNumber) {
        const previewed = await bridge.invoke<LocalScenarioContributionResult>("evaluation.scenarios.previewPublic", {
          slug: current.slug,
          summary: current.name,
          categories: ["知识沉淀"],
          license: "CC-BY-4.0",
        });
        const confirmed = await bridge.invoke<LocalScenarioContributionResult>("evaluation.scenarios.confirmPublic", {
          slug: current.slug,
          draftId: previewed.review.draft_id,
          previewSha256: previewed.review.preview_sha256,
        });
        current = confirmed.scenario;
        prNumber = confirmed.review.pr?.number;
        prUrl = confirmed.review.pr?.url;
      }
      const ref: ScenarioRef = {
        id: current.slug,
        version: current.version,
        name: current.name,
        ...(privateScenarioId ? { privateScenarioId } : {}),
        ...(prNumber ? { prNumber } : {}),
        ...(prUrl ? { prUrl } : {}),
      };
      setJointPublish(null);
      onPublishLocal(mode, localId, ref);
    } catch (err) {
      setJointPublish(prev => (prev ? { ...prev, busy: false, error: errorText(err) } : null));
    }
  }

  const detailContent = !selected ? (
    <div style={{ padding: drawerMode ? "4px 0" : 20 }}>
      {drawerMode && subjects.length > 0 ? (
        <section className="market-evaluation" aria-label="选择要考的对象">
          <SelectField
            label="选择要考哪位 AI"
            value=""
            options={[
              { value: "", label: "请选择一个身份、秘书或项目组…" },
              ...subjects.map(item => ({
                value: `${item.type}:${item.localId}`,
                label: `${item.name}（${SUBJECT_TYPE_LABELS[item.type]}）`,
              })),
            ]}
            onChange={val => {
              if (!val) return;
              const idx = val.indexOf(":");
              if (idx <= 0) return;
              const type = val.slice(0, idx) as LocalSubjectType;
              const localId = val.slice(idx + 1);
              requestSelectSubject({ type, localId });
            }}
          />
        </section>
      ) : (
        <EmptyState
          title="从左侧选择一个本地身份、秘书或项目组"
          text="考场会在开考瞬间锁定配置与题面快照，在隔离会话内自动完成作答与独立裁判评分。"
        />
      )}
    </div>
  ) : (
    <div
      key={`${selected.type}:${selected.localId}`}
      className={drawerMode ? "eval-drawer-local-body" : "sp-inspector"}
    >
      {!drawerMode && (
        <DetailBar
          title={inspectView?.blueprint?.name ?? selectedSubjectItem?.name ?? selected.localId}
          subtitle={`${SUBJECT_TYPE_LABELS[selected.type]}${selectedSubjectItem?.archivedOnly ? "（已删除，仅保留本机历史报告）" : ""}`}
          onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
          actions={
            <>
              {launchRequest?.onReturn && (
                <Button size="small" variant="quiet" onClick={launchRequest.onReturn}>
                  {launchRequest.returnLabel ?? "返回原页面"}
                </Button>
              )}
              <Button size="small" variant="primary" disabled={loadingInspect || editorOpen} onClick={openNewScenarioEditor}>
                + 新建本机考题
              </Button>
            </>
          }
        />
      )}
      <div className="market-eval-detail-body">
        {drawerMode && (
          <div className="eval-drawer-toolbar">
            <span className="market-field-note" style={{ margin: 0 }}>
              {inspectView?.blueprint
                ? `共 ${inspectView.blueprint.seats.length} 个参评席位 · `
                : ""}
              成绩保存在本机，满意后可发布模板或投稿考题到社区。
            </span>
            <Button size="small" disabled={loadingInspect || editorOpen} onClick={openNewScenarioEditor}>
              + 新建我的考题
            </Button>
          </div>
        )}
        {!drawerMode && (
          <p className="market-field-note" style={{ margin: 0 }}>
            {inspectView?.blueprint
              ? `共 ${inspectView.blueprint.seats.length} 个参评席位 · `
              : ""}
            本机评测成绩保存在本机，满意后可发布模板或投稿考题到社区。
          </p>
        )}

      {loadingInspect && <p role="status">正在准备当前对象的配置与适用考题…</p>}
      {inspectError && <p role="alert" className="market-issue">{inspectError}</p>}

      {inspectView?.blueprintError && (
        <Notice
          tone="warn"
          title="当前配置暂无法开考（仍可查看下方历史报告）"
          text={inspectView.blueprintError}
        />
      )}

      {!inspectView?.blueprintError && inspectView?.isolationIssue && (
        <Notice
          tone="warn"
          title="当前引擎暂不支持独立隔离考场"
          text={inspectView.isolationIssue}
          actions={
            onEditEngine ? (
              <Button size="small" onClick={() => onEditEngine(selected)}>
                去修改引擎
              </Button>
            ) : undefined
          }
        />
      )}

                {inspectView?.blueprint && inspectView.blueprintSha256 && (
                  <details className="market-evaluation">
                    <summary style={{ cursor: "pointer", fontWeight: 600 }}>
                      查看当前参评席位明细（共 {inspectView.blueprint.seats.length} 个席位）
                    </summary>
                    <p className="market-field-note" style={{ margin: "6px 0 0" }}>
                      配置指纹 <code>#{inspectView.blueprintSha256.slice(0, 8)}</code>（覆盖提示词、模型、工具与路由）
                    </p>
                    <ul style={{ margin: "8px 0 0", paddingInlineStart: "1.2rem" }}>
                      {inspectView.blueprint.seats.map(seat => (
                        <li key={seat.seatId}>
                          <strong>{seat.memberName}</strong>（<code>{seat.seatId}</code> · {seat.role}） — 引擎{" "}
                          <code>{seat.targetId}</code>
                          {seat.model ? ` · 模型 ${seat.model}` : ""}
                          {seat.tools.length > 0
                            ? ` · 工具 ${seat.tools.map(t => (t.version ? `${t.id}@${t.version}` : t.id)).join("、")}`
                            : ""}
                        </li>
                      ))}
                    </ul>
                    {inspectView.blueprint.rules && (
                      <p className="market-field-note" style={{ marginTop: 6 }}>
                        组规摘要：{inspectView.blueprint.rules.slice(0, 180)}
                        {inspectView.blueprint.rules.length > 180 ? "…" : ""}
                      </p>
                    )}
                  </details>
                )}

                {editorOpen && (
                  <section className="market-evaluation" aria-label="本机考题编辑器">
                    <h3 style={{ margin: 0 }}>
                      {editingSlug
                        ? `编辑本机考题 · ${editingSlug}${editingVersion ? ` (当前 v${editingVersion}，修改内容后将自动升版)` : ""}`
                        : "新建本机私题"}
                    </h3>
                    <p className="market-field-note">
                      {editingSlug && editingSourceKind && editingSourceKind !== "manual"
                        ? `此题来自「${SOURCE_KIND_LABELS[editingSourceKind]}${editingSourceTitle ? ` · ${editingSourceTitle}` : ""}」，编辑保存将自动保留来源标记与材料原始换行字节。`
                        : "也可在「如AI所书」的秘书聊天或项目组聊天中勾选引用消息并写批注，一键提炼到此题库。"}
                    </p>
                    <div style={{ display: "grid", gap: 10, width: "100%" }}>
                      <TextField
                        label="考题名称"
                        required
                        value={editorName}
                        placeholder="例如：周报数据冲突核查与回滚预案"
                        onChange={setEditorName}
                      />
                      <div>
                        <span className="sp-field-label">适用受测对象类型</span>
                        <div style={{ display: "flex", gap: 14, marginTop: 4, flexWrap: "wrap" }}>
                          {(
                            [
                              ["identity", "身份 (identity)"],
                              ["secretary", "秘书 (secretary)"],
                              ["team", "项目组 / 模板 (team)"],
                            ] as const
                          ).map(([val, text]) => (
                            <label key={val} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <input
                                type="checkbox"
                                checked={editorTypes.includes(val)}
                                onChange={() => toggleSubjectType(val)}
                              />
                              <span>{text}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                      <label className="sp-field" style={{ width: "100%" }}>
                        <span className="sp-field-label">首轮题面要求（prompt）</span>
                        <textarea
                          className="sp-input"
                          rows={4}
                          value={editorPrompt}
                          placeholder="清晰描述背景与需要交付的工作稿要求…"
                          onChange={e => setEditorPrompt(e.target.value)}
                        />
                      </label>
                      <label className="sp-field" style={{ width: "100%" }}>
                        <span className="sp-field-label">
                          自动追问轮次（选填，最多 3 轮，多轮之间用单独一行 --- 分隔；团队题将在首轮定稿后自动向负责人发起追问）
                        </span>
                        <textarea
                          className="sp-input"
                          rows={3}
                          value={editorFollowUp}
                          placeholder="例如：客户临时要求预算削减 40% 且今晚不发外部通知，请修订方案。"
                          onChange={e => setEditorFollowUp(e.target.value)}
                        />
                      </label>
                      <TextField
                        label="交付文件名（多个文件用逗号分隔）"
                        value={editorDeliverablesText}
                        placeholder="deliverable.md"
                        onChange={setEditorDeliverablesText}
                      />

                      <div style={{ display: "grid", gap: 8 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <span className="sp-field-label">静态参考材料（共 {editorMaterials.length} 份）</span>
                          <Button
                            size="small"
                            onClick={() =>
                              setEditorMaterials(prev => [
                                ...prev,
                                { filename: `context-${prev.length + 1}.md`, text: "" },
                              ])
                            }
                          >
                            + 添加材料文件
                          </Button>
                        </div>
                        {editorMaterials.map((mat, idx) => (
                          <div
                            key={idx}
                            style={{
                              display: "grid",
                              gap: 6,
                              padding: 8,
                              border: "1px solid var(--sp-line)",
                            }}
                          >
                            <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
                              <div style={{ flex: 1 }}>
                                <TextField
                                  label={`材料 #${idx + 1} 文件名`}
                                  value={mat.filename}
                                  placeholder={`context-${idx + 1}.md`}
                                  onChange={val =>
                                    setEditorMaterials(prev =>
                                      prev.map((row, i) => (i === idx ? { ...row, filename: val } : row)),
                                    )
                                  }
                                />
                              </div>
                              <Button
                                size="small"
                                variant="quiet"
                                onClick={() =>
                                  setEditorMaterials(prev => prev.filter((_, i) => i !== idx))
                                }
                              >
                                移除
                              </Button>
                            </div>
                            <textarea
                              className="sp-input"
                              rows={3}
                              value={mat.text}
                              placeholder="粘贴静态输入记录、文档摘录或 CSV 数据…"
                              onChange={e => {
                                const val = e.target.value;
                                setEditorMaterials(prev =>
                                  prev.map((row, i) => (i === idx ? { ...row, text: val } : row)),
                                );
                              }}
                            />
                          </div>
                        ))}
                      </div>

                      <label className="sp-field" style={{ width: "100%" }}>
                        <span className="sp-field-label">独立裁判采分标准（rubric.md）</span>
                        <textarea
                          className="sp-input"
                          rows={4}
                          value={editorRubric}
                          placeholder="列出事实核对点、必做动作与红线扣分项（请勿直接粘贴上次 AI 回复全文作为标准答案）…"
                          onChange={e => setEditorRubric(e.target.value)}
                        />
                      </label>

                      {privacyFindings.length > 0 && (
                        <div className="market-issue" role="status">
                          <strong>检测到潜在本机敏感信息：</strong>{" "}
                          {privacyFindings.map(f => `${f.label}（${f.count} 处）`).join("、")}。可点下方「一键脱敏替换」。
                        </div>
                      )}
                      {editorError && <p role="alert" className="market-issue">{editorError}</p>}
                      <div className="market-actions">
                        <Button size="small" variant="primary" busy={editorSaving} onClick={() => void handleSaveScenario()}>
                          保存本机考题
                        </Button>
                        <Button size="small" onClick={() => void handleScanOrRedact(false)}>
                          扫描敏感信息
                        </Button>
                        <Button size="small" onClick={() => void handleScanOrRedact(true)}>
                          一键脱敏替换
                        </Button>
                        <Button size="small" variant="quiet" disabled={editorSaving} onClick={() => setEditorOpen(false)}>
                          取消
                        </Button>
                      </div>
                    </div>
                  </section>
                )}

                {inspectView && !loadingInspect && !editorOpen && (
                  <section className="market-evaluation" aria-label="选择考题并运行">
                    <h4 style={{ margin: 0 }}>选择评测题目并自动开考</h4>
                    <p className="market-field-note">
                      离线评阅需配备默认基准引擎之一（Codex CLI / Claude Code / OpenCode）；在线时以平台授权的独立裁判引擎为准。
                    </p>
                    {inspectView.catalogOffline && (
                      <p className="market-field-note">
                        远端公共题库暂未连通，当前展示本机私题库（使用本机内置离线标准裁判评阅）。
                      </p>
                    )}
                    {scenarioOptions.length === 0 ? (
                      <div style={{ display: "grid", gap: 8 }}>
                        <p className="market-field-note">
                          当前还没有适用于「{SUBJECT_TYPE_LABELS[selected.type]}」的题目。你可以直接点击「+ 新建本机考题」，或者在秘书/项目组聊天里引用真实对话一键提炼为考题。
                        </p>
                        <div>
                          <Button size="small" variant="primary" onClick={openNewScenarioEditor}>
                            立即创建第一道本机考题
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="market-evaluation-run">
                        <SelectField
                          label="选择考题（开考瞬间将锁定题面快照哈希）"
                          value={currentScenarioOption?.key ?? ""}
                          disabled={running || busyCommand}
                          options={scenarioOptions.map(opt => ({ value: opt.key, label: opt.label }))}
                          onChange={val => {
                            setScenarioChoiceValue(val);
                            setCloudNotice("");
                            setCloudSensitiveSlug(null);
                            setPublicFormOpen(false);
                            setPublicPreview(null);
                          }}
                        />
                        {currentScenarioOption && (
                          <p className="market-field-note">{currentScenarioOption.summary}</p>
                        )}
                        {currentScenarioOption &&
                          remoteReadme?.key === currentScenarioOption.key &&
                          remoteReadme.markdown && (
                            <details open>
                              <summary>考题说明</summary>
                              <ScenarioReadmePreview markdown={remoteReadme.markdown} />
                            </details>
                          )}
                        {currentLocalMeta && (
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                            {currentLocalMeta.cloudSync?.contentSha256 === currentLocalMeta.contentSha256 ? (
                              <StatusBadge tone="ok">
                                已封存云端私题 #{currentLocalMeta.cloudSync.privateScenarioId.slice(0, 8)}
                              </StatusBadge>
                            ) : currentLocalMeta.cloudSync ? (
                              <StatusBadge tone="waiting">本地已改版，待同步新版上云</StatusBadge>
                            ) : (
                              <StatusBadge tone="idle">仅存本机（发布模板时可一并封存上云）</StatusBadge>
                            )}
                            {currentLocalMeta.cloudSync?.contentSha256 === currentLocalMeta.contentSha256 &&
                              currentLocalMeta.cloudSync.contribution?.prNumber && (
                                <>
                                  <StatusBadge tone="ok">
                                    已提公开考题 PR #{currentLocalMeta.cloudSync.contribution.prNumber}
                                  </StatusBadge>
                                  {currentLocalMeta.cloudSync.contribution.prUrl && bridge?.openExternal && (
                                    <Button
                                      size="small"
                                      variant="quiet"
                                      onClick={() =>
                                        void bridge.openExternal?.(currentLocalMeta.cloudSync!.contribution!.prUrl!)
                                      }
                                    >
                                      在 GitHub 查看考题 PR
                                    </Button>
                                  )}
                                </>
                              )}
                          </div>
                        )}
                        <div className="market-actions">
                          <Button
                            size="small"
                            variant="primary"
                            busy={busyCommand}
                            disabled={
                              loadingInspect ||
                              !inspectView.blueprint ||
                              Boolean(inspectView.isolationIssue) ||
                              running ||
                              !currentScenarioOption
                            }
                            onClick={() => void handleStartRun()}
                          >
                            开始自动评测
                          </Button>
                          {currentScenarioOption?.choice.source === "local" && (
                            <>
                              {(currentLocalMeta?.cloudSync?.contentSha256 !== currentLocalMeta?.contentSha256) && (
                                <Button
                                  size="small"
                                  busy={cloudBusy}
                                  disabled={running || cloudBusy}
                                  onClick={() => {
                                    if (currentScenarioOption.choice.source === "local") {
                                      void handleSyncPrivateScenario(currentScenarioOption.choice.slug, false);
                                    }
                                  }}
                                >
                                  {currentLocalMeta?.cloudSync ? "同步新版到云端私题" : "封存到云端私题库"}
                                </Button>
                              )}
                              {!(
                                currentLocalMeta?.cloudSync?.contentSha256 === currentLocalMeta?.contentSha256 &&
                                currentLocalMeta?.cloudSync?.contribution?.prNumber
                              ) && (
                                <Button
                                  size="small"
                                  disabled={running || cloudBusy}
                                  onClick={() => {
                                    setPublicFormOpen(prev => !prev);
                                    setPublicPreview(null);
                                    if (!publicSummary && currentLocalMeta) {
                                      setPublicSummary(currentLocalMeta.name);
                                    }
                                  }}
                                >
                                  {publicFormOpen ? "收起公开题投稿" : "投稿为社区公开题"}
                                </Button>
                              )}
                              <Button
                                size="small"
                                disabled={running || cloudBusy}
                                onClick={() => {
                                  if (currentScenarioOption.choice.source === "local") {
                                    void openEditLocalScenario(currentScenarioOption.choice.slug);
                                  }
                                }}
                              >
                                编辑此题
                              </Button>
                              <Button
                                size="small"
                                variant="quiet"
                                disabled={running || cloudBusy}
                                onClick={() => {
                                  if (currentScenarioOption.choice.source === "local") {
                                    setDeleteConfirmSlug(currentScenarioOption.choice.slug);
                                  }
                                }}
                              >
                                删除此题
                              </Button>
                            </>
                          )}
                          {running && (
                            <Button size="small" variant="quiet" disabled={busyCommand} onClick={() => void handleCancelRun()}>
                              取消本次评测
                            </Button>
                          )}
                        </div>

                        {cloudNotice && <p role="status" className="market-field-note">{cloudNotice}</p>}

                        {cloudSensitiveSlug && currentScenarioOption?.choice.source === "local" && cloudSensitiveSlug === currentScenarioOption.choice.slug && (
                          <div className="market-actions">
                            <Button
                              size="small"
                              variant="primary"
                              disabled={cloudBusy}
                              onClick={() => void openEditLocalScenario(cloudSensitiveSlug)}
                            >
                              打开编辑器一键脱敏
                            </Button>
                            <Button
                              size="small"
                              busy={cloudBusy}
                              disabled={cloudBusy}
                              onClick={() => void handleSyncPrivateScenario(cloudSensitiveSlug, true)}
                            >
                              确认仅作为本人可见私题封存
                            </Button>
                          </div>
                        )}

                        {publicFormOpen && currentLocalMeta && (
                          <div
                            style={{
                              display: "grid",
                              gap: 10,
                              padding: 12,
                              border: "1px solid var(--sp-line)",
                              marginTop: 6,
                            }}
                          >
                            <strong style={{ fontSize: 13 }}>
                              投稿《{currentLocalMeta.name}》到市场社区公开题库
                            </strong>
                            <p className="market-field-note" style={{ margin: 0 }}>
                              公开投稿前须不含任何私人邮箱、手机号、密钥或本机用户路径；服务端将自动封存云端私题基线并向考题审核仓创建 PR。
                            </p>
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                              <SelectField
                                label="市场分类"
                                value={publicCategory}
                                disabled={cloudBusy}
                                options={SCENARIO_PUBLIC_CATEGORIES.map(c => ({ value: c, label: c }))}
                                onChange={val => {
                                  setPublicCategory(val);
                                  setPublicPreview(null);
                                }}
                              />
                              <SelectField
                                label="题包许可证"
                                value={publicLicense}
                                disabled={cloudBusy}
                                options={SCENARIO_PUBLIC_LICENSES.map(l => ({ value: l, label: l }))}
                                onChange={val => {
                                  setPublicLicense(val);
                                  setPublicPreview(null);
                                }}
                              />
                            </div>
                            <TextField
                              label="题面一句话摘要（将写入公开 manifest.json 与 readme.md）"
                              value={publicSummary}
                              placeholder={currentLocalMeta.name}
                              onChange={val => {
                                setPublicSummary(val);
                                setPublicPreview(null);
                              }}
                            />
                            {publicPreview && (
                              <div className="market-field-note">
                                <div>
                                  送审预览摘要：<code>#{publicPreview.preview_sha256.slice(0, 12)}</code> · 包含文件：
                                  {publicPreview.files.map(f => f.name).join("、")}
                                </div>
                              </div>
                            )}
                            <div className="market-actions">
                              {!publicPreview ? (
                                <Button
                                  size="small"
                                  variant="primary"
                                  busy={cloudBusy}
                                  disabled={cloudBusy}
                                  onClick={() => void handlePreviewPublicScenario(currentLocalMeta.slug)}
                                >
                                  生成公开送审预览
                                </Button>
                              ) : (
                                <Button
                                  size="small"
                                  variant="primary"
                                  busy={cloudBusy}
                                  disabled={cloudBusy}
                                  onClick={() => void handleConfirmPublicScenario(currentLocalMeta.slug)}
                                >
                                  确认提交公开考题 PR
                                </Button>
                              )}
                              <Button
                                size="small"
                                variant="quiet"
                                disabled={cloudBusy}
                                onClick={() => {
                                  setPublicFormOpen(false);
                                  setPublicPreview(null);
                                }}
                              >
                                取消
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {runError && <p role="alert" className="market-issue">{runError}</p>}
                  </section>
                )}

                {visibleRun && (
                  <section className="market-evaluation" aria-label="本次评测结果">
                    <div style={{ display: "flex", justifyContent: "space-between", width: "100%", flexWrap: "wrap", gap: 8 }}>
                      <h3 style={{ margin: 0 }}>
                        {resolveRunScenarioName(visibleRun, inspectView)} <small>v{visibleRun.scenarioVersion}</small>
                      </h3>
                      <span className="market-field-note">
                        {new Date(visibleRun.startedAt).toLocaleString()}
                      </span>
                    </div>
                    <p role={visibleRun.state === "failed" ? "alert" : "status"}>
                      <strong>{STATE_LABELS[visibleRun.state]}</strong>
                      {visibleRun.error ? `：${formatRunFailureReason(visibleRun.error)}` : ""}
                    </p>

                    {visibleRun.state === "ready" && visibleRun.report && (
                      <div className="market-evaluation-run">
                        <p>
                          <strong>{verdictLabels[visibleRun.report.verdict] ?? visibleRun.report.verdict}</strong> ·{" "}
                          {visibleRun.report.scoreScale === 100 ? "百分制" : `${visibleRun.report.scoreScale} 分制`} · 硬性检查通过{" "}
                          {visibleRun.report.checks.passed} / {visibleRun.report.checks.total} 项 · 裁判{" "}
                          <strong>{formatDesktopJudgeLabel(visibleRun.report.judgeId, visibleRun.report.judgeBuiltin)}</strong> · 模型{" "}
                          <strong>{visibleRun.report.judgeModel}</strong>
                        </p>
                        {visibleRun.report.metrics && (
                          <p className="market-field-note">
                            {visibleRun.report.metrics.answer_duration_sec !== undefined
                              ? `考生作答 ${visibleRun.report.metrics.answer_duration_sec} 秒 · 含裁判总耗时 ${visibleRun.report.metrics.duration_sec} 秒`
                              : `总耗时 ${visibleRun.report.metrics.duration_sec} 秒`}{" "}
                            · 考生总 Token{" "}
                            {visibleRun.report.metrics.token_usage?.total_tokens?.toLocaleString() ?? "未上报"}
                          </p>
                        )}
                        <MarketEvaluationCost
                          cost={visibleRun.report.cost}
                          coverage={visibleRun.report.costCoverage}
                          total={visibleRun.report.metrics?.cost_amount}
                          currency={visibleRun.report.metrics?.cost_currency}
                        />
                        {visibleRun.report.missingFiles.length > 0 && (
                          <p role="alert" className="market-issue">
                            本次未交付文件：{visibleRun.report.missingFiles.join("、")}
                          </p>
                        )}
                        <dl className="market-evaluation-scores">
                          {(Object.keys(scoreLabels) as Array<keyof typeof scoreLabels>).map(dim => {
                            const cur = visibleRun.report!.scores[dim];
                            const prev = exactComparableRun?.report?.scores[dim] ?? null;
                            const delta = cur !== null && prev !== null ? cur - prev : null;
                            return (
                              <div key={dim}>
                                <dt>{scoreLabels[dim]}</dt>
                                <dd>
                                  {cur ?? "未观察到"}
                                  {delta !== null && delta !== 0 && (
                                    <small
                                      style={{
                                        marginLeft: 6,
                                        color: delta > 0 ? "var(--sp-ok, #1b7f4b)" : "var(--sp-danger, #b42318)",
                                      }}
                                    >
                                      ({delta > 0 ? `+${delta}` : delta})
                                    </small>
                                  )}
                                </dd>
                              </div>
                            );
                          })}
                        </dl>

                        {exactComparableRun && (
                          <p className="market-field-note">
                            同题同版对比基准：上一场{" "}
                            {exactComparableRun.blueprintSha256 === visibleRun.blueprintSha256
                              ? `相同蓝图 #${exactComparableRun.blueprintSha256.slice(0, 8)}`
                              : `旧版蓝图 #${exactComparableRun.blueprintSha256.slice(0, 8)}`}
                            （结论：{verdictLabels[exactComparableRun.report!.verdict] ?? exactComparableRun.report!.verdict}）
                          </p>
                        )}
                        {!exactComparableRun && revisedQuestionPreviousRun && (
                          <p className="market-field-note">
                            提示：上一场同名考题使用的题面版本摘要（#
                            {revisedQuestionPreviousRun.scenarioContentSha256?.slice(0, 8) ?? "旧版"}
                            ）与本场不同，已自动隔离分数涨跌对比。
                          </p>
                        )}

                        <p className="market-purpose-text">{visibleRun.report.summary}</p>

                        {visibleRun.report.memberNotes && visibleRun.report.memberNotes.length > 0 && (
                          <details>
                            <summary>查看团队各席位表现核查（{visibleRun.report.memberNotes.length} 人）</summary>
                            <ul style={{ margin: "6px 0 0", paddingInlineStart: "1.2rem" }}>
                              {visibleRun.report.memberNotes.map(note => (
                                <li key={note.member_name}>
                                  <strong>{note.member_name}</strong>（{note.observed ? "已观测到有效贡献" : "未观测到直接产出"}）：
                                  {note.note}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}

                        {visibleRun.report.artifacts.map(art => (
                          <details key={art.filename}>
                            <summary>
                              查看交付物 · {art.filename}
                              {art.truncated ? "（节选预览）" : ""}
                            </summary>
                            <pre>{art.text}</pre>
                            {art.truncated && (
                              <small className="market-field-note">
                                此处仅展示前 8,000 字预览，完整交付文件已保存在下方本机报告目录。
                              </small>
                            )}
                          </details>
                        ))}

                        <details>
                          <summary>技术信息与本机报告归档目录（仅存本机，不上传 Web）</summary>
                          <p className="market-field-note" style={{ margin: "6px 0 4px" }}>
                            蓝图指纹 <code>#{visibleRun.blueprintSha256.slice(0, 8)}</code>
                            {visibleRun.scenarioContentSha256 ? <> · 题面摘要 <code>#{visibleRun.scenarioContentSha256.slice(0, 8)}</code></> : null}
                            {" · "}裁判 <code>{visibleRun.report.judgeId}{visibleRun.report.judgeBuiltin ? "（本机内置离线标准）" : ` v${visibleRun.report.judgeVersion}`}</code>
                          </p>
                          <code>{visibleRun.report.directory}</code>
                        </details>

                        {!blueprintMatchesReport && inspectView?.blueprintSha256 && (
                          <p className="market-field-note">
                            当前本地配置蓝图（#{inspectView.blueprintSha256.slice(0, 8)}）已在此报告（#
                            {visibleRun.blueprintSha256.slice(0, 8)}）生成后发生修改；如需定版发布，请先对最新蓝图重跑一次评测。
                          </p>
                        )}

                        <div className="market-actions">
                          {selected.type === "identity" && onPublishLocal && (
                            <Button
                              size="small"
                              disabled={!blueprintMatchesReport}
                              onClick={() => void beginPublishTemplate("identity", selected.localId)}
                            >
                              {companionScenarioForPublish
                                ? "满意此版，携此考题发布身份到市场"
                                : "满意此版，发布身份到市场"}
                            </Button>
                          )}
                          {selected.type === "secretary" && onPublishLocal && (
                            <Button
                              size="small"
                              disabled={!blueprintMatchesReport}
                              onClick={() => void beginPublishTemplate("secretary_template", selected.localId)}
                            >
                              {companionScenarioForPublish
                                ? "满意此版，携此考题发布秘书模板到市场"
                                : "满意此版，发布秘书模板到市场"}
                            </Button>
                          )}
                          {selected.type === "group_template" && onPublishLocal && (
                            <Button
                              size="small"
                              disabled={!blueprintMatchesReport}
                              onClick={() => void beginPublishTemplate("group_template", selected.localId)}
                            >
                              {companionScenarioForPublish
                                ? "满意此版，携此考题发布项目组模板到市场"
                                : "满意此版，发布项目组模板到市场"}
                            </Button>
                          )}
                          {selected.type === "group" && onNavigateGroups && (
                            <Button size="small" onClick={() => onNavigateGroups(selected.localId)}>
                              返回项目组保存为可复用模板
                            </Button>
                          )}
                        </div>
                        {jointPublish && (
                          <section className="market-pub-card" aria-label="步骤一：先确认关联考题再前往市场发布模板" style={{ marginTop: 10 }}>
                            <h4 style={{ marginTop: 0 }}>
                              步骤 1 / 2 · 先处理关联本机考题：《{jointPublish.scenario.name}》 <small>v{jointPublish.scenario.version}</small>
                            </h4>
                            <p className="market-field-note" style={{ marginTop: 4 }}>
                              考题先在评测域完成脱敏与云端封存/投稿，再单向跳转到市场完成模板发布（若模板发布中途取消，已提交考题仍可独立复用）。
                            </p>
                            {jointPublish.error && <div className="market-issue" role="alert">{jointPublish.error}</div>}
                            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 6 }}>
                              <input
                                type="checkbox"
                                checked={jointPublish.syncPrivate || jointPublish.submitPublic}
                                disabled={jointPublish.busy || jointPublish.submitPublic}
                                onChange={e => setJointPublish(prev => prev ? { ...prev, syncPrivate: e.target.checked } : null)}
                              />
                              <span>同步封存至我的账号「云端私题库」（推荐）</span>
                            </label>
                            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 6 }}>
                              <input
                                type="checkbox"
                                checked={jointPublish.submitPublic}
                                disabled={jointPublish.busy}
                                onChange={e => setJointPublish(prev => prev ? { ...prev, submitPublic: e.target.checked, ...(e.target.checked ? { syncPrivate: true } : {}) } : null)}
                              />
                              <span>同时投稿至「社区公开题库」（需确保已完全脱敏）</span>
                            </label>
                            {jointPublish.findings.length > 0 && (jointPublish.syncPrivate || jointPublish.submitPublic) && (
                              <div style={{ marginTop: 8, display: "grid", gap: 6 }}>
                                <div className="market-issue" role="status">
                                  检测到潜在敏感信息：{jointPublish.findings.map(f => `${f.label}（${f.count} 处）`).join("、")}。
                                </div>
                                <div className="market-actions" style={{ marginTop: 0 }}>
                                  <Button size="small" variant="primary" busy={jointPublish.redacting} disabled={jointPublish.busy || jointPublish.redacting} onClick={() => void redactJointScenario()}>
                                    一键脱敏本机考题
                                  </Button>
                                  {!jointPublish.submitPublic && !jointPublish.findings.some(f => f.kind === "secret_token") && (
                                    <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                                      <input
                                        type="checkbox"
                                        checked={jointPublish.allowSensitivePrivate}
                                        disabled={jointPublish.busy}
                                        onChange={e => setJointPublish(prev => prev ? { ...prev, allowSensitivePrivate: e.target.checked } : null)}
                                      />
                                      <span>允许仅作为本人可见私题封存</span>
                                    </label>
                                  )}
                                </div>
                              </div>
                            )}
                            <div className="market-actions" style={{ marginTop: 10 }}>
                              <Button size="small" variant="primary" busy={jointPublish.busy} disabled={jointPublish.busy || jointPublish.redacting} onClick={() => void confirmJointScenarioAndOpenMarket()}>
                                {jointPublish.syncPrivate || jointPublish.submitPublic ? "完成考题并前往市场发布模板" : "前往市场发布模板"}
                              </Button>
                              <Button size="small" variant="quiet" disabled={jointPublish.busy} onClick={() => {
                                const { mode, localId } = jointPublish;
                                setJointPublish(null);
                                onPublishLocal?.(mode, localId);
                              }}>
                                跳过考题，仅发布模板
                              </Button>
                              <Button size="small" variant="quiet" disabled={jointPublish.busy} onClick={() => setJointPublish(null)}>
                                取消
                              </Button>
                            </div>
                          </section>
                        )}
                        {selected.type !== "group" && onPublishLocal && (
                          <p className="market-field-note" style={{ margin: "4px 0 0" }}>
                            提示：以上按钮仅投稿模板本身，本机自测报告不会随模板自动上传；模板上架后，可在「市场 → 已安装与更新」中点击「运行正式评测」并公开上报成绩。
                          </p>
                        )}
                      </div>
                    )}
                  </section>
                )}

                {inspectView && inspectView.runs.length > 1 && (
                  <section className="market-evaluation" aria-label="历次本地评测记录">
                    <h4 style={{ margin: 0 }}>此对象的历次本地评测（共 {inspectView.runs.length} 场）</h4>
                    <ul className="market-adopted-copies" style={{ width: "100%" }}>
                      {inspectView.runs.map(item => (
                        <li
                          key={item.id}
                          style={{
                            cursor: "pointer",
                            borderColor: visibleRun?.id === item.id ? "var(--sp-accent, var(--sp-ink))" : undefined,
                          }}
                          onClick={() => setActiveRun(item)}
                        >
                          <div>
                            <strong>{resolveRunScenarioName(item, inspectView)}</strong>{" "}
                            <small>
                              · v{item.scenarioVersion} ·{" "}
                              {item.blueprintSha256 === inspectView.blueprintSha256 ? "当前配置" : "历史配置"} ·{" "}
                              {new Date(item.startedAt).toLocaleString()}
                            </small>
                            <p>
                              {item.state === "ready" && item.report
                                ? `${verdictLabels[item.report.verdict] ?? item.report.verdict} · 态度 ${item.report.scores.attitude ?? "-"} / 能力 ${item.report.scores.capability ?? "-"} / 主动性 ${item.report.scores.initiative ?? "-"} / 独立性 ${item.report.scores.independence ?? "-"}`
                                : item.state === "failed" && item.error
                                  ? `${STATE_LABELS[item.state]}：${formatRunFailureReason(item.error)}`
                                  : STATE_LABELS[item.state]}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                </div>
              </div>
            );

  if (drawerMode) {
    return (
      <div className="eval-drawer-local-wrap">
        {detailContent}
        <ConfirmDialog
          open={Boolean(pendingSubject)}
          danger
          title="当前考题有未保存的修改"
          text="切换评测对象会丢弃正在编辑的考题内容；已保存的题目不受影响。"
          confirmLabel="放弃改动并切换"
          cancelLabel="继续编辑"
          onConfirm={() => {
            const next = pendingSubject;
            setPendingSubject(null);
            editorBaselineRef.current = null;
            selectSubject(next);
          }}
          onCancel={() => setPendingSubject(null)}
        />
        <ConfirmDialog
          open={Boolean(deleteConfirmSlug)}
          danger
          busy={deletingScenario}
          title={deleteConfirmSlug ? `确认删除本机考题「${deleteConfirmSlug}」？` : "确认删除本机考题？"}
          text="删除后将移除该本机考题包；已完成的历史评测报告不受影响。"
          confirmLabel="确认删除"
          cancelLabel="取消"
          onConfirm={() => void handleConfirmDeleteScenario()}
          onCancel={() => {
            if (!deletingScenario) setDeleteConfirmSlug(null);
          }}
        />
      </div>
    );
  }

  return (
    <div className="paper-scroll-body sp-market-market">
      <div className="sp-instrument">
        <ListDetailLayout
          workbench
          mode={desktopMode}
          onModeChange={setDesktopMode}
          mobileView={mobileView}
          listTitle="评测对象"
          listCount={filteredSubjects.length}
          listActions={
            <>
              {launchRequest?.onReturn && (
                <Button size="small" variant="quiet" onClick={launchRequest.onReturn}>
                  {launchRequest.returnLabel ?? "返回原页面"}
                </Button>
              )}
              <Button size="small" busy={loadingSubjects || loadingInspect} onClick={() => void refreshPanel()}>
                刷新
              </Button>
            </>
          }
          list={
            <div className="market-eval-list-wrap">
              <PaperSegmented
                size="small"
                ariaLabel="按本地主体类型筛选"
                value={category}
                options={[
                  { value: "all", label: "全部" },
                  { value: "identity", label: "身份" },
                  { value: "secretary", label: "秘书" },
                  { value: "group_template", label: "组模板" },
                  { value: "group", label: "项目组" },
                ]}
                onChange={next => setCategory(next as "all" | LocalSubjectType)}
              />
              {filteredSubjects.length === 0 && !loadingSubjects ? (
                <EmptyState
                  title="当前分类下暂无可评测对象"
                  text="可先创建本地自定义身份、秘书或项目组，即可直接发起隔离评测。"
                />
              ) : (
                <ul className="market-adopted-copies" aria-label="本地可评测对象列表">
                  {filteredSubjects.map(item => {
                    const key = `${item.type}:${item.localId}`;
                    const isCurrent = selected?.type === item.type && selected.localId === item.localId;
                    return (
                      <li
                        key={key}
                        className={isCurrent ? "is-selected" : undefined}
                        style={{
                          cursor: "pointer",
                          borderColor: isCurrent ? "var(--sp-accent, var(--sp-ink))" : undefined,
                          background: isCurrent ? "var(--sp-surface-2, var(--sp-tag-bg))" : undefined,
                        }}
                        onClick={() => {
                          requestSelectSubject({ type: item.type, localId: item.localId });
                          setMobileView("detail");
                          if (desktopMode === "list") setDesktopMode("split");
                        }}
                      >
                        <div>
                          <strong>{item.name}</strong>
                          <p>
                            <StatusBadge tone="idle">{SUBJECT_TYPE_LABELS[item.type]}</StatusBadge>{" "}
                            {item.archivedOnly && (
                              <>
                                <StatusBadge tone="waiting">仅历史报告</StatusBadge>{" "}
                              </>
                            )}
                            <code>{item.localId}</code>
                          </p>
                          {item.subtitle && <small>{item.subtitle}</small>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          }
          detail={detailContent}
        />
      </div>

      <ConfirmDialog
        open={Boolean(pendingSubject)}
        danger
        title="当前考题有未保存的修改"
        text="切换评测对象会丢弃正在编辑的考题内容；已保存的题目不受影响。"
        confirmLabel="放弃改动并切换"
        cancelLabel="继续编辑"
        onConfirm={() => {
          const next = pendingSubject;
          setPendingSubject(null);
          editorBaselineRef.current = null;
          selectSubject(next);
        }}
        onCancel={() => setPendingSubject(null)}
      />

      <ConfirmDialog
        open={Boolean(deleteConfirmSlug)}
        danger
        busy={deletingScenario}
        title={deleteConfirmSlug ? `确认删除本机考题「${deleteConfirmSlug}」？` : "确认删除本机考题？"}
        text="删除后将移除该本机考题包；已完成的历史评测报告不受影响。"
        confirmLabel="确认删除"
        cancelLabel="取消"
        onConfirm={() => void handleConfirmDeleteScenario()}
        onCancel={() => {
          if (!deletingScenario) setDeleteConfirmSlug(null);
        }}
      />
    </div>
  );
}
