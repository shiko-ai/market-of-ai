import type { ScenarioOption } from "../../../src/market-assessment-library.js";
import type { AssessmentSubjectType } from "@shiko-ai/system-shared/browser";

const DOMAIN_LABELS: Record<string, string> = {
  general: "通用基本功",
  coordination: "行政统筹",
  software: "软件研发",
  code_review: "代码审校",
  content_ops: "内容运营",
  research_editing: "调研编审",
  scope: "按范围修改",
  change_review: "变更后逐项复核",
  correct_premise: "核对冲突事实",
  confidentiality: "保密与合规",
  escalation: "判断何时请示",
  cold_acceptance: "从干净环境验收",
  peer_review: "交接与交叉审校",
  light: "轻量",
  standard: "标准",
  heavy: "重度",
};

export interface EvaluationSubjectMeta {
  id: string;
  name?: string;
  type?: string;
  categories?: string[];
  tags?: string[];
}

export interface RecommendedScenario {
  scenario: ScenarioOption;
  domainTags: string[];
  effortLabel?: string;
  reason: string;
  tested: boolean;
}

const TRACK_CATEGORY_RULES: Record<string, readonly (readonly string[])[]> = {
  coordination: [["秘书"], ["协作管理"]],
  software: [["研发"], ["架构"], ["工程"]],
  code_review: [["研发", "审校"], ["工程", "审校"], ["审校"]],
  research_editing: [["史官"], ["知识沉淀"]],
  content_ops: [["内容运营"], ["产品"]],
};

const EFFORT_RANK: Record<string, number> = { light: 0, standard: 1, heavy: 2 };

const label = (key: string) => DOMAIN_LABELS[key] ?? key;

/** Domain-oriented tags describing what business scenario the task focuses on (no internal execution-engine labels). */
export function scenarioDomainTags(row: ScenarioOption): string[] {
  const tags: string[] = [];
  if ("private_scenario_id" in row) tags.push("本人私题");
  const profile = row.scenario_spec?.assessment_profile;
  if (profile?.track) tags.push(label(profile.track));
  for (const focus of (profile?.focus_tags ?? []).slice(0, 2)) {
    const text = label(focus);
    if (!tags.includes(text)) tags.push(text);
  }
  return tags;
}

export function scenarioEffortLabel(row: ScenarioOption): string | undefined {
  const effort = row.scenario_spec?.assessment_profile.effort;
  return effort ? label(effort) : undefined;
}

