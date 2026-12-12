import { createHash } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { evaluationStateDir } from '@vortex-of-ai/ai-scroll-spec';
import { readJsonFile, SerialQueue, writeJsonAtomic, z } from '@vortex-of-ai/ai-tide-core';
import type { MarketPin } from '@shiko-ai/system-shared';
import { error } from '@shiko-ai/system-shared';
import type { MarketSecretaryEvaluation } from './market-secretary-evaluation.js';
import type {
  EngineeringOptions,
  EngineeringReport,
  EngineeringRun,
  EngineeringScenario,
  engineeringStart,
} from './market-engineering-contract.js';

interface Owner {
  origin: string;
  user: string | null;
}
export interface EngineeringExecution {
  run: EngineeringRun;
  directory: string;
  signal: AbortSignal;
  update(patch: Partial<Pick<EngineeringRun, 'status' | 'workspace' | 'message' | 'progress'>>): Promise<void>;
}
interface Stored {
  owner: Owner;
  pid: number;
  run: EngineeringRun;
}
interface Subjects {
  name: string;
  scenarios: EngineeringScenario[];
}
const active = (s: EngineeringRun['status']) => ['preparing', 'running', 'grading'].includes(s);
const same = (a: MarketPin, b: MarketPin) => a.id === b.id && a.version === b.version && a.commit === b.commit;

