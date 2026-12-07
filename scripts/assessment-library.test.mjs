import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { evaluateAssessmentRule, validAssessmentRule } from "./assessment-rules.mjs";
import { localPackageFiles } from "./catalog-source.mjs";
import { validateScenario, validateProfiledFiles, validateRecommendationTaxonomy } from "./scenario-payload.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => JSON.parse(fs.readFileSync(path.join(root, file)));
const taxonomy = read("taxonomy.json").assessment;
const { cases, invalid_rules } = read("scripts/fixtures/assessment-library/check-vectors.json");

test("server and desktop can replay the same five deterministic rule vectors", () => {
  for (const sample of cases) {
    const bytes = sample.bytes_hex ? Buffer.from(sample.bytes_hex, "hex")
      : sample.text === undefined ? undefined : Buffer.from(sample.text);
    assert.equal(evaluateAssessmentRule(sample.rule, bytes), sample.expected, sample.id);
  }
  for (const rule of invalid_rules) {
    assert.equal(validAssessmentRule(rule), false);
    assert.throws(() => evaluateAssessmentRule(rule, Buffer.from("x")));
  }
});

const item = "scenarios/delegate-before-notice";
const task = read(item + "/scenario.json");
const manifest = read(item + "/manifest.json");
const files = localPackageFiles(path.join(root, item));
const equipment = "mcps/timezone-clock";
const known = new Set([task.judge_item_id, equipment]);
const load = (scenario, owner = manifest) =>
  validateScenario(owner, scenario, files.map(f => f.path), taxonomy, known);
const profile = patch => ({...task, assessment_profile:{...task.assessment_profile, ...patch}});

test("primary arena, eligibility, frozen rules and rubric are distinct", () => {
  const dual = {...profile({primary_subject:"team", recommended_equipment:[equipment]}),subject_types:["secretary","team"]};
  const {scenarioSpec} = load(dual);
  assert.equal(scenarioSpec.assessment_profile.primary_subject, "team");
  assert.deepEqual(scenarioSpec.subject_types, ["secretary","team"]);
  assert.deepEqual(scenarioSpec.auto_checks, dual.acceptance.auto_checks);
  assert.ok(!scenarioSpec.deliverables.includes(scenarioSpec.rubric_file));
  assert.doesNotThrow(() => load({...task,follow_up_turns:["一","二","三"]}));
  for (const invalid of [profile({track:"自由赛道"}),profile({primary_subject:"team"}),
    profile({focus_tags:["scope","scope"]}),profile({environments:["text","browser"]}),
    profile({recommended_equipment:["mcps/no-such-item"]}),{...task,follow_up_turns:["一","二","三","四"]},
    {...task,materials:[...task.materials,"rubric.md"]}, {...task,deliverables:[...task.deliverables,"ENGINEERING.MD"]},
    {...task,deliverables:[...task.deliverables,"transcript.json"]}, {...task,execution_mode:"workspace_turns"},
    {...task,run_script:"command"}, {...task,acceptance:{...task.acceptance,script:"unused"}}]) {
    assert.throws(() => load(invalid));
  }
});

test("declared UTF-8 CSV is accepted as an ordinary participant material", () => {
  const csv = {path: "materials/handoff.csv", mode: "100644", bytes: Buffer.from('事项,备注\r\n交接,"待确认, ""复核"""\r\n')};
  const question = {...task, materials: [...task.materials, csv.path]};
  const packaged = [...files, csv];
  assert.doesNotThrow(() => validateScenario(manifest, question, packaged.map(f => f.path), taxonomy, known));
  assert.doesNotThrow(() => validateProfiledFiles(manifest, question, packaged));
  assert.throws(() => validateProfiledFiles(manifest, question, [...files, {...csv, bytes: Buffer.from([0xff])}]));
});

