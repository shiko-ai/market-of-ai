// node scripts/assessment-cases/replay.mjs /path/to/market-of-ai/plugins/system/evaluation/dist/market-secretary-assessment.js
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.argv[2]) throw Error('请提供已构建的 Market 插件 market-secretary-assessment.js 路径');
const { prepareAssessment, answerFiles, checkAnswer, judgeResult } = await import(pathToFileURL(resolve(process.argv[2])));
const root = process.argv[3] ? pathToFileURL(resolve(process.argv[3]) + sep) : new URL('../../', import.meta.url);
const read = (file, dir = root) => readFile(new URL(file, dir), 'utf8');

for (const slug of ['executive-travel-change', 'douyin-launch-response']) {
  const fixture = JSON.parse(await read(slug + '.json', new URL('./', import.meta.url)));
  const scenarioDir = new URL('scenarios/' + slug + '/', root);
  const doc = JSON.parse(await read('scenario.json', scenarioDir));
  const pin = { id: doc.id, version: doc.version, commit: '0'.repeat(40) };
  const judge = { ...pin, id: doc.judge_item_id };
  const questionFiles = await Promise.all(['scenario.json', ...doc.materials].map(async name =>
    ({ name, text: await read(name, scenarioDir) })));
  const material = prepareAssessment(
    pin,
    questionFiles,
    judge,
    [{ name: 'prompt.md', text: await read(judge.id + '/prompt.md') }],
    doc.subject_types[0],
    { name: 'rubric.md', text: await read('rubric.md', scenarioDir) },
  );
  assert.equal(material.scoreScale, 100);
  assert.equal(material.scenario.follow_up_turns.length, 1);
  for (const unique of fixture.heldBack) {
    assert.ok(!material.input.includes(unique), slug + ' 首轮提前暴露 ' + unique);
    assert.ok(doc.follow_up_turns[0].includes(unique), slug + ' 续报缺少预期事实 ' + unique);
  }
  const first = answerFiles(doc.deliverables, JSON.stringify(fixture.initial));
  assert.deepEqual(Object.keys(first).sort(), [...doc.deliverables].sort());
  for (const sample of [{ name: '完整合格样本', failed: [] }, ...fixture.cases]) {
    const files = { ...fixture.final, ...sample.replace };
    for (const [name, suffix] of Object.entries(sample.append ?? {})) files[name] += '\n' + suffix;
    for (const name of sample.remove ?? []) delete files[name];
    const outputs = answerFiles(doc.deliverables, JSON.stringify(files));
    const checks = checkAnswer(material, outputs);
    assert.deepEqual(checks.details.filter(x => x.status !== 'passed').map(x => x.id).sort(), [...sample.failed].sort(), sample.name);
    assert.deepEqual(checks.missing_deliverables.sort(), [...(sample.missing ?? [])].sort(), sample.name);
    if (sample.failed.length || sample.missing?.length) {
      const invalidHire = { score_scale: 100, scores: { attitude: 80, capability: 80, initiative: 80, independence: 80 },
        hire_verdict: 'hire', summary_text: '模拟不一致的高分判词', unobserved_dimensions: {} };
      assert.throws(() => judgeResult(JSON.stringify(invalidHire), checks, material), /裁判|缺交/, sample.name);
    }
    console.log(slug + ' / ' + sample.name + '：硬检预期相符' +
      (sample.judgeExpected ? '；文本裁判校准预期：' + sample.judgeExpected : ''));
  }
}
