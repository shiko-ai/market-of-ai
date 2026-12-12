import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { evaluationStateDir } from '@vortex-of-ai/ai-scroll-spec';
import { z } from '@vortex-of-ai/ai-tide-core';
import type { AssessmentRpc } from './market-secretary-execute.js';

export const participantWorkerSocket = (home: string) =>
  join(tmpdir(), 'shiko-eval-' + createHash('sha256').update(home).digest('hex').slice(0, 16) + '.sock');
export const participantWorkerDescriptor = (home: string) => join(evaluationStateDir(home), 'participant-worker.json');

export async function engineeringParticipantHost(home: string, directory: string, core: AssessmentRpc, runtime: AssessmentRpc) {
  let descriptor: string;
  try { descriptor = await readFile(participantWorkerDescriptor(home), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { core, runtime };
    throw error;
  }
  const { token, subjects } = z.strictObject({ token: z.string().regex(/^[0-9a-f]{64}$/), subjects: z.array(z.string()).nonempty() }).parse(JSON.parse(descriptor));
  const id = z.uuid().parse(basename(directory));
  if (directory !== join(evaluationStateDir(home), 'engineering-runs', id)) throw Error('工程成员工作区归属不符。');
  const { run } = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8')) as { run: { id: string; pin: { id: string } } };
  if (run.id !== id) throw Error('工程成员场次归属不符。');
  if (!subjects.includes(run.pin.id)) return { core, runtime };
  const invoke: AssessmentRpc = <T>(method: string, params: Record<string, unknown>) => new Promise<T>((resolve, reject) => {
    const req = request({ socketPath: participantWorkerSocket(home), path: '/member/' + id, method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8_000_000) res.destroy(Error('本机成员会话响应过大。'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString()) as { value: T; error?: string };
          if (res.statusCode !== 200 || data.error) throw Error(data.error || '本机成员会话失败。');
          resolve(data.value);
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ method, params }));
  });
  return { core: invoke, runtime: invoke };
}
