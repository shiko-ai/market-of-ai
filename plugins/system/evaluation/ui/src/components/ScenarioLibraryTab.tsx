import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  ConfirmDialog,
  DetailBar,
  EMPTY_FILTER_STATE,
  EmptyState,
  FilterBar,
  ListDetailLayout,
  Notice,
  WorkbenchList,
  applyFilterState,
  useCardDensity,
  useUiBridge,
  useViewportTier,
  type FilterField,
  type FilterState,
  type ListDetailMode,
  type WorkbenchCardProps,
} from "@vortex-of-ai/ai-weaver-ui/react";
import type { AssessmentSubjectType } from "@shiko-ai/system-shared/browser";
import type { LocalSubjectSummaryItem, LocalSubjectType } from "../../../src/market-local-evaluation.js";
import type { ScenarioOption } from "../../../src/market-assessment-library.js";
import type {
  LocalScenarioDetail,
  LocalScenarioMeta,
  PrivacyFinding,
} from "../../../src/market-local-scenarios.js";
import type {
  LocalScenarioContributionResult,
  ScenarioContributionReview,
} from "../../../src/market-local-scenario-cloud.js";
import { errorText } from "../identity-model.js";
import { SelectField, TextField } from "./EvalFormFields.js";
import { subjectTemplateLabels } from "./evaluation-labels.js";
import { ScenarioReadmePreview } from "./ScenarioReadmePreview.js";

const SCENARIO_PUBLIC_CATEGORIES = [
  "知识沉淀",
  "协作管理",
  "秘书",
  "研发",
  "架构",
  "工程",
  "史官",
] as const;

const SCENARIO_PUBLIC_LICENSES = ["CC-BY-4.0", "Apache-2.0", "MIT", "CC0-1.0"] as const;

const SUBJECT_TYPE_LABELS: Record<LocalSubjectType, string> = {
  identity: "身份",
  secretary: "秘书",
  group_template: "项目组模板",
  group: "项目组",
};

function assessmentTypeForLocal(type: LocalSubjectType): AssessmentSubjectType {
  if (type === "identity") return "identity";
  if (type === "secretary") return "secretary";
  return "team";
}

type ScenarioSelection =
  | { kind: "local"; slug: string }
  | { kind: "public"; id: string };

interface Props {
  active: boolean;
  subjects: LocalSubjectSummaryItem[];
  onLaunchExam: (subject: { type: LocalSubjectType; localId: string }, scenarioSlug?: string) => void;
  onSelectedPublicIdChange?: (scenarioId: string | null) => void;
}

