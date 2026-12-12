import { spawn, type Serializable } from 'node:child_process';
import { on } from 'node:events';
import { isVortexError, VortexError } from '@vortex-of-ai/ai-law-contracts';
import { z } from '@vortex-of-ai/ai-tide-core';
import { MarketInstallError } from '@shiko-ai/system-shared';

const retainedEntry = z.object({
  path: z.string(), kind: z.enum(['file', 'directory', 'unknown']),
  state: z.enum(['retained', 'unconfirmed']), truncated: z.boolean().optional(), verifiedZero: z.boolean().optional(),
});
const workerOutcome = z.object({
  truncated: z.boolean(), verifiedZero: z.boolean(), cleaned: z.boolean(),
  retained: z.array(retainedEntry), reason: z.string().min(1),
});
export type PublicationRetainedEntry = z.infer<typeof retainedEntry>;
export type PublicationDiskOutcome = z.infer<typeof workerOutcome> & { directory: string; receiptMissing?: true };

type WorkerMessage = { type: 'prepared'; temp?: { name: string; dev: bigint; ino: bigint } } |
  { type: 'ready' | 'committed' } | { type: 'rolledBack' | 'cleaned'; outcome: unknown } |
  { type: 'error'; message: string; outcome?: unknown };
const invalid = (message: string) => new MarketInstallError('PUBLICATION_DRAFT_INVALID', message);

class PublicationWorkerError extends MarketInstallError {
  constructor(message: string, readonly outcome: unknown) { super('PUBLICATION_DRAFT_INVALID', message); }
}

export function withPublicationDiskOutcome(error: unknown, key: 'rollback' | 'cache', outcome: PublicationDiskOutcome) {
  const vortex = isVortexError(error) ? error : undefined;
  const details = vortex?.details ?? (error instanceof MarketInstallError ? { code: error.code } : undefined);
  return new VortexError(vortex?.code ?? 'FAILED_PRECONDITION',
    error instanceof Error ? error.message : String(error), { ...details, [key]: outcome });
}

export function publicationWorkerOutcome(directory: string, value: unknown, retained: PublicationRetainedEntry[],
  expectedCleanup: boolean): PublicationDiskOutcome {
  const parsed = workerOutcome.safeParse(value instanceof PublicationWorkerError ? value.outcome : value);
  if (parsed.success && (!parsed.data.cleaned ||
      (expectedCleanup && parsed.data.truncated && parsed.data.verifiedZero && !parsed.data.retained.length))) {
    return { directory, ...parsed.data };
  }
  return { directory, truncated: false, verifiedZero: false, cleaned: false, retained, receiptMissing: true,
    reason: '文件进程的结果回执缺失或无效，无法确认这些项目的数据与清理状态。' };
}

export async function startPublicationWorker(directory: string, program: string) {
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', program], {
    cwd: directory,
    env: { ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
  });
  const messages = on(child, 'message', { close: ['disconnect'] });
  const exited = new Promise<number | null>(resolve => {
    child.once('exit', resolve);
    child.once('close', resolve); // Also settles when spawning fails.
  });
  let terminalMessage = false;
  const send = (message: Serializable) => new Promise<void>((resolve, reject) => {
    child.send(message, error => error ? reject(error) : resolve());
  });
  async function expect<Type extends WorkerMessage['type']>(type: Type): Promise<WorkerMessage & { type: Type }> {
    const message = (await messages.next()).value?.[0] as WorkerMessage | undefined;
    terminalMessage = message?.type === 'error' || message?.type === 'committed' ||
      message?.type === 'rolledBack' || message?.type === 'cleaned';
    if (message?.type === 'error') throw new PublicationWorkerError(message.message, message.outcome);
    if (message?.type !== type) throw invalid('无法核验草稿文件进程的状态，操作已停止。');
    return message as WorkerMessage & { type: Type };
  }
  async function command<Type extends WorkerMessage['type']>(request: Serializable, type: Type) {
    // A terminal worker error can be queued even after IPC refuses another command.
    const sendError: unknown = await send(request).then(() => undefined, error => error);
    try {
      return await expect(type);
    } catch (error) {
      throw error instanceof PublicationWorkerError || sendError === undefined ? error : sendError;
    }
  }
  async function stop() {
    // After a terminal reply the worker closes its side of the IPC channel.
    if (!terminalMessage && child.connected) child.disconnect();
    await exited;
    await messages.return?.();
  }
  async function waitForExit() {
    if (await exited !== 0) throw invalid('草稿文件进程未正常退出。');
  }

  const startup = setTimeout(() => child.kill(), 5000);
  try {
    await expect('ready');
    return { command, stop, waitForExit };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(startup);
  }
}
