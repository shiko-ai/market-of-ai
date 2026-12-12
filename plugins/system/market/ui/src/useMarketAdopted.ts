import { useCallback, useEffect, useRef, useState } from "react";
import { useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketAdoptedView } from "@shiko-ai/system-shared/browser";
import { errorText } from "./identity-model.js";

const empty: MarketAdoptedView = { copies: [] };

export function useMarketAdopted() {
  const bridge = useUiBridge();
  const [view, setView] = useState(empty);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const reload = useCallback(async (refresh: boolean) => {
    if (!bridge) return;
    const current = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const next = await bridge.invoke<MarketAdoptedView>("market.adopted.list", { refresh });
      if (current === sequence.current) setView(next);
    } catch (failure) {
      if (current === sequence.current) setError(errorText(failure));
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void reload(true);
    return () => { sequence.current++; };
  }, [reload]);
  return { ...view, error, loading, reload };
}
