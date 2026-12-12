import { formatVortexError } from "@vortex-of-ai/ai-weaver-ui/react";

export function errorText(error: unknown): string {
  return formatVortexError(error);
}