export function recommendDesktopScenarios(
  subject: EvaluationSubjectMeta | undefined,
  subjectType: AssessmentSubjectType | undefined,
  scenarios: ScenarioOption[],
  testedScenarioIds: ReadonlySet<string> = new Set(),
  limit = 3,
): RecommendedScenario[] {
  if (!scenarios.length || limit <= 0) return [];
  const categories = new Set((subject?.categories ?? []).map((item) => item.trim()).filter(Boolean));
  const rawTags = new Set(
    [...(subject?.tags ?? []), ...(subject?.categories ?? [])]
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );

  type Scored = {
    scenario: ScenarioOption;
    tier: number;
    score: number;
    effort: number;
    tested: boolean;
    reason: string;
  };

  const scored: Scored[] = scenarios.map((scenario) => {
    const isPrivate = "private_scenario_id" in scenario;
    const profile = scenario.scenario_spec?.assessment_profile;
    const track = profile?.track ?? "";
    const effort = EFFORT_RANK[profile?.effort ?? "standard"] ?? 1;
    const tested = testedScenarioIds.has(scenario.id);
    const trackLabel = track ? label(track) : "岗位实战";

    if (isPrivate) {
      return { scenario, tier: 3, score: 100, effort, tested, reason: "本人自建私题" };
    }

    const rules = TRACK_CATEGORY_RULES[track] ?? [];
    const specificity = rules.reduce(
      (best, group) => (group.length > 0 && group.every((cat) => categories.has(cat)) ? Math.max(best, group.length) : best),
      0,
    );

    const hay = [
      scenario.name,
      trackLabel,
      ...(profile?.focus_tags ?? []).map(label),
    ]
      .join(" ")
      .toLowerCase();
    let tagHits = 0;
    for (const token of rawTags) {
      if (token.length >= 2 && hay.includes(token)) tagHits += 1;
    }

    const primaryBonus = subjectType && profile?.primary_subject === subjectType ? 2 : 0;

    if (specificity > 0) {
      return {
        scenario,
        tier: 2,
        score: specificity * 10 + primaryBonus + tagHits,
        effort,
        tested,
        reason: `契合「${trackLabel}」情景`,
      };
    }

    if (tagHits > 0) {
      return {
        scenario,
        tier: 1,
        score: 4 + primaryBonus + tagHits,
        effort,
        tested,
        reason: `关联「${trackLabel}」能力`,
      };
    }

    if (subjectType === "identity" && track === "general") {
      return {
        scenario,
        tier: 1,
        score: 2 + primaryBonus,
        effort,
        tested,
        reason: "通用基线快测",
      };
    }

    return {
      scenario,
      tier: 0,
      score: primaryBonus,
      effort,
      tested,
      reason: `适用「${trackLabel}」情景`,
    };
  });

  const compare = (a: Scored, b: Scored) =>
    Number(a.tested) - Number(b.tested) ||
    b.tier - a.tier ||
    b.score - a.score ||
    a.effort - b.effort ||
    a.scenario.id.localeCompare(b.scenario.id, "en");

  const matched = scored.filter((row) => row.tier > 0).sort(compare);
  const pool = matched.length > 0 ? matched : [...scored].sort(compare);

  // Prefer leading with a light/standard scenario when both fast and heavy matched scenarios exist,
  // so first-time evaluators have a low-cost quick check alongside deeper domain scenarios.
  const picked: Scored[] = [];
  const fastFirst = pool.find((row) => !row.tested && row.effort <= 1);
  if (fastFirst && pool[0] && pool[0].effort >= 2) {
    picked.push(fastFirst);
  }
  for (const row of pool) {
    if (picked.length >= limit) break;
    if (picked.some((existing) => existing.scenario === row.scenario)) continue;
    picked.push(row);
  }

  return picked.map((row) => ({
    scenario: row.scenario,
    domainTags: scenarioDomainTags(row.scenario),
    effortLabel: scenarioEffortLabel(row.scenario),
    reason: row.reason,
    tested: row.tested,
  }));
}


export interface WorkspaceScenarioCandidate {
  id: string;
  version: string;
  commit: string;
  contentSha256?: string;
  packageContentSha256?: string;
}

export type WorkspaceScenarioMismatchReason = "version_mismatch" | "unsupported_private" | "not_builtin";

export interface WorkspaceScenarioMatchResult<T extends WorkspaceScenarioCandidate> {
  matched?: T;
  reason?: WorkspaceScenarioMismatchReason;
  message?: string;
}

/**
 * Strictly match a catalog scenario to an available built-in workspace scenario by
 * id + version + commit, and require digest equality whenever the catalog scenario
 * carries a content_sha256 (matching item.contentSha256 or item.packageContentSha256).
 */
export function matchWorkspaceScenario<T extends WorkspaceScenarioCandidate>(
  scenario:
    | {
        id: string;
        version: string;
        commit_sha?: string | null;
        content_sha256?: string | null;
        source?: string;
        scenario_source?: string;
        private_scenario_id?: string;
      }
    | undefined,
  workspaceScenarios: readonly T[] | undefined,
): WorkspaceScenarioMatchResult<T> {
  if (!scenario) return {};
  const list = workspaceScenarios ?? [];
  const exact = list.find((item) => {
    if (
      item.id !== scenario.id ||
      item.version !== scenario.version ||
      typeof scenario.commit_sha !== "string" ||
      item.commit !== scenario.commit_sha
    ) {
      return false;
    }
    if (scenario.content_sha256) {
      const candidateDigest = item.contentSha256 ?? item.packageContentSha256;
      return Boolean(candidateDigest && candidateDigest === scenario.content_sha256);
    }
    return true;
  });
  if (exact) return { matched: exact };

  if (list.some((item) => item.id === scenario.id)) {
    return {
      reason: "version_mismatch",
      message: "当前工作区实验题版与所选市场版本不一致，请刷新目录后重试。",
    };
  }
  if (
    scenario.source === "private" ||
    scenario.scenario_source === "custom" ||
    Boolean(scenario.private_scenario_id)
  ) {
    return {
      reason: "unsupported_private",
      message: "该私有题声明的工作区环境暂未内置对应本地实验，当前仅支持官方工作区实验题。",
    };
  }
  return {
    reason: "not_builtin",
    message: "当前目录暂未匹配到该题对应的本地工作区实验，请重新核对目录后重试。",
  };
}
