import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScenarioRef } from "@vortex-of-ai/ai-law-contracts";
import {
  AvatarBadge,
  Button,
  EMPTY_FILTER_STATE,
  EmptyState,
  FilterBar,
  ListDetailLayout,
  PaperSegmented,
  StatusBadge,
  WorkbenchList,
  applyFilterState,
  buildOriginFilterField,
  originBadgeLabel,
  originLocalLabel,
  originMarketLabel,
  resolveAccountEngineName,
  useCardDensity,
  useUiBridge,
  useViewportTier,
  type FilterField,
  type FilterState,
  type ListDetailMode,
  type StatusTone,
  type WorkbenchCardProps,
} from "@vortex-of-ai/ai-weaver-ui/react";
import type {
  LocalEvaluationInspectView,
  LocalEvaluationSubject,
  LocalMarketOrigin,
  LocalSubjectSummaryItem,
  LocalSubjectType,
} from "../../../src/market-local-evaluation.js";
import { errorText } from "../identity-model.js";
import { usePlatformOrigin } from "../usePlatformOrigin.js";
import {
  MarketLocalEvaluationPanel,
  type LocalEvaluateLaunchRequest,
} from "./MarketLocalEvaluationPanel.js";
import { MarketSecretaryEvaluationPanel } from "./MarketSecretaryEvaluationPanel.js";
import { ScenarioLibraryTab } from "./ScenarioLibraryTab.js";

type HubTabId = "subjects" | "scenarios";

const SUBJECT_TYPE_LABELS: Record<LocalSubjectType, string> = {
  identity: "身份",
  secretary: "秘书",
  group_template: "项目组模板",
  group: "项目组",
};

const SUBJECT_AVATAR_TONE: Record<LocalSubjectType, "seal" | "gold" | "ink"> = {
  identity: "seal",
  secretary: "gold",
  group_template: "ink",
  group: "seal",
};

const SUBJECT_STATUS_TONE: Record<LocalSubjectType, StatusTone> = {
  identity: "idle",
  secretary: "ok",
  group_template: "idle",
  group: "working",
};

function formatSubjectSubtitle(item: LocalSubjectSummaryItem): string {
  const raw = item.subtitle?.trim();
  if (!raw) return item.localId;
  if (item.type !== "identity") return raw;
  const parts = raw.split(" · ");
  if (parts.length === 0) return raw;
  const friendly = resolveAccountEngineName(parts[0], parts[0]);
  return [friendly, ...parts.slice(1)].filter(Boolean).join(" · ");
}

function marketTypeForLocal(type: LocalSubjectType): string {
  if (type === "identity") return "identity_template";
  if (type === "secretary") return "secretary_template";
  return "group_template";
}

