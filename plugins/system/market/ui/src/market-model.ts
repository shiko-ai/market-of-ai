import { tr } from "@vortex-of-ai/ai-weaver-ui";

export { filterMarketItems, marketFilters, marketPin, marketTypeLabels } from "@vortex-of-ai/ai-weaver-ui/react";

export function assertAdoptedBase(expected: { version: string; commit: string } | undefined, base?: { version: string; commit: string }) {
  if (expected && (expected.version !== base?.version || expected.commit !== base.commit)) {
    throw new Error(tr("path.err.ADOPTED_BASE_CHANGED", "采用记录已变化，请返回已采用列表，刷新后重新选择副本。"));
  }
}
