import type { MarketPin } from "@shiko-ai/system-shared/browser";
import { normalizeScenarioRef, type ShellNavigatePayload } from "@vortex-of-ai/ai-law-contracts";

export type MarketFocus = Pick<ShellNavigatePayload, "pageId" | "tab" | "itemId" | "intentVersion" | "intentCommit" | "intentId" | "action" | "returnPageId" | "workspaceId" | "secretaryId" | "companionScenarioRef">;

export function marketHashFocus(hash: string): MarketFocus | null {
  if (!hash.startsWith("#embedded?")) return null;
  const params = new URLSearchParams(hash.slice("#embedded?".length));
  const raw = Object.fromEntries(params) as Record<string, unknown>;
  if (typeof raw.companionScenarioRef === "string") {
    try {
      raw.companionScenarioRef = normalizeScenarioRef(JSON.parse(raw.companionScenarioRef));
    } catch {
      delete raw.companionScenarioRef;
    }
  }
  return raw as MarketFocus;
}

const TRANSIENT_FOCUS_KEYS = ["tab", "action", "itemId", "intentId", "intentVersion", "intentCommit", "returnPageId", "workspaceId", "secretaryId", "companionScenarioRef"] as const;

export function clearConsumedHashFocus(hash: string): string {
  if (!hash.startsWith("#embedded?")) return hash;
  const params = new URLSearchParams(hash.slice("#embedded?".length));
  for (const key of TRANSIENT_FOCUS_KEYS) params.delete(key);
  return params.size ? `#embedded?${params}` : "";
}

export type MarketIntent =
  | { key: string; pin: MarketPin; returnPageId?: string }
  | { key: string; error: string; returnPageId?: string }
  | { key: null };

const MARKET_INTENT_PAGES = new Set(["market", "plugin-shiko-market"]);

export function readMarketIntent(focus: MarketFocus | null): MarketIntent | null {
  if (focus?.tab !== "market" || (focus.pageId && !MARKET_INTENT_PAGES.has(focus.pageId))) return null;
  const { itemId, intentVersion, intentCommit, intentId, returnPageId } = focus;
  if (!intentId && !itemId && !intentVersion && !intentCommit) return { key: null };
  const returnMeta = returnPageId ? { returnPageId } : {};
  const key = intentId || JSON.stringify([itemId, intentVersion, intentCommit]);
  if (!itemId || !intentVersion || !intentCommit) {
    const missing = [!itemId && "id", !intentVersion && "version", !intentCommit && "commit"].filter(Boolean);
    return { key, error: "安装链接缺少 " + missing.join("、") + "。", ...returnMeta };
  }
  if (!/^[0-9a-f]{40}$/i.test(intentCommit)) return { key, error: "安装链接的 commit 必须是 40 位 Git 提交。", ...returnMeta };
  return { key, pin: { id: itemId, version: intentVersion, commit: intentCommit.toLowerCase() }, ...returnMeta };
}
