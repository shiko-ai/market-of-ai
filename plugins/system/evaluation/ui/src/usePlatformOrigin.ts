import { useEffect, useState } from "react";
import { useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";

export const DEFAULT_PLATFORM_ORIGIN = "https://hikoohq.com";

export function normalizePlatformOrigin(raw?: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_PLATFORM_ORIGIN;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
  } catch {
    // Fall back to default origin.
  }
  return DEFAULT_PLATFORM_ORIGIN;
}

export function usePlatformOrigin(active = true): string {
  const bridge = useUiBridge();
  const [origin, setOrigin] = useState(DEFAULT_PLATFORM_ORIGIN);

  useEffect(() => {
    if (!bridge || !active) return;
    let alive = true;
    void bridge
      .invoke<{ origin?: string }>("evaluation.account", {})
      .then((res) => {
        if (alive) setOrigin(normalizePlatformOrigin(res?.origin));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge, active]);

  return origin;
}
