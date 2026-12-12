import { createHash } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SerialQueue, readJsonFile, writeJsonAtomic, z } from '@vortex-of-ai/ai-tide-core';
import type { MarketPin } from '@shiko-ai/system-shared';
import { error } from '@shiko-ai/system-shared';
import { checkRubricScale, evaluationJudgePin, rubricScoreScale } from './market-secretary-assessment.js';
import { secretaryEvaluationPin, type MarketSecretaryEvaluation } from './market-secretary-evaluation.js';
import { evaluationStateDir } from '@vortex-of-ai/ai-scroll-spec';
import type { PublicationAccount } from '@shiko-ai/system-shared';
import { equipmentChoice } from './market-assessment-subject.js';
import type { AssessmentCost, EquipmentReceipt } from './market-assessment-telemetry.js';
import { scenarioLock, type ScenarioLock } from './market-assessment-library.js';

export const secretaryRunStart = z.strictObject({ pin: secretaryEvaluationPin, scenario: scenarioLock, equipment: equipmentChoice.optional(), judge: evaluationJudgePin, requestId: z.uuid() });
export const secretaryRunLookup = z.strictObject({ pin: secretaryEvaluationPin, requestId: z.uuid().optional() });
export const secretaryRunId = z.strictObject({ pin: secretaryEvaluationPin, id: z.uuid() });

export interface SecretaryEvaluationRun {
  id: string;
  pin: MarketPin;
  scenario: ScenarioLock;
  equipment?: z.infer<typeof equipmentChoice>;
  judge?: z.infer<typeof evaluationJudgePin>;
  state: 'answering' | 'judging' | 'ready' | 'failed' | 'cancelled';
  startedAt: string;
  updatedAt: string;
  error?: string;
  report?: {
    id: string; directory: string; summary: string;
    verdict: 'strong_hire' | 'hire' | 'unclear' | 'no_hire' | 'strong_no_hire';
    scoreScale: 100;
    scores: { attitude: number | null; capability: number | null; initiative: number | null; independence: number | null };
    judge?: MarketPin;
    judgeModel?: string;
    checks: { passed: number; total: number };
    files: string[];
    missingFiles: string[];
    metrics?: { duration_sec: number; token_usage?: { total_tokens?: number }; cost_amount?: number; cost_currency?: string };
    cost?: AssessmentCost;
    costCoverage?: Record<'subject' | 'judge', { observed_turns: number; total_turns: number }>;
    equipment?: EquipmentReceipt[];
    unobservedEquipment?: string;
    artifacts: { filename: string; text: string; truncated: boolean }[];
  };
}

type Report = NonNullable<SecretaryEvaluationRun['report']>;
export type ExecuteAssessment = (params: {
  run: SecretaryEvaluationRun; origin: string; owner: string | null; directory: string; signal: AbortSignal; judging(): Promise<void>;
}) => Promise<Report>;

type Stored = { run: SecretaryEvaluationRun; owner: string | null; origin: string; pid: number };
const active = (run: SecretaryEvaluationRun) => run.state === 'answering' || run.state === 'judging';
const userId = (account: PublicationAccount) => account.state === 'logged-in' && account.user ? account.user.id : null;
const same = (left: MarketPin, right: MarketPin) => left.id === right.id && left.version === right.version && left.commit === right.commit;
const sameScenario = (left: ScenarioLock, right: ScenarioLock) =>
  left.id === right.id && left.version === right.version && left.contentSha256 === right.contentSha256 &&
  ('privateScenarioId' in left ? 'privateScenarioId' in right && left.privateScenarioId === right.privateScenarioId
    : 'commit' in right && left.commit === right.commit);
