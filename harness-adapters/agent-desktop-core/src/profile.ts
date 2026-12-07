import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { failedPrecondition } from "@vortex-of-ai/ai-law-contracts";
import type { DesktopAppProfile } from "./index.js";

export interface DesktopProfileOverride {
  appPaths?: string[];
  processNames?: string[];
  bundleIds?: string[];
  appNames?: string[];
  nativeDir?: string;
  submitKey?: "return" | "cmd-enter";
  allowSingleWindowFallback?: boolean;
  restoreFocus?: boolean;
  windowMatch?: "contains" | "exact" | "regex";
  windowPattern?: string;
  promptPreamble?: string;
  submitDelayMs?: number;
  mcpConfigPaths?: string[];
}

function strings(value: unknown) {
  return Array.isArray(value) && value.length && value.every((entry) => typeof entry === "string" && entry.trim())
    ? value.map((entry) => entry.trim()) : undefined;
}

function validate(raw: unknown): DesktopProfileOverride {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw failedPrecondition("agent-desktop profile must be a JSON object.");
  const row = raw as Record<string, unknown>;
  const override: DesktopProfileOverride = {};
  for (const key of ["appPaths", "processNames", "bundleIds", "appNames"] as const) {
    const value = strings(row[key]);
    if (value) override[key] = value;
    else if (row[key] !== undefined) throw failedPrecondition(`Invalid agent-desktop ${key}.`);
  }
  if (row.mcpConfigPaths !== undefined) {
    const value = strings(row.mcpConfigPaths);
    if (!value) throw failedPrecondition("Invalid agent-desktop mcpConfigPaths.");
    override.mcpConfigPaths = value;
  }
  if (typeof row.nativeDir === "string" && row.nativeDir.trim()) override.nativeDir = row.nativeDir.trim();
  if (row.submitKey === "return" || row.submitKey === "cmd-enter") override.submitKey = row.submitKey;
  else if (row.submitKey !== undefined) throw failedPrecondition("Invalid agent-desktop submitKey.");
  for (const key of ["allowSingleWindowFallback", "restoreFocus"] as const) {
    if (typeof row[key] === "boolean") override[key] = row[key];
    else if (row[key] !== undefined) throw failedPrecondition(`Invalid agent-desktop ${key}.`);
  }
  if (row.windowMatch === "contains" || row.windowMatch === "exact" || row.windowMatch === "regex") {
    override.windowMatch = row.windowMatch;
  } else if (row.windowMatch !== undefined) throw failedPrecondition("Invalid agent-desktop windowMatch.");
  for (const key of ["windowPattern", "promptPreamble"] as const) {
    if (typeof row[key] === "string") override[key] = row[key];
    else if (row[key] !== undefined) throw failedPrecondition(`Invalid agent-desktop ${key}.`);
  }
  if (row.submitDelayMs !== undefined) {
    const value = row.submitDelayMs;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 10_000)
      throw failedPrecondition("Invalid agent-desktop submitDelayMs.");
    override.submitDelayMs = Math.round(value);
  }
  return override;
}

export async function loadDesktopProfile(defaults: DesktopAppProfile): Promise<DesktopAppProfile> {
  const home = process.env.SHIKO_HOME?.trim() || join(homedir(), ".shiko");
  const file = join(home, "agent-desktop", `${defaults.targetId}.json`);
  const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!raw) return defaults;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw failedPrecondition(`agent-desktop profile is not valid JSON: ${file}`); }
  const override = validate(parsed);
  return {
    ...defaults,
    ...override,
    appPaths: override.appPaths ?? defaults.appPaths,
    processNames: override.processNames ?? defaults.processNames,
    appNames: override.appNames ?? defaults.appNames,
  };
}
