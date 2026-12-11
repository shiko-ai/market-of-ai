import { access, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  evaluationLocalScenariosDir,
  evaluationRunsDir,
  evaluationStateDir,
  marketStateDir,
} from '@vortex-of-ai/ai-scroll-spec';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * One-time idempotent migration from legacy `~/.shiko/market/*` evaluation paths
 * to the dedicated `~/.shiko/evaluation/*` namespace owned by `shiko.evaluation`.
 */
export async function migrateLegacyEvaluationState(home: string): Promise<void> {
  const legacyRoot = marketStateDir(home);
  const evalRoot = evaluationStateDir(home);
  const pairs: ReadonlyArray<[string, string]> = [
    [join(legacyRoot, 'local-evaluation-runs'), evaluationRunsDir(home)],
    [join(legacyRoot, 'local-scenarios'), evaluationLocalScenariosDir(home)],
    [join(legacyRoot, 'evaluation-runs'), join(evalRoot, 'secretary-runs')],
    [join(legacyRoot, 'engineering-evaluations'), join(evalRoot, 'engineering-runs')],
    [join(legacyRoot, 'participant-worker.json'), join(evalRoot, 'participant-worker.json')],
  ];
  let ensuredDir = false;
  for (const [from, to] of pairs) {
    if (!(await exists(from)) || (await exists(to))) continue;
    if (!ensuredDir) {
      await mkdir(evalRoot, { recursive: true, mode: 0o700 });
      ensuredDir = true;
    }
    await rename(from, to).catch(() => undefined);
  }
}
