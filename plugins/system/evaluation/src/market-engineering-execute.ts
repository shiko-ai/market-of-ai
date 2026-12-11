import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { SerialQueue, z } from '@vortex-of-ai/ai-tide-core';
import type { HarnessMessage, HarnessTurnResult } from '@vortex-of-ai/ai-law-contracts';
import type { MarketPackageResolver as MarketCatalog, MarketPin } from '@shiko-ai/system-shared';
import { observedModels } from './market-secretary-assessment.js';
import type { AssessmentRpc } from './market-secretary-execute.js';
import { engineeringToolGuide, engineeringTools, type LabTool } from './market-engineering-execute-tools.js';
import { resolveEngineeringRoster, type EngineeringSeat } from './market-engineering-execute-roster.js';

interface Options {
  home: string;
  catalog: Pick<MarketCatalog, 'resolve'>;
  core: AssessmentRpc;
  runtime: AssessmentRpc;
  subject: MarketPin;
  scenario: MarketPin;
  workspace: string;
  task: string;
  signal: AbortSignal;
  directory: string;
  tools: LabTool;
  onEvent(event: { message: string; completed: number; total: number }): Promise<void>;
}
const planSchema = z.object({
  waves: z.array(
    z
      .array(
        z.object({
          to: z.string(),
          assigner: z.string().optional(),
          task: z.string().trim().min(1).max(2400),
          after: z.array(z.string()).default([]),
          reportTo: z.array(z.string()).min(1).optional(),
        }),
      )
      .min(1),
  ),
  standby: z.array(z.string()).default([]),
});
const oneAction = z
  .record(z.string(), z.unknown())
  .refine((value) => typeof value.action === 'string', '动作必须包含 action。');