export class EngineeringEvaluationRunner {
  private readonly root: string;
  private readonly queue = new SerialQueue();
  private readonly live = new Map<string, AbortController>();
  constructor(
    home: string,
    private readonly owner: () => Promise<Owner>,
    private readonly list: (pin: MarketPin, selected?: { id: string; commit: string }) => Promise<Subjects>,
    private readonly execute: (execution: EngineeringExecution) => Promise<EngineeringReport>,
    private readonly prepareSubmission?: MarketSecretaryEvaluation['prepare'],
  ) {
    this.root = join(evaluationStateDir(home), 'engineering-runs');
  }
  private dir(id: string) {
    return join(this.root, z.uuid().parse(id));
  }
  private pointer(pin: MarketPin, owner: Owner) {
    const key = JSON.stringify([owner.origin, owner.user, pin.id, pin.version, pin.commit]);
    return join(this.root, 'latest', createHash('sha256').update(key).digest('hex') + '.json');
  }
  private store(row: Stored) {
    return writeJsonAtomic(join(this.dir(row.run.id), 'run.json'), row);
  }
  private async read(pin: MarketPin, id: string, owner: Owner) {
    const row = await readJsonFile<Stored>(join(this.dir(id), 'run.json'));
    if (
      !row ||
      row.run.id !== id ||
      !same(pin, row.run.pin) ||
      row.owner.origin !== owner.origin ||
      row.owner.user !== owner.user
    )
      return null;
    if (row.run.status === 'completed' && row.run.report && (row.run.report.scoreScale as number) !== 100) {
      row.run = {
        ...row.run,
        status: 'failed',
        report: undefined,
        message: '历史五分制工程评测报告已退役（现行仅支持 100 分制），请重新开考。',
        updatedAt: new Date().toISOString(),
      };
      await this.store(row);
    }
    if (active(row.run.status) && !this.live.has(id)) {
      let elsewhere = false;
      if (row.pid !== process.pid) {
        try {
          process.kill(row.pid, 0);
          elsewhere = true;
        } catch {
          /* Closed host. */
        }
      }
      if (!elsewhere) {
        row.run = {
          ...row.run,
          status: 'failed',
          message: '评测宿主在交卷前退出。已保留工作区与现场记录，可重新开考。',
          updatedAt: new Date().toISOString(),
        };
        await this.store(row);
      }
    }
    return row;
  }
  private async latest(pin: MarketPin, owner: Owner) {
    const id = await readJsonFile<string>(this.pointer(pin, owner));
    return id ? ((await this.read(pin, id, owner))?.run ?? null) : null;
  }
  async inspect(pin: MarketPin): Promise<EngineeringOptions> {
    const [{ scenarios }, owner] = await Promise.all([this.list(pin), this.owner()]);
    return { scenarios, latest: await this.queue.run(() => this.latest(pin, owner)) };
  }
  async get(pin: MarketPin, id: string) {
    const owner = await this.owner();
    return this.queue.run(async () => {
      const row = await this.read(pin, id, owner);
      if (!row) throw error('EVAL_RUN_MISSING', '当前主体与本机账号下没有这场工程评测。');
      return row.run;
    });
  }
  async start(input: z.infer<typeof engineeringStart>) {
    const owner = await this.owner();
    const { pin, requestId: id } = input;
    return this.queue.run(async () => {
      const existing = await this.read(pin, id, owner);
      if (existing) {
        if (
          existing.run.scenarioId !== input.scenarioId ||
          existing.run.scenario.commit !== input.scenarioCommit ||
          !same(existing.run.scenario.judge, input.judge)
        )
          throw error('EVAL_REQUEST_REUSED', '场次号已用于另一题版。');
        return existing.run;
      }
      const last = await this.latest(pin, owner);
      if (last && active(last.status)) throw error('EVAL_RUN_ACTIVE', '这版主体正在评测，请查看当前场次。');
      const { name, scenarios } = await this.list(pin, { id: input.scenarioId, commit: input.scenarioCommit });
      const scenario = scenarios.find(
        (item) =>
          item.id === input.scenarioId && item.commit === input.scenarioCommit && same(item.judge, input.judge),
      );
      if (!scenario) throw error('EVAL_SCENARIO_CHANGED', '题目或裁判版本有变化，请重新选择。');
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const directory = this.dir(id);
      await mkdir(directory, { mode: 0o700 });
      const now = new Date().toISOString();
      const row: Stored = {
        owner,
        pid: process.pid,
        run: {
          id,
          pin,
          subjectName: name,
          scenarioId: scenario.id,
          scenario,
          status: 'preparing',
          message: '正在准备本场工作区',
          startedAt: now,
          updatedAt: now,
        },
      };
      await this.store(row);
      await writeJsonAtomic(this.pointer(pin, owner), id);
      const controller = new AbortController();
      this.live.set(id, controller);
      setImmediate(() => void this.perform(row, directory, controller));
      return row.run;
    });
  }
  private async perform(row: Stored, directory: string, controller: AbortController) {
    const { signal } = controller;
    const update = (patch: Partial<EngineeringRun>) =>
      this.queue.run(async () => {
        signal.throwIfAborted();
        row.run = { ...row.run, ...patch, updatedAt: new Date().toISOString() };
        await this.store(row);
      });
    try {
      signal.throwIfAborted();
      const report = await this.execute({ run: row.run, directory, signal, update });
      await update({ status: 'completed', message: '工程交付已判分', report });
    } catch (cause) {
      if (!signal.aborted)
        await update({
          status: 'failed',
          message: (cause instanceof Error ? cause.message : '工程评测未完成').slice(0, 1500),
        }).catch((failure) => {
          if (!signal.aborted) console.error('Failed to persist engineering assessment', failure);
        });
    } finally {
      this.live.delete(row.run.id);
    }
  }
  async cancel(pin: MarketPin, id: string) {
    const owner = await this.owner();
    return this.queue.run(async () => {
      const row = await this.read(pin, id, owner);
      if (!row) throw error('EVAL_RUN_MISSING', '当前主体下没有这场工程评测。');
      if (active(row.run.status)) {
        const controller = this.live.get(id);
        if (!controller) throw error('EVAL_OTHER_WORKER', '请在启动本场的桌面中取消。');
        controller.abort();
        row.run = {
          ...row.run,
          status: 'cancelled',
          message: '已取消，现场记录和工作区已保留',
          updatedAt: new Date().toISOString(),
        };
        await this.store(row);
      }
      return row.run;
    });
  }
  async prepareRun(pin: MarketPin, id: string) {
    if (!this.prepareSubmission) throw error('EVAL_SUBMIT_UNAVAILABLE', '当前环境暂不支持提交评测报告。');
    const owner = await this.owner();
    const row = await this.queue.run(() => this.read(pin, id, owner));
    if (!row) throw error('EVAL_RUN_MISSING', '当前主体下没有这场情景评测。');
    if (row.run.status !== 'completed') throw error('EVAL_RESULT_NOT_READY', '请等本机评测完成，再查看提交材料。');
    const path = await realpath(this.dir(id));
    const [dir, parent] = await Promise.all([stat(path, { bigint: true }), stat(dirname(path), { bigint: true })]);
    return this.prepareSubmission(
      { pin, directory: { path, dev: String(dir.dev), ino: String(dir.ino), parentDev: String(parent.dev), parentIno: String(parent.ino) } },
      { id, origin: row.owner.origin, owner: row.owner.user },
    );
  }
}