const hash = (values: (string | null)[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const gone = () => error('EVAL_RUN_MISSING', '当前版本和账号下找不到这次本机评测。');
const now = () => new Date().toISOString();

export class SecretaryEvaluationRunner {
  private readonly root: string;
  private readonly queue = new SerialQueue();
  private readonly live = new Map<string, AbortController>();

  constructor(home: string, private readonly submission: Pick<MarketSecretaryEvaluation, 'account' | 'prepare'>,
    private readonly execute: ExecuteAssessment) {
    this.root = join(evaluationStateDir(home), 'secretary-runs');
  }

  private dir(id: string) { return join(this.root, z.uuid().parse(id)); }
  private latestFile(pin: MarketPin, account: PublicationAccount, user = userId(account)) {
    return join(this.root, 'latest', hash([account.origin, user, pin.id, pin.version, pin.commit]) + '.json');
  }
  private save(row: Stored) { return writeJsonAtomic(join(this.dir(row.run.id), 'run.json'), row); }
  private async read(pin: MarketPin, id: string, account: PublicationAccount) {
    const row = await readJsonFile<Stored>(join(this.dir(id), 'run.json'));
    if (!row || row.run.id !== id || !same(row.run.pin, pin) || row.origin !== account.origin ||
        row.owner !== null && row.owner !== userId(account)) return;
    if (row.run.state === 'ready' && row.run.report) {
      const saved = await readJsonFile<{ judge?: unknown; judgeFiles: { text: string }[] }>(join(this.dir(id), 'assessment.json'));
      if (!row.run.report.judge) {
        const restoredJudge = evaluationJudgePin.safeParse(saved?.judge);
        if (restoredJudge.success) row.run.report.judge = restoredJudge.data;
      }
      const prompt = saved?.judgeFiles?.[0]?.text;
      try { checkRubricScale(prompt ? rubricScoreScale(prompt) : 100, row.run.report.scoreScale); }
      catch (cause) {
        row.run = { ...row.run, report: undefined, state: 'failed', updatedAt: now(),
          error: cause instanceof Error ? cause.message : '原报告与封存裁判的评分量程不符。' };
        await this.save(row);
      }
    }
    if (active(row.run) && !this.live.has(id)) {
      let aliveElsewhere = false;
      if (row.pid !== process.pid) {
        try { process.kill(row.pid, 0); aliveElsewhere = true; } catch { /* stopped */ }
      }
      if (!aliveElsewhere) {
        row.run = { ...row.run, state: 'failed', updatedAt: now(), error: '桌面后台在这次评测完成前已退出，可以重新开始。' };
        await this.save(row);
      }
    }
    return row;
  }

  private async latest(pin: MarketPin, account: PublicationAccount) {
    const slots = [this.latestFile(pin, account)];
    if (userId(account)) slots.push(this.latestFile(pin, account, null));
    const rows = await Promise.all(slots.map(async slot => {
      const id = await readJsonFile<string>(slot);
      return id && z.uuid().safeParse(id).success ? this.read(pin, id, account) : undefined;
    }));
    return rows.filter((row): row is Stored => !!row).sort((a, b) => b.run.startedAt.localeCompare(a.run.startedAt))[0];
  }

  async run(input: z.infer<typeof secretaryRunLookup>) {
    const account = await this.submission.account();
    return this.queue.run(async () => {
      const row = input.requestId ? await this.read(input.pin, input.requestId, account) : await this.latest(input.pin, account);
      return row?.run ?? null;
    });
  }

  async start(input: z.infer<typeof secretaryRunStart>) {
    const account = await this.submission.account();
    return this.queue.run(async () => {
      const { pin, requestId: id, scenario, judge, equipment } = input;
      if ('privateScenarioId' in scenario && !userId(account)) throw error('EVAL_LOGIN_REQUIRED', '请登录市场账号后再运行本人私题。');
      const existing = await this.read(pin, id, account);
      if (existing) {
        if (!sameScenario(existing.run.scenario, scenario) || !existing.run.judge || !same(existing.run.judge, judge) ||
            existing.run.judge.contentSha256 !== judge.contentSha256 ||
            existing.run.equipment?.itemId !== equipment?.itemId || existing.run.equipment?.localId !== equipment?.localId ||
            existing.run.equipment?.version !== equipment?.version || existing.run.equipment?.commit !== equipment?.commit ||
            existing.run.equipment?.contentSha256 !== equipment?.contentSha256) {
          throw error('EVAL_REQUEST_REUSED', '这次请求使用了不同的题目或裁判，请重新开始。');
        }
        return existing.run;
      }
      const last = await this.latest(pin, account);
      if (last && active(last.run)) throw error('EVAL_RUN_ACTIVE', '这个版本有一场评测正在进行，请查看当前进度。');
      const directory = this.dir(id);
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'EEXIST') throw error('EVAL_REQUEST_REUSED', '此评测编号已使用。'); throw cause; }
      const startedAt = now();
      const row: Stored = { run: { pin, scenario, judge, id, ...(equipment && { equipment }), startedAt, updatedAt: startedAt, state: 'answering' },
        owner: userId(account), origin: account.origin, pid: process.pid };
      await this.save(row);
      await writeJsonAtomic(this.latestFile(pin, account), id);
      const controller = new AbortController();
      this.live.set(id, controller);
      setImmediate(() => { void this.perform(row, directory, controller); });
      return row.run;
    });
  }

  private async perform(row: Stored, directory: string, controller: AbortController) {
    const signal = controller.signal;
    const update = (state: SecretaryEvaluationRun['state'], more: Partial<SecretaryEvaluationRun> = {}) =>
      this.queue.run(async () => {
        signal.throwIfAborted();
        row.run = { ...row.run, ...more, state, updatedAt: now() };
        await this.save(row);
      });
    try {
      signal.throwIfAborted();
      const report = await this.execute({ run: row.run, origin: row.origin, owner: row.owner, directory, signal, judging: () => update('judging') });
      await update('ready', { report });
    } catch (cause) {
      if (!signal.aborted) await update('failed', { error: (cause instanceof Error ? cause.message : '本机评测未完成。').slice(0, 1500) })
        .catch(error => { if (!signal.aborted) console.error('Failed to record local assessment', error); });
    } finally { this.live.delete(row.run.id); }
  }

  async cancel({ pin, id }: z.infer<typeof secretaryRunId>) {
    const account = await this.submission.account();
    return this.queue.run(async () => {
      const row = await this.read(pin, id, account);
      if (!row) throw gone();
      if (active(row.run)) {
        const controller = this.live.get(id);
        if (!controller) throw error('EVAL_OTHER_WORKER', '请在启动这次评测的桌面后台取消。');
        controller.abort();
        row.run = { ...row.run, state: 'cancelled', updatedAt: now() };
        await this.save(row);
      }
      return row.run;
    });
  }

  async prepareRun({ pin, id }: z.infer<typeof secretaryRunId>) {
    const account = await this.submission.account();
    const row = await this.queue.run(() => this.read(pin, id, account));
    if (!row) throw gone();
    if (row.run.state !== 'ready') throw error('EVAL_RESULT_NOT_READY', '请等本机评测完成，再查看提交材料。');
    const path = await realpath(this.dir(id));
    const [dir, parent] = await Promise.all([stat(path, { bigint: true }), stat(dirname(path), { bigint: true })]);
    return this.submission.prepare({ pin, directory: { path, dev: String(dir.dev), ino: String(dir.ino),
      parentDev: String(parent.dev), parentIno: String(parent.ino) } }, { id, origin: row.origin, owner: row.owner });
  }
}
