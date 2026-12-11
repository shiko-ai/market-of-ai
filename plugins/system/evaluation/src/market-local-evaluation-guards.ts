import type { LocalEvaluationRun, LocalScenarioChoice } from './market-local-evaluation.js';

export function scenarioBaseKey(choice: LocalScenarioChoice): string {
  if (choice.source === 'local') return `local:${choice.slug}`;
  if (choice.source === 'private') return `private:${choice.privateScenarioId}:${choice.version}`;
  return `public:${choice.id}:${choice.version}:${choice.commit}`;
}

export function isHundredPointReadyRun(
  run: LocalEvaluationRun | null | undefined,
): run is LocalEvaluationRun & { report: NonNullable<LocalEvaluationRun['report']> } {
  return Boolean(run && run.state === 'ready' && run.report && (run.report.scoreScale as number) === 100);
}

export function selectComparableLocalRuns(
  visibleRun: LocalEvaluationRun | null | undefined,
  runs: readonly LocalEvaluationRun[],
): {
  exactComparableRun: LocalEvaluationRun | null;
  revisedQuestionPreviousRun: LocalEvaluationRun | null;
} {
  if (!isHundredPointReadyRun(visibleRun)) {
    return { exactComparableRun: null, revisedQuestionPreviousRun: null };
  }
  const baseKey = scenarioBaseKey(visibleRun.scenario);
  const sameQuestionRuns = runs.filter(
    r =>
      r.id !== visibleRun.id &&
      isHundredPointReadyRun(r) &&
      r.startedAt < visibleRun.startedAt &&
      scenarioBaseKey(r.scenario) === baseKey,
  );
  const exact =
    sameQuestionRuns.find(
      r =>
        (!visibleRun.scenarioContentSha256 && !r.scenarioContentSha256) ||
        r.scenarioContentSha256 === visibleRun.scenarioContentSha256,
    ) ?? null;
  const revised = !exact ? (sameQuestionRuns[0] ?? null) : null;
  return { exactComparableRun: exact, revisedQuestionPreviousRun: revised };
}

export function canPublishWithLocalEvaluationRun(
  visibleRun: LocalEvaluationRun | null | undefined,
  currentBlueprintSha256: string | null | undefined,
): boolean {
  return Boolean(
    isHundredPointReadyRun(visibleRun) &&
      currentBlueprintSha256 &&
      visibleRun.blueprintSha256 === currentBlueprintSha256,
  );
}