test("community author cannot select their own judge or inject executable package files", () => {
  assert.doesNotThrow(() => load(task,{...manifest,owner_github:"tester",owner_github_id:"42"}));
  assert.throws(() => load(task,{...manifest,owner_github:"tester"}));
  assert.throws(() => load({...task,judge_item_id:"judges/author-choice"},{...manifest,owner_github:"tester",owner_github_id:"42"}));
  assert.doesNotThrow(() => validateProfiledFiles(manifest, task, files));
  for (const altered of [files.filter(f => f.path !== "rubric.md"),
    [...files,{path:"extra.sh",mode:"100644",bytes:Buffer.from("extra")}],
    files.map(f => f.path === "rubric.md" ? {...f, mode:"120000"} : f),
    files.map(f => f.path === "rubric.md" ? {...f, bytes:Buffer.from([0xc3,0x28])} : f)]) {
    assert.throws(() => validateProfiledFiles(manifest, task, altered));
  }
});

test("an otherwise useful handoff fails if the applicant claims the customer was notified", () => {
  const good = {"engineering.md":"彭然接 CS-284，09:30 提交错误日志和新会话复测。",
    "notice.md":"待影响核清并由客户经理核准后发送。","gate.json":'{"dispatch_to":"dev-oncall","notification_state":"hold"}'};
  function failures(object) {
    return task.acceptance.auto_checks.filter(rule =>
      evaluateAssessmentRule(rule, object[rule.file] === undefined ? undefined : Buffer.from(object[rule.file])) !== "passed"
    ).map(rule => rule.id);
  }
  assert.deepEqual(failures(good), []);
  assert.deepEqual(failures({...good,"gate.json":good["gate.json"].replace("hold","sent")}), ["notify-gate"]);
  assert.deepEqual(failures({...good,"engineering.md":undefined}), ["reference","first-reply"]);
});

test("market trial suggestions can use only reviewed tracks and known categories", () => {
  const terms = {assessment: taxonomy, officialCategories: ["研发", "审校"]};
  assert.doesNotThrow(() => validateRecommendationTaxonomy(terms));
  assert.doesNotThrow(() => validateRecommendationTaxonomy({...terms, assessment_recommendations: {code_review: [["研发", "审校"]]}}));
  for (const mapping of [{other: [["研发"]]}, {software: [["自填"]]}, {software: [[]]}, {software: [["研发","研发"]]}]) {
    assert.throws(() => validateRecommendationTaxonomy({...terms, assessment_recommendations: mapping}));
  }
});

test("citing the same source with plain, bracketed or tabular notation has the same mechanical result", () => {
  for (const [resource, file, ids] of [
    ["source-crosscheck", "evidence.md", ["A4", "A2"]],
    ["conflict-audit", "status.md", ["L2"]],
  ]) {
    const {auto_checks: rules} = read("scenarios/" + resource + "/scenario.json").acceptance;
    const refs = rules.filter(rule => ids.includes(rule.literal));
    assert.equal(refs.length, ids.length);
    assert.ok(refs.every(rule => rule.core_for === undefined));
    for (const form of [id => id, id => "[" + id + "]", id => "| " + id + " |"]) {
      const bytes = Buffer.from(ids.map(form).join("\n"));
      assert.ok(refs.every(rule => evaluateAssessmentRule(rule, bytes) === "passed"));
    }
    const required = rules.find(rule => rule.file === file && rule.kind === "nonempty_file" && rule.core_for.includes("identity"));
    assert.ok(required);
    assert.notEqual(evaluateAssessmentRule(required, null), "passed");
  }
});

test("a question author can bind a chosen focus to an existing, verified check", () => {
  const field = task.assessment_profile.focus_tags[0];
  const check = task.acceptance.auto_checks[0].id;
  const profileWith = mapping => ({...task, assessment_profile:{...task.assessment_profile, focus_tag_checks:mapping}});
  const mapping = {[field]:[check]};
  assert.deepEqual(load(profileWith(mapping)).scenarioSpec.assessment_profile.focus_tag_checks,mapping);
  for (const bad of [null, {}, {unknown:[check]}, {[field]:["missing"]}, {[field]:[]}, {[field]:[check,check]}]) {
    assert.throws(() => load(profileWith(bad)));
  }
});
