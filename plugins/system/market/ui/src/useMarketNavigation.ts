import { useCallback, useEffect, useRef, useState } from "react";
import { useUiEvent } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import { marketHashFocus, readMarketIntent, type MarketFocus } from "./market-intent.js";
import type { MarketSelection } from "./components/MarketBrowsePanel.js";

export type MarketSelectionSource = "focus" | "user" | "refresh";

export function useMarketNavigation(openTab: () => void) {
  const [selection, setSelection] = useState<MarketSelection | null>(null);
  const seen = useRef(new Set<string>());
  const sequence = useRef(0);
  const busy = useRef(false);
  const deferred = useRef<MarketSelection | null>(null);
  const deferredRefresh = useRef<{ kind: "pin"; pin: MarketPin } | { kind: "clear" } | null>(null);

  const receive = useCallback((focus: MarketFocus | null) => {
    const intent = readMarketIntent(focus);
    if (!intent || (intent.key !== null && seen.current.has(intent.key))) return;
    openTab();
    if (intent.key === null) return;
    seen.current.add(intent.key);
    const next: MarketSelection = { ...intent, sequence: ++sequence.current, source: "focus" };
    if (busy.current) {
      deferred.current = next;
      deferredRefresh.current = null;
    } else {
      deferredRefresh.current = null;
      setSelection(next);
    }
  }, [openTab]);

  useUiEvent<MarketFocus>("shell.focus", receive);
  useEffect(() => {
    const fromHash = () => receive(marketHashFocus(window.location.hash));
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, [receive]);

  const onBusy = useCallback((value: boolean) => {
    busy.current = value;
    if (value) return;
    if (deferred.current) {
      setSelection(deferred.current);
      deferred.current = null;
      deferredRefresh.current = null;
      openTab();
      return;
    }
    if (deferredRefresh.current) {
      const pending = deferredRefresh.current;
      deferredRefresh.current = null;
      if (pending.kind === "clear") {
        setSelection(null);
      } else {
        setSelection({ pin: pending.pin, sequence: ++sequence.current, source: "refresh" });
      }
    }
  }, [openTab]);
  const onSelect = useCallback((pin: MarketPin, options?: { source?: "user" | "refresh" }) => {
    const source = options?.source ?? "user";
    if (busy.current) {
      if (source === "refresh" && !deferred.current) {
        deferredRefresh.current = { kind: "pin", pin };
      }
      return;
    }
    deferredRefresh.current = null;
    setSelection((prev) => ({
      pin,
      sequence: ++sequence.current,
      source,
      ...(prev && "pin" in prev && prev.pin.id === pin.id && prev.returnPageId ? { returnPageId: prev.returnPageId } : {}),
    }));
  }, []);
  const onClear = useCallback((options?: { source?: "user" | "refresh" }) => {
    const source = options?.source ?? "user";
    if (busy.current) {
      if (source === "refresh" && !deferred.current) {
        deferredRefresh.current = { kind: "clear" };
      }
      return;
    }
    deferredRefresh.current = null;
    setSelection(null);
  }, []);
  return { selection, onSelect, onClear, onBusy };
}