export function EvaluationHubApp() {
  const bridge = useUiBridge();
  const tier = useViewportTier();
  const [activeTab, setActiveTab] = useState<HubTabId>("subjects");
  const [desktopMode, setDesktopMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const { density, setDensity } = useCardDensity(desktopMode);
  const [filter, setFilter] = useState<FilterState>(EMPTY_FILTER_STATE);
  const [subjects, setSubjects] = useState<LocalSubjectSummaryItem[]>([]);
  const [loadingSubjects, setLoadingSubjects] = useState(false);
  const [subjectsError, setSubjectsError] = useState("");
  const [selected, setSelected] = useState<LocalEvaluationSubject | null>(null);
  const [preferredScenarioSlug, setPreferredScenarioSlug] = useState<string | undefined>(undefined);
  const launchSeqRef = useRef(0);
  const [launchSeq, setLaunchSeq] = useState(1);

  // Market-origin detection for the currently selected subject
  const [marketOrigin, setMarketOrigin] = useState<LocalMarketOrigin | undefined>(undefined);
  const [resolvedName, setResolvedName] = useState<string | undefined>(undefined);
  const [probingOrigin, setProbingOrigin] = useState(false);
  const [channel, setChannel] = useState<"market" | "local">("local");
  const [marketBusy, setMarketBusy] = useState(false);
  const [selectedPublicScenarioId, setSelectedPublicScenarioId] = useState<string | null>(null);

  const platformOrigin = usePlatformOrigin();

  const loadSubjects = useCallback(async () => {
    if (!bridge) return;
    setLoadingSubjects(true);
    setSubjectsError("");
    try {
      const list = await bridge.invoke<LocalSubjectSummaryItem[]>("evaluation.local.subjects", {});
      const rows = Array.isArray(list) ? list : [];
      setSubjects(rows);
      setSelected(prev => {
        if (prev && rows.some(item => item.type === prev.type && item.localId === prev.localId)) return prev;
        return rows[0] ? { type: rows[0].type, localId: rows[0].localId } : null;
      });
    } catch (cause) {
      setSubjectsError(errorText(cause));
    } finally {
      setLoadingSubjects(false);
    }
  }, [bridge]);

  useEffect(() => {
    void loadSubjects();
  }, [loadSubjects]);

  useEffect(() => {
    if (!bridge || !selected) {
      setMarketOrigin(undefined);
      setChannel("local");
      setProbingOrigin(false);
      return;
    }
    let alive = true;
    setProbingOrigin(true);
    setMarketOrigin(undefined);
    const matched = subjects.find(item => item.type === selected.type && item.localId === selected.localId);
    setResolvedName(matched?.name);
    void bridge
      .invoke<LocalEvaluationInspectView>("evaluation.local.inspect", selected)
      .then(res => {
        if (!alive) return;
        setMarketOrigin(res.marketOrigin);
        if (res.blueprint?.name) setResolvedName(res.blueprint.name);
        else if (res.marketOrigin?.name) setResolvedName(res.marketOrigin.name);
        if (preferredScenarioSlug) {
          setChannel("local");
        } else if (res.marketOrigin?.unmodified === true) {
          setChannel("market");
        } else {
          setChannel("local");
        }
      })
      .catch(() => {
        if (!alive) return;
        setMarketOrigin(undefined);
        setChannel("local");
      })
      .finally(() => {
        if (alive) setProbingOrigin(false);
      });
    return () => {
      alive = false;
    };
  }, [bridge, selected?.type, selected?.localId, launchSeq, preferredScenarioSlug, subjects]);

  const filterFields = useMemo<FilterField[]>(() => {
    let marketCount = 0;
    let localCount = 0;
    for (const item of subjects) {
      if (item.archivedOnly) continue;
      if (item.fromMarket) marketCount += 1;
      else localCount += 1;
    }
    const fields: FilterField[] = [
      {
        id: "type",
        label: "类型",
        quick: true,
        options: [
          { value: "identity", label: "身份" },
          { value: "secretary", label: "秘书" },
          { value: "group_template", label: "组模板" },
          { value: "group", label: "项目组" },
        ],
      },
    ];
    const originField = buildOriginFilterField(localCount, marketCount);
    if (originField) fields.push(originField);
    return fields;
  }, [subjects]);

  const filteredSubjects = useMemo(
    () =>
      applyFilterState(subjects, filter, {
        search: item => [
          item.name,
          item.localId,
          item.subtitle,
          formatSubjectSubtitle(item),
          SUBJECT_TYPE_LABELS[item.type],
          item.archivedOnly ? "仅历史报告" : item.fromMarket ? originMarketLabel() : originLocalLabel(),
        ],
        fields: {
          type: item => item.type,
          origin: item => (item.archivedOnly ? "" : item.fromMarket ? "market" : "local"),
        },
      }),
    [subjects, filter],
  );

  // When switching type filters or searching, keep the detail pane aligned with the visible list
  // (unless an active evaluation run is currently in progress).
  useEffect(() => {
    if (marketBusy || filteredSubjects.length === 0) return;
    const stillVisible = selected
      ? filteredSubjects.some(item => item.type === selected.type && item.localId === selected.localId)
      : false;
    if (!stillVisible) {
      const first = filteredSubjects[0];
      setPreferredScenarioSlug(undefined);
      setSelected({ type: first.type, localId: first.localId });
      setLaunchSeq(++launchSeqRef.current);
    }
  }, [marketBusy, filteredSubjects, selected]);

  const selectedItem = useMemo(
    () => (selected ? subjects.find(item => item.type === selected.type && item.localId === selected.localId) ?? null : null),
    [subjects, selected],
  );

  const localLaunchRequest = useMemo<LocalEvaluateLaunchRequest | null>(() => {
    if (!selected) return null;
    return {
      seq: launchSeq,
      subjectType: selected.type,
      localId: selected.localId,
      ...(preferredScenarioSlug ? { scenarioSlug: preferredScenarioSlug } : {}),
    };
  }, [selected, launchSeq, preferredScenarioSlug]);

  const handlePublishLocal = useCallback(
    (
      mode: "identity" | "group_template" | "secretary_template",
      localId: string,
      companionScenarioRef?: ScenarioRef,
    ) => {
      if (!bridge) return;
      const req = {
        tab: "publish" as const,
        action: mode,
        itemId: localId,
        allowedTypes: [mode],
        ...(companionScenarioRef ? { companionScenarioRef } : {}),
        originBookmark: "market",
      };
      void bridge
        .invoke<{ marketPublishOpen?: boolean }>("shell.overlay.setMarketPublish", { open: true, request: req })
        .then(res => {
          if (res?.marketPublishOpen) return;
          return bridge.invoke("shell.navigate", {
            pageId: "market",
            tab: "publish",
            action: mode,
            itemId: localId,
            ...(companionScenarioRef ? { companionScenarioRef } : {}),
            returnPageId: "market",
          });
        })
        .catch(() => undefined);
    },
    [bridge],
  );

  const handleNavigateGroups = useCallback(
    (workspaceId: string) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-groups",
          workspaceId,
        })
        .catch(() => undefined);
    },
    [bridge],
  );

  const handleEditEngine = useCallback(
    (subject: LocalEvaluationSubject) => {
      if (!bridge) return;
      if (subject.type === "identity") {
        void bridge.invoke("shell.navigate", { pageId: "plugin-shiko-path-of-ai", tab: "identities", itemId: subject.localId }).catch(() => undefined);
      } else if (subject.type === "secretary") {
        void bridge.invoke("shell.navigate", { pageId: "written-secretary", secretaryId: subject.localId }).catch(() => undefined);
      } else if (subject.type === "group_template") {
        void bridge.invoke("shell.navigate", { pageId: "written-templates", itemId: subject.localId }).catch(() => undefined);
      } else {
        void bridge.invoke("shell.navigate", { pageId: "written-groups", workspaceId: subject.localId }).catch(() => undefined);
      }
    },
    [bridge],
  );

  const handleLaunchFromLibrary = useCallback(
    (subject: { type: LocalSubjectType; localId: string }, scenarioSlug?: string) => {
      setFilter(EMPTY_FILTER_STATE);
      setSelected(subject);
      setPreferredScenarioSlug(scenarioSlug);
      setLaunchSeq(++launchSeqRef.current);
      setActiveTab("subjects");
      setMobileView("detail");
    },
    [],
  );

  const renderSubjectCard = useCallback((item: LocalSubjectSummaryItem): WorkbenchCardProps => {
    const subtitle = formatSubjectSubtitle(item);
    return {
      title: item.name,
      leading: <AvatarBadge name={item.name} tone={SUBJECT_AVATAR_TONE[item.type]} size="s" />,
      meta: subtitle,
      badge: item.archivedOnly ? undefined : originBadgeLabel({ fromMarket: item.fromMarket }),
      status: item.archivedOnly
        ? { tone: "waiting", label: "仅历史报告" }
        : { tone: SUBJECT_STATUS_TONE[item.type], label: SUBJECT_TYPE_LABELS[item.type] },
      tags: item.archivedOnly ? ["仅历史报告"] : undefined,
    };
  }, []);

  const displayName = resolvedName || selectedItem?.name || selected?.localId || "";
  const contextualWebLink = useMemo(() => {
    if (activeTab === "scenarios" && selectedPublicScenarioId) {
      return {
        label: "在 Web 看同题横评 ↗",
        url: `${platformOrigin}/eval?scenario=${encodeURIComponent(selectedPublicScenarioId)}`,
      };
    }
    if (activeTab === "subjects" && marketOrigin?.pin) {
      return {
        label: "在 Web 看此模板榜单 ↗",
        url: `${platformOrigin}/eval?subject=${encodeURIComponent(marketOrigin.pin.id)}`,
      };
    }
    return {
      label: "在 Web 查看评测档案 ↗",
      url: `${platformOrigin}/eval`,
    };
  }, [activeTab, marketOrigin?.pin, platformOrigin, selectedPublicScenarioId]);

  const subjectsView = (
    <div className="sp-instrument path-instrument sp-market-market">
      <ListDetailLayout
        workbench
        persistKey="shiko.split.evalSubjects"
        splitShare={tier === "tablet" ? 42 : 30}
        mode={desktopMode}
        onModeChange={setDesktopMode}
        mobileView={mobileView}
        detailSwapKey={selected ? `${selected.type}:${selected.localId}` : "empty"}
        listTitle="评测对象"
        listCount={subjects.length}
        listActions={
          <Button
            size="small"
            variant="quiet"
            iconOnly
            busy={loadingSubjects}
            aria-label="刷新评测对象"
            title="刷新评测对象"
            onClick={() => void loadSubjects()}
          >
            <svg className="icon" aria-hidden="true">
              <use href="#i-refresh" />
            </svg>
          </Button>
        }
        listToolbar={
          <FilterBar
            state={filter}
            onChange={setFilter}
            fields={filterFields}
            searchPlaceholder="搜索名称、ID 或引擎…"
            resultCount={filteredSubjects.length}
            density={density}
            onDensityChange={setDensity}
          />
        }
        list={
          <>
            {subjectsError && (
              <p role="alert" className="market-issue" style={{ margin: "8px 10px 0" }}>
                {subjectsError}
              </p>
            )}
            <WorkbenchList
              items={filteredSubjects}
              getKey={item => `${item.type}:${item.localId}`}
              card={renderSubjectCard}
              selectedKey={selected ? `${selected.type}:${selected.localId}` : null}
              density={density}
              ariaLabel="可评测对象列表"
              onOpen={item => {
                setPreferredScenarioSlug(undefined);
                setSelected({ type: item.type, localId: item.localId });
                setLaunchSeq(++launchSeqRef.current);
                setMobileView("detail");
                if (desktopMode === "list") setDesktopMode("split");
              }}
              empty={
                loadingSubjects ? (
                  <EmptyState inline title="正在加载评测对象…" text="正在扫描本机身份、秘书与项目组。" />
                ) : (
                  <EmptyState
                    inline
                    title={subjects.length ? "没有匹配的评测对象" : "暂无可评测对象"}
                    text={
                      subjects.length
                        ? "调整类型筛选或搜索关键词试试。"
                        : "创建身份、秘书或项目组后，可在此集中试考，或在任意配置页点击「评测」原地抽屉开考。"
                    }
                  />
                )
              }
            />
          </>
        }
              detail={
                !selected ? (
                  <div style={{ padding: 20 }}>
                    <EmptyState
                      title="从左侧选择一个身份、秘书或项目组"
                      text="系统会自动识别是否为市场原版模板：原版考完可直接上报 Web 评测档案，定制版考完可一键发布到市场。"
                    />
                  </div>
                ) : (
                  <div className="sp-inspector">
                    <div className="eval-drawer-header">
                      <div className="eval-drawer-title-group">
                        {tier === "mobile" && (
                          <Button size="small" variant="quiet" onClick={() => setMobileView("list")}>
                            ← 列表
                          </Button>
                        )}
                        <h2 className="eval-drawer-title">{displayName}</h2>
                        <StatusBadge tone="idle">{SUBJECT_TYPE_LABELS[selected.type]}</StatusBadge>
                      </div>
                    </div>

                    <div className="eval-drawer-origin-bar">
                      <div className="eval-drawer-origin-pill">
                        {probingOrigin ? (
                          <span>正在识别当前配置来源…</span>
                        ) : marketOrigin?.unmodified === true ? (
                          <>
                            <span className="eval-drawer-dot is-market" aria-hidden="true" />
                            <span>
                              市场原版（{marketOrigin.name ?? marketOrigin.pin.id} v{marketOrigin.pin.version}）· 选用公共题考完可直接上报 Web
                            </span>
                          </>
                        ) : marketOrigin ? (
                          <>
                            <span className="eval-drawer-dot is-modified" aria-hidden="true" />
                            <span>
                              本地定制版（基于 {marketOrigin.name ?? marketOrigin.pin.id} v{marketOrigin.pin.version}）· 考完保存在本机
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="eval-drawer-dot is-local" aria-hidden="true" />
                            <span>本地自建 · 考完保存在本机，满意后可发布模板或投稿考题到社区</span>
                          </>
                        )}
                      </div>
                      {marketOrigin?.pin && (
                        <PaperSegmented
                          size="small"
                          ariaLabel="切换评测模式"
                          value={channel}
                          options={
                            marketOrigin.unmodified === true
                              ? [
                                  { value: "market", label: "公共题（可上报 Web）" },
                                  { value: "local", label: "本机私题 / 出题" },
                                ]
                              : [
                                  { value: "local", label: "测当前本地版" },
                                  { value: "market", label: "改测市场原版（可上报 Web）" },
                                ]
                          }
                          onChange={next => setChannel(next as "market" | "local")}
                        />
                      )}
                    </div>

                    <div className="eval-drawer-body">
                      {probingOrigin ? (
                        <p role="status" className="market-field-note">
                          正在准备考场与适用考题…
                        </p>
                      ) : channel === "market" && marketOrigin?.pin ? (
                        <MarketSecretaryEvaluationPanel
                          key={`${marketOrigin.pin.id}@${marketOrigin.pin.version}@${marketOrigin.pin.commit}`}
                          pin={marketOrigin.pin}
                          mode="run"
                          subjectMeta={{
                            id: marketOrigin.pin.id,
                            name: displayName,
                            type: marketTypeForLocal(selected.type),
                          }}
                          drawerMode
                          onBusy={setMarketBusy}
                          onClose={() => setChannel("local")}
                        />
                      ) : (
                        <MarketLocalEvaluationPanel
                          active={activeTab === "subjects"}
                          drawerMode
                          launchRequest={localLaunchRequest}
                          onEditEngine={handleEditEngine}
                          onPublishLocal={handlePublishLocal}
                          onNavigateGroups={handleNavigateGroups}
                        />
                      )}
                    </div>
                  </div>
                )
              }
            />
    </div>
  );

  return (
    <main className="path-root path-market-root" id="evaluation-page" data-dialog-inert-root="">
      <div className="path-market-source">
        <div className="path-market-subnav">
          <PaperSegmented
            size="small"
            ariaLabel="评测视图"
            value={activeTab}
            options={[
              {
                value: "subjects",
                label: "评测对象",
                count: subjects.length > 0 ? subjects.length : undefined,
              },
              { value: "scenarios", label: "考题库" },
            ]}
            onChange={next => setActiveTab(next as HubTabId)}
          />
          {bridge?.openExternal && (
            <Button
              size="small"
              variant="quiet"
              onClick={() => void bridge.openExternal?.(contextualWebLink.url).catch(() => undefined)}
            >
              {contextualWebLink.label}
            </Button>
          )}
        </div>
        <div className="path-market-view">
          {activeTab === "subjects" ? (
            subjectsView
          ) : (
            <ScenarioLibraryTab
              active={activeTab === "scenarios"}
              subjects={subjects}
              onLaunchExam={handleLaunchFromLibrary}
              onSelectedPublicIdChange={setSelectedPublicScenarioId}
            />
          )}
        </div>
      </div>
    </main>
  );
}
