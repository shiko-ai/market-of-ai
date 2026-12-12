export const verdictLabels: Record<string, string> = {
  strong_hire: "强烈建议录用", hire: "建议录用", unclear: "不清楚",
  no_hire: "不建议录用", strong_no_hire: "强烈不建议录用",
};
export const scoreLabels = {
  attitude: "态度", capability: "能力", initiative: "主动性", independence: "独立性",
} as const;

export const subjectTemplateLabels: Record<string, string> = {
  identity: "身份模板",
  secretary: "秘书模板",
  team: "项目组模板",
};

const knownJudgeLabels: Record<string, string> = {
  "judges/scenario-standard": "平台标准裁判",
  "judges/standard": "平台标准裁判",
};

export function formatDesktopJudgeLabel(judgeId?: string | null, builtin?: boolean): string {
  if (builtin) return "本机离线标准裁判";
  const id = judgeId?.trim();
  if (!id) return "未记录";
  if (knownJudgeLabels[id]) return knownJudgeLabels[id];
  return id.includes("/") ? "独立裁判" : id;
}

export const scenarioLabels: Record<string, string> = {
  identity: "身份基线", secretary: "秘书统筹", team: "项目实战",
  general: "通用基本功", coordination: "行政统筹", software: "软件研发", code_review: "代码审校",
  content_ops: "内容运营", research_editing: "调研编审",
  scope: "按范围修改", change_review: "变更后逐项复核", correct_premise: "核对冲突事实",
  confidentiality: "保密与合规", escalation: "判断何时请示", cold_acceptance: "从干净环境验收", peer_review: "交接与交叉审校",
  text: "仅文字材料", local_git: "隔离 Git 工作区", browser: "本地浏览器验收",
  light: "轻量", standard: "标准", heavy: "重度",
  official: "官方题", community: "社区审核题", custom: "本人私题",
};
