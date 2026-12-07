import test from "node:test";
import assert from "node:assert/strict";
import { scenarioCoreChecks } from "./scenario-payload.mjs";

const manifest = {id:"scenarios/session-handoff",version:"1.0.0"};
const task = {
  ...manifest, prompt:"Prepare a handoff.", subject_types:["secretary","identity","team"],
  judge_item_id:"judges/handoff", materials:["brief.json"], deliverables:["handoff.md"],
  acceptance:{auto_checks:[{id:"delivered",kind:"nonempty_file",file:"handoff.md",core_for:["identity","team","secretary"]}]}
};
const policy = spec => scenarioCoreChecks(manifest,spec,["brief.json"]);
test("one task seals subject-specific core requirements alongside shared materials", () => {
  assert.deepEqual({...policy(task)}, {delivered:["identity","team","secretary"]});
  assert.throws(() => policy({...task, materials:["missing.md"]}));
  const [rule] = task.acceptance.auto_checks;
  for (const checks of [[rule,rule],[{...rule,id:undefined}],[{...rule,core_for:["unknown"]}]]) {
    assert.throws(() => policy({...task,acceptance:{auto_checks:checks}}));
  }
});

test("two-turn packages seal one nonempty event and validate file-specific exclusions", () => {
  const changed = {...task, follow_up_turns:["New arrival time."],
    acceptance:{auto_checks:[{id:"confidential",kind:"not_contains_literal",file:"handoff.md",literal:"secret"}]}};
  assert.doesNotThrow(() => policy(changed));
  for (const value of [false, "event", [], ["   "], ["one", "two"]]) {
    assert.throws(() => policy({...changed, follow_up_turns:value}));
  }
  for (const invalid of [{literal:""}, {file:"missing.md"}, {kind:"unknown"}]) {
    assert.throws(() => policy({...changed, acceptance:{auto_checks:[{...changed.acceptance.auto_checks[0], ...invalid}]}}));
  }
});
