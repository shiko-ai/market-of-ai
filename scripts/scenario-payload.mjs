import { validAssessmentRule } from "./assessment-rules.mjs";

const subjects = new Set(["secretary", "identity", "team"]);
const safeName = name => typeof name === "string" && /^[\w.-]+(?:\/[\w.-]+)*$/.test(name) &&
  name.split("/").every(part => part !== "." && part !== "..");
const distinct = list => Array.isArray(list) && list.length > 0 && new Set(list).size === list.length;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const known = (dictionary, value) => record(dictionary) && typeof value === "string" && Object.hasOwn(dictionary, value);
const knownList = (dictionary, values) => distinct(values) && values.every(value => known(dictionary, value));
const profileFields = ["primary_subject", "track", "focus_tags", "environments", "effort", "recommended_equipment", "focus_tag_checks"];
const reservedFiles = new Set(["manifest.json", "scenario.json", "rubric.md", "readme.md"]);
const reservedOutputs = new Set(["transcript.json", "report.json", "assessment.json", "judge-response.txt", "checks.json", "work-artifacts.json", "run.json", "team-board-log.json"]);
const officialEngineering = new Set(["scenarios/review-branch", "scenarios/update-reminder", "scenarios/release-acceptance"]);

function validateExecution(manifest, doc) {
  const mode = doc.execution_mode ?? "single_turn_text";
  const delivery = doc.material_delivery ?? "inline";
  if (mode === "single_turn_text" && delivery === "inline" && doc.turns === undefined) return;
  if (manifest.owner_github === "official" && mode === "workspace_turns" &&
      ["inline", "workspace_files"].includes(delivery) && !doc.follow_up_turns &&
      (delivery !== "workspace_files" || doc.materials.every(name => !name.includes("/"))) &&
      Array.isArray(doc.turns) && doc.turns.length >= 2 && doc.turns.length <= 4 &&
      doc.turns.every(turn => record(turn) && Object.keys(turn).every(key => key === "id" || key === "prompt") &&
        typeof turn.id === "string" && turn.id.trim() && typeof turn.prompt === "string" && turn.prompt.trim()) &&
      new Set(doc.turns.map(turn => turn.id)).size === doc.turns.length) return;
  throw Error(manifest.id + " 的执行模式、材料交付和固定轮次不一致");
}