export function ScenarioLibraryTab({
  active,
  subjects,
  onLaunchExam,
  onSelectedPublicIdChange,
}: Props) {
  const bridge = useUiBridge();
  const tier = useViewportTier();
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const { density, setDensity } = useCardDensity(desktopMode);
  const [filter, setFilter] = useState<FilterState>(EMPTY_FILTER_STATE);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [localScenarios, setLocalScenarios] = useState<LocalScenarioMeta[]>([]);
  const [publicScenarios, setPublicScenarios] = useState<ScenarioOption[]>([]);
  const [selected, setSelected] = useState<ScenarioSelection | null>(null);
  const [localDetail, setLocalDetail] = useState<LocalScenarioDetail | null>(null);
  const [publicReadme, setPublicReadme] = useState<{ key: string; markdown?: string }>();
  const [examTargetValue, setExamTargetValue] = useState("");

  // Editor state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSlug, setEditingSlug] = useState<string | undefined>(undefined);
  const [editingVersion, setEditingVersion] = useState<string | undefined>(undefined);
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

  // Public contribution & delete state
  const [publicFormOpen, setPublicFormOpen] = useState(false);
  const [publicCategory, setPublicCategory] = useState<string>("知识沉淀");
  const [publicLicense, setPublicLicense] = useState<string>("CC-BY-4.0");
  const [publicSummary, setPublicSummary] = useState("");
  const [publicPreview, setPublicPreview] = useState<ScenarioContributionReview | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudNotice, setCloudNotice] = useState("");
  const [deleteConfirmSlug, setDeleteConfirmSlug] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadLibrary = useCallback(async () => {
    if (!bridge) return;
    setLoading(true);
    setError("");
    try {
      const [localList, remoteInspect] = await Promise.all([
        bridge.invoke<LocalScenarioMeta[]>("evaluation.scenarios.list", {}).catch(() => [] as LocalScenarioMeta[]),
        bridge
          .invoke<{ scenarios: ScenarioOption[] }>("evaluation.secretary.inspect", {})
          .catch(() => ({ scenarios: [] as ScenarioOption[] })),
      ]);
      const locals = Array.isArray(localList) ? localList : [];
      const publics = (remoteInspect?.scenarios ?? []).filter(row => !("private_scenario_id" in row));
      setLocalScenarios(locals);
      setPublicScenarios(publics);
      setSelected(prev => {
        if (prev?.kind === "local" && locals.some(item => item.slug === prev.slug)) return prev;
        if (prev?.kind === "public" && publics.some(item => item.id === prev.id)) return prev;
        if (locals[0]) return { kind: "local", slug: locals[0].slug };
        if (publics[0]) return { kind: "public", id: publics[0].id };
        return null;
      });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    if (active) void loadLibrary();
  }, [active, loadLibrary]);

  const selectedLocalMeta = useMemo(
    () => (selected?.kind === "local" ? localScenarios.find(item => item.slug === selected.slug) ?? null : null),
    [selected, localScenarios],
  );
  const selectedPublic = useMemo(
    () => (selected?.kind === "public" ? publicScenarios.find(item => item.id === selected.id) ?? null : null),
    [selected, publicScenarios],
  );

  useEffect(() => {
    onSelectedPublicIdChange?.(!editorOpen && selectedPublic ? selectedPublic.id : null);
  }, [editorOpen, onSelectedPublicIdChange, selectedPublic]);

  // Fetch local scenario full detail when selected
  useEffect(() => {
    if (!bridge || selected?.kind !== "local") {
      setLocalDetail(null);
      return;
    }
    let alive = true;
    void bridge
      .invoke<LocalScenarioDetail | null>("evaluation.scenarios.get", { slug: selected.slug })
      .then(detail => {
        if (alive) setLocalDetail(detail);
      })
      .catch(() => {
        if (alive) setLocalDetail(null);
      });
    return () => {
      alive = false;
    };
  }, [bridge, selected]);

  // Fetch public scenario human-readable readme_markdown when selected
  useEffect(() => {
    if (!bridge || !selectedPublic || "private_scenario_id" in selectedPublic) {
      setPublicReadme(undefined);
      return;
    }
    const key = `${selectedPublic.id}@${selectedPublic.version}@${selectedPublic.commit_sha}`;
    let alive = true;
    void bridge
      .invoke<{ readme_markdown?: string }>("evaluation.secretary.scenarioReadme", {
        scenario: {
          id: selectedPublic.id,
          version: selectedPublic.version,
          commit: selectedPublic.commit_sha,
        },
      })
      .then(res => {
        if (alive) setPublicReadme({ key, markdown: res?.readme_markdown });
      })
      .catch(() => {
        if (alive) setPublicReadme({ key, markdown: undefined });
      });
    return () => {
      alive = false;
    };
  }, [bridge, selectedPublic]);

  // Applicable subjects for quick "用此题开考"
  const activeSubjectTypes = useMemo<AssessmentSubjectType[]>(() => {
    if (selectedLocalMeta) return selectedLocalMeta.subjectTypes;
    if (selectedPublic?.scenario_spec?.subject_types?.length) {
      return selectedPublic.scenario_spec.subject_types.filter(
        (t): t is AssessmentSubjectType => t === "identity" || t === "secretary" || t === "team",
      );
    }
    return ["identity", "secretary", "team"];
  }, [selectedLocalMeta, selectedPublic]);

  const matchingSubjects = useMemo(
    () => subjects.filter(item => activeSubjectTypes.includes(assessmentTypeForLocal(item.type))),
    [subjects, activeSubjectTypes],
  );

  useEffect(() => {
    if (matchingSubjects.length === 0) {
      setExamTargetValue("");
      return;
    }
    setExamTargetValue(prev => {
      if (matchingSubjects.some(item => `${item.type}:${item.localId}` === prev)) return prev;
      return `${matchingSubjects[0].type}:${matchingSubjects[0].localId}`;
    });
  }, [matchingSubjects]);

  type ScenarioListItem =
    | { kind: "local"; key: string; meta: LocalScenarioMeta }
    | { kind: "public"; key: string; option: ScenarioOption };

  const allItems = useMemo<ScenarioListItem[]>(() => {
    const out: ScenarioListItem[] = [];
    for (const meta of localScenarios) out.push({ kind: "local", key: `local:${meta.slug}`, meta });
    for (const option of publicScenarios) out.push({ kind: "public", key: `public:${option.id}`, option });
    return out;
  }, [localScenarios, publicScenarios]);

  const filterFields = useMemo<FilterField[]>(
    () => [
      {
        id: "source",
        label: "来源",
        quick: true,
        options: [
          { value: "local", label: `本机私题 (${localScenarios.length})` },
          { value: "public", label: `公共题库 (${publicScenarios.length})` },
        ],
      },
    ],
    [localScenarios.length, publicScenarios.length],
  );

  const listItems = useMemo(
    () =>
      applyFilterState(allItems, filter, {
        search: item => {
          const subjectLabels = (
            item.kind === "local" ? item.meta.subjectTypes : item.option.scenario_spec?.subject_types ?? []
          ).map(t => subjectTemplateLabels[t] ?? t);
          return item.kind === "local"
            ? [item.meta.name, item.meta.slug, ...subjectLabels]
            : [item.option.name, item.option.id, ...subjectLabels];
        },
        fields: { source: item => item.kind },
      }),
    [allItems, filter],
  );

  const renderScenarioCard = useCallback((item: ScenarioListItem): WorkbenchCardProps => {
    const title = item.kind === "local" ? item.meta.name : item.option.name;
    const version = item.kind === "local" ? item.meta.version : item.option.version;
    const subjectLabels = (
      item.kind === "local"
        ? item.meta.subjectTypes
        : item.option.scenario_spec?.subject_types ?? []
    ).map(t => subjectTemplateLabels[t] ?? t);
    const prNumber = item.kind === "local" ? item.meta.cloudSync?.contribution?.prNumber : undefined;
    const metaParts = [
      `v${version}`,
      subjectLabels.length > 0 ? `适用：${subjectLabels.join(" / ")}` : undefined,
      prNumber ? `PR #${prNumber}` : undefined,
    ].filter(Boolean);
    return {
      title,
      meta: metaParts.join(" · "),
      status:
        item.kind === "local"
          ? { tone: "waiting", label: "本机私题" }
          : { tone: "idle", label: "公共题库" },
      tags: subjectLabels,
    };
  }, []);

  function openNewScenario() {
    setEditingSlug(undefined);
    setEditingVersion(undefined);
    setEditorName("");
    setEditorPrompt("");
    setEditorFollowUp("");
    setEditorDeliverablesText("deliverable.md");
    setEditorMaterials([]);
    setEditorRubric("");
    setEditorTypes(["identity", "secretary", "team"]);
    setPrivacyFindings([]);
    setEditorError("");
    setPublicFormOpen(false);
    setPublicPreview(null);
    setCloudNotice("");
    setEditorOpen(true);
    setMobileView("detail");
  }

  async function openEditLocalScenario(slug: string) {
    if (!bridge) return;
    setEditorError("");
    try {
      const detail = await bridge.invoke<LocalScenarioDetail | null>("evaluation.scenarios.get", { slug });
      if (!detail) {
        setError("找不到该本机考题。");
        return;
      }
      setEditingSlug(detail.slug);
      setEditingVersion(detail.version);
      setEditorName(detail.name);
      setEditorPrompt(detail.prompt);
      setEditorFollowUp(detail.followUpTurns.join("\n"));
      setEditorDeliverablesText(detail.deliverables.join(", "));
      setEditorMaterials(detail.materials.map(m => ({ filename: m.filename, text: m.text })));
      setEditorRubric(detail.rubric);
      setEditorTypes(detail.subjectTypes);
      setPrivacyFindings([]);
      setPublicFormOpen(false);
      setPublicPreview(null);
      setEditorOpen(true);
      setMobileView("detail");
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  async function handleScanPrivacy() {
    if (!bridge) return;
    setEditorError("");
    try {
      const res = await bridge.invoke<{ findings: PrivacyFinding[] }>("evaluation.scenarios.scanPrivacy", {
        prompt: editorPrompt,
        followUpTurns: editorFollowUp.split("\n").map(s => s.trim()).filter(Boolean),
        rubric: editorRubric,
        materials: editorMaterials,
      });
      setPrivacyFindings(res.findings);
    } catch (cause) {
      setEditorError(errorText(cause));
    }
  }

  async function handleRedactPrivacy() {
    if (!bridge) return;
    setEditorError("");
    try {
      const res = await bridge.invoke<{
        prompt: string;
        followUpTurns: string[];
        rubric: string;
        materials: Array<{ filename: string; text: string }>;
        findings: PrivacyFinding[];
      }>("evaluation.scenarios.redactPrivacy", {
        prompt: editorPrompt,
        followUpTurns: editorFollowUp.split("\n").map(s => s.trim()).filter(Boolean),
        rubric: editorRubric,
        materials: editorMaterials,
      });
      setEditorPrompt(res.prompt);
      setEditorFollowUp(res.followUpTurns.join("\n"));
      setEditorRubric(res.rubric);
      setEditorMaterials(res.materials);
      setPrivacyFindings(res.findings);
    } catch (cause) {
      setEditorError(errorText(cause));
    }
  }

  async function handleSaveScenario() {
    if (!bridge || editorSaving) return;
    setEditorError("");
    const name = editorName.trim();
    const prompt = editorPrompt.trim();
    const deliverables = editorDeliverablesText
      .split(/[,\n]/)
      .map(s => s.trim())
      .filter(Boolean);
    if (!name || !prompt || deliverables.length === 0 || editorTypes.length === 0) {
      setEditorError("请填写考题名称、适用对象、核心任务说明以及至少一个交付文件名。");
      return;
    }
    setEditorSaving(true);
    try {
      const saved = await bridge.invoke<LocalScenarioMeta>("evaluation.scenarios.save", {
        ...(editingSlug ? { slug: editingSlug } : {}),
        ...(editingVersion ? { version: editingVersion } : {}),
        name,
        subjectTypes: editorTypes,
        prompt,
        followUpTurns: editorFollowUp.split("\n").map(s => s.trim()).filter(Boolean),
        deliverables,
        materials: editorMaterials.filter(m => m.filename.trim() && m.text.trim()),
        rubric: editorRubric,
      });
      setEditorOpen(false);
      setSelected({ kind: "local", slug: saved.slug });
      await loadLibrary();
    } catch (cause) {
      setEditorError(errorText(cause));
    } finally {
      setEditorSaving(false);
    }
  }

  async function handlePreviewPublicScenario(slug: string) {
    if (!bridge || cloudBusy) return;
    setCloudBusy(true);
    setCloudNotice("");
    setPublicPreview(null);
    try {
      const res = await bridge.invoke<LocalScenarioContributionResult>(
        "evaluation.scenarios.previewPublic",
        {
          slug,
          categories: [publicCategory],
          license: publicLicense,
          summary: publicSummary.trim() || selectedLocalMeta?.name || slug,
        },
      );
      setPublicPreview(res.review);
      setCloudNotice("已通过隐私脱敏扫描并生成公开送审预览，确认无误后点击下方按钮提交社区 PR。");
    } catch (cause) {
      setCloudNotice(errorText(cause));
    } finally {
      setCloudBusy(false);
    }
  }

  async function handleConfirmPublicScenario(slug: string) {
    if (!bridge || cloudBusy || !publicPreview) return;
    setCloudBusy(true);
    setCloudNotice("");
    try {
      const res = await bridge.invoke<LocalScenarioContributionResult>(
        "evaluation.scenarios.confirmPublic",
        {
          slug,
          draftId: publicPreview.draft_id,
          previewSha256: publicPreview.preview_sha256,
        },
      );
      setPublicFormOpen(false);
      setPublicPreview(null);
      setCloudNotice(
        res.review?.pr?.number
          ? `已提交社区公开考题审核 PR #${res.review.pr.number}！审核合入后将进入公共题库。`
          : "已提交社区公开考题审核请求。",
      );
      await loadLibrary();
    } catch (cause) {
      setCloudNotice(errorText(cause));
    } finally {
      setCloudBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (!bridge || !deleteConfirmSlug || deleting) return;
    setDeleting(true);
    try {
      await bridge.invoke("evaluation.scenarios.delete", { slug: deleteConfirmSlug });
      setDeleteConfirmSlug(null);
      setPublicFormOpen(false);
      setPublicPreview(null);
      setCloudNotice("");
      await loadLibrary();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setDeleting(false);
    }
  }

  function launchExamWithSelected() {
    if (!examTargetValue) return;
    const idx = examTargetValue.indexOf(":");
    if (idx <= 0) return;
    const type = examTargetValue.slice(0, idx) as LocalSubjectType;
    const localId = examTargetValue.slice(idx + 1);
    onLaunchExam(
      { type, localId },
      selected?.kind === "local" ? selected.slug : undefined,
    );
  }

  const toggleSubjectType = (t: AssessmentSubjectType) => {
    setEditorTypes(prev => (prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]));
  };

  const selectedKey = selected
    ? selected.kind === "local"
      ? `local:${selected.slug}`
      : `public:${selected.id}`
    : null;

  return (
    <div className="sp-instrument path-instrument sp-market-market">
      <ListDetailLayout
        workbench
        persistKey="shiko.split.evalScenarios"
        splitShare={tier === "tablet" ? 42 : 30}
        mode={desktopMode}
        onModeChange={setDesktopMode}
        mobileView={mobileView}
        detailSwapKey={editorOpen ? `editor:${editingSlug ?? "new"}` : (selectedKey ?? "empty")}
        listTitle="考题库"
        listCount={allItems.length}
        listActions={
          <>
            <Button
              size="small"
              variant="quiet"
              iconOnly
              busy={loading}
              aria-label="刷新考题库"
              title="刷新考题库"
              onClick={() => void loadLibrary()}
            >
              <svg className="icon" aria-hidden="true">
                <use href="#i-refresh" />
              </svg>
            </Button>
            <Button size="small" variant="primary" onClick={openNewScenario}>
              + 新建考题
            </Button>
          </>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={filterFields}
            searchPlaceholder="搜索考题名称或适用角色…"
            resultCount={listItems.length}
            density={density}
            onDensityChange={setDensity}
          />
        }
        list={
          <>
            {error && (
              <p role="alert" className="market-issue" style={{ margin: "8px 10px 0" }}>
                {error}
              </p>
            )}
            <WorkbenchList
              items={listItems}
              getKey={item => item.key}
              card={renderScenarioCard}
              selectedKey={editorOpen ? null : selectedKey}
              density={density}
              ariaLabel="考题列表"
              onOpen={item => {
                setEditorOpen(false);
                setPublicFormOpen(false);
                setPublicPreview(null);
                setCloudNotice("");
                setSelected(
                  item.kind === "local"
                    ? { kind: "local", slug: item.meta.slug }
                    : { kind: "public", id: item.option.id },
                );
                setMobileView("detail");
                if (desktopMode === "list") setDesktopMode("split");
              }}
              empty={
                loading ? (
                  <EmptyState inline title="正在加载考题库…" text="正在读取本机私题与公共题库。" />
                ) : (
                  <EmptyState
                    inline
                    title={allItems.length ? "没有匹配的考题" : "当前还没有考题"}
                    text={
                      allItems.length
                        ? "调整来源筛选或搜索关键词试试。"
                        : "点击上方「+ 新建考题」编写一道专属试岗题，或者在聊天记录里勾选消息一键提炼。"
                    }
                  />
                )
              }
            />
          </>
        }
          detail={
            editorOpen ? (
              <div className="sp-inspector">
                <DetailBar
                  title={editingSlug ? "编辑本机考题" : "新建本机考题"}
                  subtitle="仅保存在本机，随时可脱敏投稿为社区公共题"
                  onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
                  actions={
                    <Button size="small" variant="quiet" disabled={editorSaving} onClick={() => setEditorOpen(false)}>
                      取消
                    </Button>
                  }
                />
                <div className="market-eval-detail-body">
                  <TextField
                    label="考题名称"
                    value={editorName}
                    placeholder="例如：排查线上支付回调偶发超时"
                    onChange={setEditorName}
                  />
                  <div>
                    <p className="market-field-note" style={{ margin: "0 0 6px" }}>
                      适用对象（可多选）：
                    </p>
                    <div className="market-actions">
                      {(["identity", "secretary", "team"] as const).map(t => (
                        <Button
                          key={t}
                          size="small"
                          variant={editorTypes.includes(t) ? "primary" : "quiet"}
                          onClick={() => toggleSubjectType(t)}
                        >
                          {subjectTemplateLabels[t]}
                        </Button>
                      ))}
                    </div>
                  </div>
                  <label className="market-field">
                    <span>要 AI 完成的任务说明</span>
                    <textarea
                      rows={5}
                      value={editorPrompt}
                      placeholder="请清晰写明任务背景、边界约束，以及需要交付的文件名与内容要求…"
                      onChange={e => setEditorPrompt(e.currentTarget.value)}
                    />
                  </label>
                  <TextField
                    label="交付文件名（多个用英文逗号分隔）"
                    value={editorDeliverablesText}
                    placeholder="rule.md, cases.json"
                    onChange={setEditorDeliverablesText}
                  />
                  <label className="market-field">
                    <span>可选追问（每行一轮，留空表示单轮作答）</span>
                    <textarea
                      rows={2}
                      value={editorFollowUp}
                      placeholder="例如：补充说明边界情况 0 和 1440 的处理理由"
                      onChange={e => setEditorFollowUp(e.currentTarget.value)}
                    />
                  </label>
                  <label className="market-field">
                    <span>评分要点（供裁判打分参考，不发给作答 AI）</span>
                    <textarea
                      rows={3}
                      value={editorRubric}
                      placeholder="写明哪些关键事实必须核对、哪些错误属于不及格红线…"
                      onChange={e => setEditorRubric(e.currentTarget.value)}
                    />
                  </label>
                  <div className="market-actions">
                    <Button size="small" onClick={() => void handleScanPrivacy()}>
                      隐私敏感词扫描
                    </Button>
                    {privacyFindings.length > 0 && (
                      <Button size="small" variant="primary" onClick={() => void handleRedactPrivacy()}>
                        一键脱敏替换（{privacyFindings.length} 处）
                      </Button>
                    )}
                    <Button
                      size="small"
                      variant="primary"
                      busy={editorSaving}
                      disabled={editorSaving}
                      onClick={() => void handleSaveScenario()}
                    >
                      保存本机考题
                    </Button>
                  </div>
                  {privacyFindings.length > 0 && (
                    <Notice
                      tone="warn"
                      title={`检测到 ${privacyFindings.length} 类疑似私人信息`}
                      text={privacyFindings.map(f => `${f.label}（${f.count} 处）`).join("、")}
                    />
                  )}
                  {editorError && <p role="alert" className="market-issue">{editorError}</p>}
                </div>
              </div>
            ) : selectedLocalMeta ? (
              <div className="sp-inspector">
                <DetailBar
                  title={selectedLocalMeta.name}
                  subtitle={`本机私题 · v${selectedLocalMeta.version} · 适用：${selectedLocalMeta.subjectTypes.map(t => subjectTemplateLabels[t]).join(" / ")}`}
                  onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
                  actions={
                    <>
                      <Button size="small" onClick={() => void openEditLocalScenario(selectedLocalMeta.slug)}>
                        编辑此题
                      </Button>
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => {
                          setPublicFormOpen(prev => !prev);
                          setPublicPreview(null);
                          if (!publicSummary) setPublicSummary(selectedLocalMeta.name);
                        }}
                      >
                        {publicFormOpen ? "收起公开投稿" : "投稿为社区公开题"}
                      </Button>
                      <Button size="small" variant="quiet" onClick={() => setDeleteConfirmSlug(selectedLocalMeta.slug)}>
                        删除
                      </Button>
                    </>
                  }
                />
                <div className="market-eval-detail-body">
                  {matchingSubjects.length > 0 && (
                    <section className="market-evaluation" aria-label="用此题开考">
                      <div className="eval-drawer-toolbar">
                        <SelectField
                          label="用这道题考一位 AI"
                          value={examTargetValue}
                          options={matchingSubjects.map(item => ({
                            value: `${item.type}:${item.localId}`,
                            label: `${item.name}（${SUBJECT_TYPE_LABELS[item.type]}）`,
                          }))}
                          onChange={setExamTargetValue}
                        />
                        <Button size="small" variant="primary" onClick={launchExamWithSelected}>
                          立即去考 →
                        </Button>
                      </div>
                    </section>
                  )}

                  {cloudNotice && <p role="status" className="market-field-note">{cloudNotice}</p>}

                  {publicFormOpen && (
                    <section className="market-evaluation" aria-label="投稿为社区公开题">
                      <h4 style={{ margin: 0 }}>投稿《{selectedLocalMeta.name}》到社区公开题库</h4>
                      <p className="market-field-note" style={{ margin: 0 }}>
                        投稿前系统会自动扫描私人邮箱、手机号、密钥和本机路径，并向市场审核仓发起 PR；审核合入后所有人都能用它跑分横评。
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
                        label="一句话简介（用于题库列表展示）"
                        value={publicSummary}
                        placeholder={selectedLocalMeta.name}
                        onChange={val => {
                          setPublicSummary(val);
                          setPublicPreview(null);
                        }}
                      />
                      {publicPreview && (
                        <p className="market-field-note" style={{ margin: 0 }}>
                          已生成送审预览 · 包含文件：{publicPreview.files.map(f => f.name).join("、")}
                        </p>
                      )}
                      <div className="market-actions">
                        {!publicPreview ? (
                          <Button
                            size="small"
                            variant="primary"
                            busy={cloudBusy}
                            disabled={cloudBusy}
                            onClick={() => void handlePreviewPublicScenario(selectedLocalMeta.slug)}
                          >
                            生成公开送审预览
                          </Button>
                        ) : (
                          <Button
                            size="small"
                            variant="primary"
                            busy={cloudBusy}
                            disabled={cloudBusy}
                            onClick={() => void handleConfirmPublicScenario(selectedLocalMeta.slug)}
                          >
                            确认提交公开考题 PR
                          </Button>
                        )}
                      </div>
                    </section>
                  )}

                  <section className="market-evaluation" aria-label="考题内容">
                    <h4 style={{ margin: 0 }}>题面内容</h4>
                    <p className="market-field-note" style={{ margin: 0 }}>
                      交付物：{selectedLocalMeta.deliverables.join("、")}
                      {selectedLocalMeta.followUpCount > 0 ? ` · 含 ${selectedLocalMeta.followUpCount} 轮追问` : ""}
                      {selectedLocalMeta.materialCount > 0 ? ` · ${selectedLocalMeta.materialCount} 份背景材料` : ""}
                    </p>
                    {localDetail?.prompt && (
                      <pre className="market-eval-pre" style={{ whiteSpace: "pre-wrap", margin: 0 }}>
                        {localDetail.prompt}
                      </pre>
                    )}
                    {localDetail?.rubric && (
                      <details>
                        <summary style={{ cursor: "pointer", fontWeight: 600 }}>查看评分要点（裁判参考）</summary>
                        <pre className="market-eval-pre" style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>
                          {localDetail.rubric}
                        </pre>
                      </details>
                    )}
                  </section>
                </div>
              </div>
            ) : selectedPublic ? (
              <div className="sp-inspector">
                <DetailBar
                  title={selectedPublic.name}
                  subtitle={`公共题库 · v${selectedPublic.version}${selectedPublic.scenario_spec?.subject_types?.length ? ` · 适用：${selectedPublic.scenario_spec.subject_types.map(t => subjectTemplateLabels[t] ?? t).join(" / ")}` : ""}`}
                  onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
                />
                <div className="market-eval-detail-body">
                  {matchingSubjects.length > 0 && (
                    <section className="market-evaluation" aria-label="用此公共题开考">
                      <div className="eval-drawer-toolbar">
                        <SelectField
                          label="选一位适用的 AI 开考"
                          value={examTargetValue}
                          options={matchingSubjects.map(item => ({
                            value: `${item.type}:${item.localId}`,
                            label: `${item.name}（${SUBJECT_TYPE_LABELS[item.type]}）`,
                          }))}
                          onChange={setExamTargetValue}
                        />
                        <Button size="small" variant="primary" onClick={launchExamWithSelected}>
                          去考这道题 →
                        </Button>
                      </div>
                    </section>
                  )}

                  {publicReadme?.markdown ? (
                    <ScenarioReadmePreview markdown={publicReadme.markdown} />
                  ) : (
                    <p className="market-field-note">
                      该公共考题暂未附带扩展说明，可点右上角在 Web 评测档案查看完整题面与公开答卷。
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ padding: 20 }}>
                <EmptyState
                  title="选择一道考题查看详情"
                  text="这里集中管理你创建的本机考题（支持编辑、脱敏和一键投稿为社区公共题），也可以浏览公共考题库并直接选 AI 开考。"
                />
              </div>
            )
          }
        />

      <ConfirmDialog
        open={Boolean(deleteConfirmSlug)}
        danger
        busy={deleting}
        title={deleteConfirmSlug ? `确认删除本机考题「${deleteConfirmSlug}」？` : "确认删除本机考题？"}
        text="删除后将移除该本机考题；已完成的历史评测报告不受影响。"
        confirmLabel="确认删除"
        cancelLabel="取消"
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deleting) setDeleteConfirmSlug(null);
        }}
      />
    </div>
  );
}