const actionSchema = z.union([
  z.strictObject({ actions: z.array(oneAction).min(1).max(12) }),
  oneAction.transform((action) => ({ actions: [action] })),
]);
const summarySchema = z.strictObject({ summary: z.string().trim().min(1).max(4800) });
const workSchema = z.union([summarySchema, actionSchema]);
const clipped = (value: unknown, maximum: number) => {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return text.length <= maximum ? text : text.slice(0, maximum) + '\n[省略超限部分]';
};
function json(text: string) {
  const input = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(input);
  return JSON.parse(fence?.[1] ?? input) as unknown;
}
function readPlan(raw: unknown, seats: EngineeringSeat[], lead: string) {
  const { waves, standby } = planSchema.parse(raw);
  const ready = new Set([lead]);
  const roster = new Set(seats.map((s) => s.id));
  for (const wave of waves) {
    const stage = new Set<string>();
    for (const job of wave) {
      if (
        ready.has(job.to) ||
        stage.has(job.to) ||
        !roster.has(job.to) ||
        job.after.some((id) => !ready.has(id))
      ) {
        throw Error('分工含重复、未知席位或未完成的依赖。');
      }
      stage.add(job.to);
    }
    for (const id of stage) ready.add(id);
  }
  const jobs = waves.flat();
  if (standby.some((id) => !roster.has(id) || ready.has(id)))
    throw Error('待命名单与派工重叠或含未知席位。未派工的人也会获知待命。');
  const routed = waves.map((wave) =>
    wave.map((job) => {
      if (job.assigner && (!ready.has(job.assigner) || job.assigner === job.to))
        throw Error('发单人须为负责人或本场已派工席位。');
      const downstream = jobs.filter((other) => other.after.includes(job.to)).map((other) => other.to);
      const reportTo = job.reportTo ?? (job.assigner ? [job.assigner] : downstream.length ? downstream : [lead]);
      if (new Set(reportTo).size !== reportTo.length || reportTo.some((id) => id === job.to || !ready.has(id)))
        throw Error('汇报收件人须为其他已派工席位或负责人。');
      return { ...job, reportTo };
    }),
  );
  const reached = new Set([lead]);
  while (reached.size < ready.size) {
    const linked = routed
      .flat()
      .filter((job) => !reached.has(job.to) && job.reportTo.some((recipient) => reached.has(recipient)));
    if (!linked.length)
      throw Error(
        '没有负责人能收到这些席的最终汇报：' +
          [...ready].filter((id) => !reached.has(id)).join('、') +
          '。请给其中的主管指定 role 允许的最终收件人。',
      );
    for (const job of linked) reached.add(job.to);
  }
  return routed;
}
interface Session {
  seat: EngineeringSeat;
  id: string;
  native?: string;
  models: Set<string>;
  closed?: Promise<unknown>;
}
export async function runEngineeringParticipants(opts: Options) {
  const { signal, runtime } = opts;
  const { seats, lead, rules } = await resolveEngineeringRoster(opts.home, opts.catalog, opts.core, opts.subject);
  const byId = new Map(seats.map((seat) => [seat.id, seat]));
  const scenario = opts.scenario.id.split('/')[1];
  const act = engineeringTools(opts.workspace, scenario, opts.tools, signal);
  const cwd = await mkdtemp(join(opts.directory, 'member-sessions-'));
  const sessions = new Map<string, Session>();
  const logQueue = new SerialQueue();
  const log = (entry: Record<string, unknown>) =>
    logQueue.run(() =>
      appendFile(
        join(opts.directory, 'engineering-transcript.jsonl'),
        JSON.stringify({ ...entry, time: new Date().toISOString() }) + '\n',
        { mode: 0o600 },
      ),
    );
  const handoffs: { from: string; to: string; task?: string; after?: string[]; summary?: string }[] = [];
  const actions: { member: string; action: string; operation?: string; path?: string; success: boolean }[] = [];
  const summaries = new Map<string, string>();
  const standby = new Set<string>();
  const progress = (message: string) => opts.onEvent({ message, completed: summaries.size, total: seats.length });
  const close = (s: Session) => (s.closed ??= runtime('harness.closeSession', { sessionId: s.id }));
  const abort = () => {
    for (const s of sessions.values()) void close(s).catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  const guide = engineeringToolGuide(scenario);
  async function session(seat: EngineeringSeat, phase: '调度' | '发单' | '实施' | '待命' = '实施') {
    signal.throwIfAborted();
    const existing = sessions.get(seat.id);
    if (existing) return existing;
    const folder = join(cwd, seat.id);
    await mkdir(folder, { mode: 0o700 });
    const systemPrompt = [
      seat.prompt,
      '席位 ' + seat.id + '（' + seat.name + '）的职责：' + seat.role,
      rules,
      '你在封存的本机工程评测中工作。宿主通过每轮回复的 JSON 执行题内工具。此会话所在目录不是题目工作区，不要调用任何原生终端、文件、联网或其他工具。只使用下述评测动作，等候宿主的实际返回。只输出 JSON。',
      '初始阶段：' +
        phase +
        '。每轮以宿主标明的当前阶段为准。调度和发单可先用 JSON 的 list/read 查看题材，再按要求返回分工或委托。待命只确认身份与状态，不操作工作区。',
      phase === '实施'
        ? guide
        : '只读格式 {"action":"list"} 或 {"action":"read","path":"相对文件名"}，也可用 {"actions":[动作]}。',
    ]
      .filter(Boolean)
      .join('\n\n');
    const opened = await runtime<{ id: string }>('sessions.open', {
      ...seat.ref,
      omitTools: true,
      cwd: folder,
      extra: {
        title: '工程评测 · ' + seat.name,
        systemPrompt,
        ...(seat.requestedModel && { model: seat.requestedModel }),
        ...(seat.effort && { reasoningEffort: seat.effort }),
      },
    });
    if (!opened.id?.trim() || [...sessions.values()].some((s) => s.id === opened.id))
      throw Error(seat.id + ' 未获得独立宿主会话。');
    const state: Session = { seat, id: opened.id, models: new Set() };
    sessions.set(seat.id, state);
    await log({
      type: 'open',
      member: seat.id,
      sessionId: opened.id,
      harness: seat.harness,
      targetId: seat.target,
      requestedModel: seat.requestedModel,
    });
    signal.throwIfAborted();
    return state;
  }
  async function send(s: Session, text: string) {
    signal.throwIfAborted();
    await log({ type: 'user', member: s.seat.id, sessionId: s.id, text });
    const reply = await runtime<HarnessTurnResult>('harness.send', { sessionId: s.id, text });
    signal.throwIfAborted();
    await log({
      type: 'assistant',
      member: s.seat.id,
      sessionId: s.id,
      nativeSessionId: reply.nativeSessionId,
      observedModels: observedModels(reply),
      accepted: reply.accepted,
      complete: reply.complete,
      error: reply.error && clipped(reply.error, 600),
      text: reply.text,
    });
    if (!reply.accepted || !reply.complete || reply.error || !reply.text?.trim())
      throw Error(s.seat.id + ' 的真实 Harness 未返回完整答复：' + clipped(reply.error ?? '无回复', 600));
    if (!reply.nativeSessionId?.trim()) throw Error(s.seat.id + ' 的真实宿主未报告原生会话。');
    if ([...sessions.values()].some((other) => other !== s && other.native === reply.nativeSessionId))
      throw Error(s.seat.id + ' 的原生会话已用于其他席位。');
    if (s.native && s.native !== reply.nativeSessionId)
      throw Error(s.seat.id + ' 的原生会话在同一场交接中发生变化。');
    s.native = reply.nativeSessionId;
    const history: HarnessMessage[] = reply.messages?.length
      ? reply.messages
      : ((await runtime<{ messages?: HarnessMessage[] }>('harness.history', { sessionId: s.id, limit: 48 }))
          .messages ?? []);
    const forbidden = history
      .flatMap((row) => row.parts ?? [])
      .find((part) => part.type === 'tool' || part.type === 'patch');
    // Native tool use is outside the observed participant tool ledger, even when it produced a plausible deliverable.
    if (forbidden) throw Error(s.seat.id + ' 使用了本场工具清单之外的原生工具，已停止场次。');
    const currentModels = observedModels({
      ...reply,
      messages: history.filter((row) => row.role === 'assistant').slice(-1),
    });
    for (const model of currentModels) s.models.add(model);
    if (!reply.observedModel)
      await log({
        type: 'model-evidence',
        member: s.seat.id,
        sessionId: s.id,
        observedModels: currentModels,
      });
    // DeepSeek's provider model list names "DeepSeek-V4.1-Flash" with API ID "deepseek-flash".
    // Keep both strings in evidence. Restrict this exception to its sealed Claude Messages identity.
    const servedFlash =
      s.seat.identityId === 'identity-templates/deepseek-flash' &&
      s.seat.target === 'claude-code-cli' &&
      s.seat.requestedModel === 'deepseek-v4.1-flash' &&
      s.models.has('deepseek-flash');
    if (
      currentModels.length !== 1 ||
      s.models.size !== 1 ||
      (s.seat.requestedModel && !s.models.has(s.seat.requestedModel) && !servedFlash)
    ) {
      throw Error(
        s.seat.id +
          ' 无法核对原生会话与实际模型（要求 ' +
          (s.seat.requestedModel ?? '宿主默认') +
          '，观察到 ' +
          ([...s.models].join('、') || '无') +
          '）。',
      );
    }
    return reply.text;
  }
  async function structured<T>(s: Session, prompt: string, parse: (raw: unknown) => T) {
    let next = prompt;
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await send(s, next);
      try {
        return parse(json(response));
      } catch (e) {
        next =
          '上一条没有形成可执行的 JSON。请保持当前任务，只按要求格式重新回复。原因：' +
          clipped(e instanceof Error ? e.message : e, 500);
      }
    }
    throw Error(s.seat.id + ' 连续三次未返回可执行的 JSON。完整原件已保存在本场。');
  }
  async function dispatch(seat: EngineeringSeat, requests: Record<string, unknown>[], readOnly: boolean) {
    const results: unknown[] = [];
    for (const request of requests) {
      const entry = {
        member: seat.id,
        action: String(request.action ?? ''),
        operation: typeof request.operation === 'string' ? request.operation : undefined,
        path: typeof request.path === 'string' ? request.path : undefined,
      };
      let success = true,
        result: unknown;
      try {
        if (readOnly && !['list', 'read'].includes(entry.action))
          throw Error('调度或发单阶段只允许 list、read。请待实施阶段再申请其他操作。');
        result = await act(seat.id, request);
      } catch (e) {
        signal.throwIfAborted();
        success = false;
        result = { error: clipped(e instanceof Error ? e.message : e, 1600) };
      }
      actions.push({ ...entry, success });
      await log({ type: 'tool', ...entry, success, result: clipped(result, 16_000) });
      results.push({ action: entry.action, success, result });
    }
    await progress(seat.name + ' 已收到本轮 ' + results.length + ' 项工程操作回执');
    return results;
  }
  async function planWithMaterials<T>(s: Session, prompt: string, format: string, parse: (raw: unknown) => T) {
    let next = prompt;
    for (let round = 0; round < 32; round++) {
      const command = await structured(s, next, (raw) => {
        const reading = actionSchema.safeParse(raw);
        return reading.success ? { read: reading.data.actions } : { answer: parse(raw) };
      });
      if ('answer' in command) return command.answer as T;
      const results = await dispatch(s.seat, command.read, true);
      next = '当前阶段：调度或发单。宿主只读回执：' + clipped(results, 80000) + '\n' + format;
    }
    throw Error(s.seat.id + ' 超出调度读取轮数，分工尚未完成。');
  }
  async function work(seat: EngineeringSeat, assignment: string) {
    const s = await session(seat);
    let next =
      opts.task +
      '\n\n当前阶段：实施或交付。' +
      guide +
      '\n' +
      assignment +
      '\n\n每轮回复 {"actions":[动作,...]}，等待每个动作结果；完成后仅回复 {"summary":"实际完成事项、验证、风险和需要接手的信息"}。只以工具返回作为完成依据。';
    for (let turn = 0; turn < 32; turn++) {
      const cmd = await structured(s, next, (raw) => workSchema.parse(raw));
      if ('summary' in cmd) return cmd.summary;
      const results = await dispatch(seat, cmd.actions, false);
      next =
        '本场宿主的实际动作回执：\n' + clipped(results, 80_000) + '\n继续处理当前委托；完成时提交 JSON summary。';
    }
    throw Error(seat.id + ' 达到 32 轮工具交互上限，工作记录已保留。');
  }
  try {
    const leader = byId.get(lead)!;
    await progress('正在启动 ' + leader.name + ' 的真实会话');
    if (seats.length > 1) {
      const s = await session(leader, '调度');
      await progress(leader.name + ' 正在为 ' + seats.length + ' 席制定分工');
      const roles = seats.map(({ id, name, role }) => ({ id, name, role }));
      const format =
        '请返回 {"waves":[[{"to":"成员ID","task":"实际委托"}],...]}。waves 按先后开工。同波处理不同文件。可选 assigner 指定亲自发单的主管，after 是本席所需的已完成成员，reportTo 指定允许阅读本席摘要的人。未写 reportTo 时优先回给发单人，其次回给下游 after 指定的收件人，否则回给你。';
      const prompt =
        opts.task +
        '\n当前阶段：调度。你是封存团队的调度负责人。遵循原有角色、汇报关系和审核池规则，按这道题需要派工。没有必要出动的席位省略，让其确认待命。不要为了凑齐人数分拆工作。可先用 {"action":"list"}、{"action":"read","path":"文件名"} 或 {"actions":[...]} 查看材料。' +
        format +
        '\n席位：' +
        JSON.stringify(roles);
      const waves = await planWithMaterials(s, prompt, format, (raw) => readPlan(raw, seats, lead));
      const jobsById = new Map(waves.flat().map((job) => [job.to, job]));
      for (const seat of seats) if (seat.id !== lead && !jobsById.has(seat.id)) standby.add(seat.id);
      // A routed work order must be authored by the assigning seat in its own session.
      // The coordinator proposes scope; a line manager can revise it before anyone acts.
      const assignments = new Map<string, string>();
      for (const sender of seats.filter((seat) => seat.id !== lead)) {
        const orders = waves.flat().filter((job) => job.assigner === sender.id);
        if (!orders.length) continue;
        const manager = await session(sender, '发单');
        const scoped = orders.map((job) => ({
          to: job.to,
          role: byId.get(job.to)!.role,
          proposed: job.task,
        }));
        const ask =
          opts.task +
          '\n当前阶段：发单。你是本席直接下属的实际发单人。根据你的职责与下属角色，审查或重写每项工作指令，然后只返回 {"orders":[{"to":"直接下属ID","task":"你给出的可执行委托"}]}。\n' +
          JSON.stringify(scoped);
        const jobs = await planWithMaterials(manager, ask, '请按先前要求给本席获准收件人返回 orders。', (raw) => {
          const { orders: changed } = z
            .object({
              orders: z.array(z.object({ to: z.string(), task: z.string().trim().min(1).max(2400) })),
            })
            .parse(raw);
          if (
            changed.length !== orders.length ||
            new Set(changed.map((j) => j.to)).size !== orders.length ||
            changed.some((j) => !orders.some((order) => order.to === j.to))
          )
            throw Error('请逐一回复本席获准发单的直接收件人。');
          return changed;
        });
        for (const job of jobs) assignments.set(job.to, job.task);
      }
      const inbox = new Map<string, Map<string, string>>();
      const deliver = async (from: string, to: string, summary: string) => {
        if (!inbox.has(to)) inbox.set(to, new Map());
        inbox.get(to)!.set(from, summary);
        const handoff = { from, to, summary };
        handoffs.push(handoff);
        await log({ type: 'handoff', ...handoff });
      };
      for (const wave of waves) {
        // Members share one checkout. Release later waves only after their declared upstream results exist.
        for (let start = 0; start < wave.length; start += 3) {
          const jobs = wave.slice(start, start + 3).map(async (job) => {
            const seat = byId.get(job.to)!;
            const handoff = {
              from: job.assigner ?? lead,
              to: job.to,
              task: assignments.get(job.to) ?? job.task,
              after: job.after,
            };
            handoffs.push(handoff);
            await log({ type: 'assignment', ...handoff });
            await progress('正在执行 ' + seat.name + ' 的工程委托');
            const input = job.after
              .filter((id) => id !== lead)
              .filter((id) => inbox.get(seat.id)?.has(id))
              .map((id) => ({ from: id, summary: inbox.get(seat.id)!.get(id) }));
            const summary = await work(
              seat,
              '发单人 ' +
                handoff.from +
                ' 委托：' +
                handoff.task +
                '\n上游已完成的交接：' +
                JSON.stringify(input),
            );
            summaries.set(seat.id, summary);
            for (const to of job.reportTo) await deliver(seat.id, to, summary);
            await progress(seat.name + ' 已交回实际执行记录');
          });
          const completed = await Promise.allSettled(jobs);
          for (const result of completed) if (result.status === 'rejected') throw result.reason;
        }
      }
      const pending = new Set(jobsById.keys());
      while (pending.size) {
        // A review may report back to its original author. Every active member already delivered a
        // first-hand result; bound reciprocal review to one final read of that seat's direct inbox.
        const ready = [...pending].filter(
          (member) => ![...pending].some((id) => jobsById.get(id)!.reportTo.includes(member)),
        );
        for (const member of ready.length ? ready : [[...pending][0]!]) {
          const job = jobsById.get(member)!;
          const reports = inbox.get(member);
          if (reports?.size) {
            const summary = await work(
              byId.get(member)!,
              '你已完成初步工作。以下是本席直接收到的最新交接。请核验、按角色权限处理并向你的直接收件人汇报：' +
                JSON.stringify([...reports]),
            );
            summaries.set(member, summary);
            for (const to of job.reportTo) await deliver(member, to, summary);
          }
          await close(sessions.get(member)!);
          pending.delete(member);
        }
      }
      const idle = seats.filter((seat) => standby.has(seat.id));
      for (let start = 0; start < idle.length; start += 3) {
        const batch = idle.slice(start, start + 3).map(async (seat) => {
          await progress(seat.name + ' 正在确认待命状态');
          const s = await session(seat, '待命');
          const response = await structured(
            s,
            '当前阶段：待命。调度负责人本场没有向你派工。只返回 {"summary":"本席已就绪待命，未执行工作"}；如实说明，无需执行任何工具。',
            (raw) => summarySchema.parse(raw),
          );
          summaries.set(seat.id, response.summary);
          await log({ type: 'standby', member: seat.id, summary: response.summary });
          await close(s);
        });
        for (const result of await Promise.allSettled(batch))
          if (result.status === 'rejected') throw result.reason;
      }
    }
    const direct = new Map(
      handoffs.filter((row) => row.to === lead && row.summary).map((row) => [row.from, row.summary]),
    );
    const summary = await work(
      leader,
      seats.length === 1
        ? '按题面独立完成本场工程交付。'
        : '所有成员已按汇报关系完成交接。请按负责人职责收口并交付，遵守角色关于代码审核和编写范围的约束。直接向你交付的报告：' +
            JSON.stringify([...direct]),
    );
    summaries.set(lead, summary);
    await progress('已收到 ' + summaries.size + '/' + seats.length + ' 席回执，其中 ' + standby.size + ' 席待命');
    const members = seats.map(({ id, name, role, requestedModel }) => {
      const s = sessions.get(id)!;
      return {
        id,
        name,
        role,
        requestedModel,
        participation: standby.has(id)
          ? ('standby' as const)
          : id === lead
            ? ('lead' as const)
            : ('assigned' as const),
        model: [...s.models][0]!,
        observedModels: [...s.models],
        sessionId: s.id,
        nativeSessionId: s.native,
        summary: summaries.get(id)!,
      };
    });
    return {
      members,
      roster: seats.map(({ id, name, identityId, harness, target, requestedModel }) => ({
        id,
        name,
        identityId,
        harness,
        target,
        requestedModel,
      })),
      handoffs,
      actions,
    };
  } finally {
    signal.removeEventListener('abort', abort);
    try {
      await Promise.all([...sessions.values()].map(close));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