function validateProfile(id, profile, types, taxonomy, resourceIds) {
  if (!record(profile) || !record(taxonomy) ||
      Object.keys(profile).some(key => !profileFields.includes(key)) ||
      !types.includes(profile.primary_subject) || !known(taxonomy.subjects, profile.primary_subject) ||
      !known(taxonomy.tracks, profile.track) || !known(taxonomy.effort, profile.effort) ||
      !knownList(taxonomy.focus_tags, profile.focus_tags) || profile.focus_tags.length > 3 ||
      !knownList(taxonomy.environments, profile.environments) ||
      (profile.environments.includes("text") && profile.environments.length !== 1)) {
    throw Error(id + " 的主场、赛道、考点、环境或工作量未按 assessment 词表填写");
  }
  const gear = profile.recommended_equipment;
  if (!Array.isArray(gear) || gear.length > 16 || new Set(gear).size !== gear.length ||
      !gear.every(value => typeof value === "string" && /^(skills|mcps)\/[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(value) &&
        (!resourceIds || resourceIds.has(value)))) {
    throw Error(id + " 的推荐装备必须使用已登记的 Skill 或 MCP 市场 ID");
  }
}

export function validateScenario(manifest, doc, availableFiles, taxonomy, resourceIds) {
  if (!record(doc) || doc.id !== manifest.id || doc.version !== manifest.version || (typeof doc.prompt !== "string" || !doc.prompt.trim()) ||
      !distinct(doc.subject_types) || !doc.subject_types.every(type => subjects.has(type)) ||
      !/^judges\/[a-z0-9][a-z0-9-]*$/.test(doc.judge_item_id) ||
      !Array.isArray(doc.materials) || new Set(doc.materials).size !== doc.materials.length ||
      !doc.materials.every(name => safeName(name) && /\.(json|md|txt|csv)$/.test(name) && availableFiles.includes(name)) ||
      !distinct(doc.deliverables) || !doc.deliverables.every(safeName)) {
    throw Error(manifest.id + " 的题面、适用主体、材料、裁判或交付要求无效");
  }
  const profiled = doc.assessment_profile !== undefined;
  if (manifest.owner_github && manifest.owner_github !== "official" &&
      (typeof manifest.owner_github_id !== "string" || !/^[1-9][0-9]{0,19}$/.test(manifest.owner_github_id) ||
       !profiled || doc.judge_item_id !== "judges/scenario-standard")) {
    throw Error(manifest.id + " 社区题须有数字作者身份、受控题型、评分材料与平台标准裁判");
  }
  if (resourceIds && !resourceIds.has(doc.judge_item_id)) throw Error(manifest.id + " 找不到指定裁判 " + doc.judge_item_id);
  if (profiled) {
    validateProfile(manifest.id, doc.assessment_profile, doc.subject_types, taxonomy, resourceIds);
    validateExecution(manifest, doc);
    const names = [...doc.materials, ...doc.deliverables].map(value => value.toLowerCase());
    const engineering = manifest.owner_github === "official" && officialEngineering.has(manifest.id);
    if (doc.rubric_file !== "rubric.md" || !availableFiles.includes(doc.rubric_file) ||
        new Set(names).size !== names.length || names.some(name => reservedFiles.has(name)) ||
        doc.materials.some(name => name.split("/").some(part => part.startsWith("."))) ||
        doc.deliverables.some(name => name.includes("/") || name.startsWith(".") || name.length > 160 ||
          (reservedOutputs.has(name.toLowerCase()) && !(engineering && name === "report.json")))) {
      throw Error(manifest.id + " 需要独立的 rubric.md，输入材料、评阅材料和交付文件不可重名");
    }
    const allowed = ["id", "version", "name", "subject_types", "prompt", "materials", "deliverables",
      "follow_up_turns", "acceptance", "judge_item_id", "assessment_profile", "rubric_file",
      "execution_mode", "material_delivery", "turns"];
    if (Object.keys(doc).some(k => !allowed.includes(k)) || !record(doc.acceptance) ||
        !Array.isArray(doc.acceptance.auto_checks) || Object.keys(doc.acceptance).some(k => k !== "auto_checks")) {
      throw Error(manifest.id + " 只接受声明式题面与 acceptance.auto_checks");
    }
  } else if (doc.rubric_file !== undefined) {
    throw Error(manifest.id + " 声明独立评分材料时须提供 assessment_profile");
  }
  const rules = doc.acceptance?.auto_checks ?? [];
  if (doc.follow_up_turns !== undefined && (!Array.isArray(doc.follow_up_turns) ||
      doc.follow_up_turns.length < 1 || doc.follow_up_turns.length > (profiled ? 3 : 1) ||
      !doc.follow_up_turns.every(turn => typeof turn === "string" && turn.trim()))) {
    throw Error(manifest.id + " 的固定追问超出本版题包的轮次或含空值");
  }
  if (!Array.isArray(rules)) throw Error(manifest.id + " 的 auto_checks 必须为数组");
  const policy = Object.create(null);
  const seen = new Set();
  for (const rule of rules) {
    if (!validAssessmentRule(rule) || typeof rule.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(rule.id) || seen.has(rule.id) ||
        !doc.deliverables.includes(rule.file) || (!profiled && ["regex_match", "json_schema"].includes(rule.kind))) {
      throw Error(manifest.id + " 含无效或重复的程序检查");
    }
    seen.add(rule.id);
    if (rule.core_for === undefined) continue;
    if (!distinct(rule.core_for) || !rule.core_for.every(type => doc.subject_types.includes(type))) {
      throw Error(manifest.id + " 的核心检查适用主体无效");
    }
    policy[rule.id] = rule.core_for;
  }
  const mapping = doc.assessment_profile?.focus_tag_checks;
  if (mapping !== undefined && (!record(mapping) || !Object.keys(mapping).length ||
      !Object.entries(mapping).every(([tag, ids]) => doc.assessment_profile.focus_tags.includes(tag) &&
        distinct(ids) && ids.every(id => seen.has(id))))) {
    throw Error(manifest.id + " 的考点归因须引用本题列出的考点与检查编号，每项只能列一次");
  }
  const scenarioSpec = profiled ? {
    subject_types: doc.subject_types,
    assessment_profile: doc.assessment_profile,
    deliverables: doc.deliverables,
    auto_checks: rules,
    rubric_file: doc.rubric_file,
  } : undefined;
  return { coreChecks: policy, scenarioSpec };
}

export function scenarioCoreChecks(manifest, doc, availableFiles, taxonomy, resourceIds) {
  return validateScenario(manifest, doc, availableFiles, taxonomy, resourceIds).coreChecks;
}

export function validateProfiledFiles(manifest, doc, files) {
  const expected = new Set(["manifest.json", "readme.md", "scenario.json", "rubric.md", ...doc.materials]);
  if (manifest.entrypoints?.scenario !== "scenario.json" || manifest.entrypoints?.readme !== "readme.md" ||
      Object.keys(manifest.entrypoints).some(key => !["scenario", "readme"].includes(key)) ||
      files.length !== expected.size || files.length > 256) {
    throw Error(manifest.id + " 声明式题包应只含清单、导读、题面、采分点与所列材料");
  }
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const file of files) {
    size += file.bytes.length;
    if (!expected.delete(file.path) || file.mode !== "100644" || file.bytes.length > 128 * 1024 ||
        size > 4 * 1024 * 1024 || !decoder.decode(file.bytes).trim() || file.bytes.includes(0)) {
      throw Error(manifest.id + " 题包只接收预算内非空的普通 UTF-8 文本文件");
    }
  }
}

// A track may have alternative groups of editorial categories. All categories in a group must match.
export function validateRecommendationTaxonomy(taxonomy) {
  const rules = taxonomy.assessment_recommendations;
  if (rules === undefined) return;
  const categories = taxonomy.officialCategories;
  if (!record(rules) || !Array.isArray(categories) || !Object.entries(rules).every(([track, groups]) =>
    known(taxonomy.assessment?.tracks, track) && Array.isArray(groups) && groups.length > 0 &&
    groups.every(group => distinct(group) && group.every(category => categories.includes(category))))) {
    throw Error("考题推荐必须引用已登记赛道和市场分类");
  }
}
