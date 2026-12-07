import { createReadStream } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";
import { readDotEnv, readJsonObject } from "./location.js";
import { nativeQwenHome, qwenEnv } from "./shared.js";

function usesHomeDirectory(value: string): boolean {
  return value === "~" || value.startsWith("~/") || value.startsWith("~\\");
}

function resolveQwenPath(value: string, cwd: string, home: string): string {
  if (usesHomeDirectory(value)) {
    return join(home, ...value.slice(2).split(/[/\\]+/));
  }
  return resolve(cwd, value);
}

/** Qwen stores a relative runtimeOutputDir under each project's cwd. Its local usage
 * journal records the original project paths even when the transcripts live outside QWEN_HOME. */
async function relativeRuntimeRoots(config: string, setting: string, requested?: string): Promise<Set<string>> {
  const candidates = new Set<string>();
  const stream = createReadStream(join(config, "usage_record.jsonl"), { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let project: unknown;
      try { project = JSON.parse(line)?.project; } catch { continue; }
      if (typeof project === "string" && isAbsolute(project) && (!requested || isPathWithin(requested, project))) {
        candidates.add(resolve(project, setting));
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
  const roots = new Set<string>();
  for (const dir of candidates) {
    if ((await stat(join(dir, "projects")).catch(() => undefined))?.isDirectory()) roots.add(dir);
  }
  return roots;
}

export async function qwenArchiveRoots(
  environment: HarnessEnvironmentSpec | undefined, cwd: string, requested?: string, options?: { currentOnly?: boolean },
): Promise<string[]> {
  const env = qwenEnv(environment);
  const home = env.HOME || homedir();
  const config = resolveQwenPath(env.QWEN_HOME || nativeQwenHome(), cwd, home);
  let setting = env.QWEN_RUNTIME_DIR?.trim();
  if (!setting) {
    const [settings, dotEnv] = await Promise.all([readJsonObject(join(config, "settings.json")), readDotEnv(join(config, ".env"))]);
    const settingsEnv = settings?.env as Record<string, unknown> | undefined;
    const advanced = settings?.advanced as Record<string, unknown> | undefined;
    const value = dotEnv.QWEN_RUNTIME_DIR || settingsEnv?.QWEN_RUNTIME_DIR || advanced?.runtimeOutputDir;
    if (typeof value === "string") setting = value.trim();
  }
  const current = setting ? resolveQwenPath(setting, cwd, home) : config;
  if (options?.currentOnly) return [current];
  const roots = new Set([current]);
  if (setting && !isAbsolute(setting) && !usesHomeDirectory(setting)) {
    for (const dir of await relativeRuntimeRoots(config, setting, requested)) roots.add(dir);
  }
  if (environment?.configDir || environment?.dataDir) return [...roots];
  const legacy = join(config, "run");
  if (!env.QWEN_RUNTIME_DIR && !roots.has(legacy) && (await stat(join(legacy, "projects")).catch(() => undefined))?.isDirectory()) {
    roots.add(legacy);
  }
  return [...roots];
}

async function readFirstJsonlCwd(path: string): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const cwd: unknown = JSON.parse(line).cwd;
      return typeof cwd === "string" && isAbsolute(cwd) ? resolve(cwd) : undefined;
    }
  } catch {
    // The CLI can remove a session or still be writing its first record.
  } finally {
    lines.close();
    stream.destroy();
  }
  return undefined;
}

async function projectChatDirs(root: string): Promise<string[]> {
  const projects = join(root, "projects");
  const entries = await readdir(projects, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory()).map(entry => join(projects, entry.name, "chats"));
}

export async function findQwenTranscriptFile(environment: HarnessEnvironmentSpec | undefined, cwd: string, nativeSessionId: string): Promise<string | null> {
  const name = checkNativeSessionId(nativeSessionId) + ".jsonl";
  for (const root of await qwenArchiveRoots(environment, cwd, undefined, { currentOnly: true })) {
    for (const dir of await projectChatDirs(root)) {
      const file = join(dir, name);
      if ((await lstat(file).catch(() => undefined))?.isFile()) return file;
    }
  }
  return null;
}

export async function discoverQwenProjectCwds(
  root: string,
  filterRoot?: string,
  options?: { includeFilterRoot?: boolean },
): Promise<string[]> {
  const requested = filterRoot && resolve(filterRoot);
  const includeFilterRoot = options?.includeFilterRoot !== false;
  const cwds = new Set<string>(requested && includeFilterRoot ? [requested] : []);
  for (const dir of await projectChatDirs(root)) {
    const files = await readdir(dir).catch(() => []);
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const cwd = await readFirstJsonlCwd(join(dir, file));
      if (!cwd) continue;
      if (!requested || isPathWithin(requested, cwd)) cwds.add(cwd);
      break;
    }
  }
  return [...cwds];
}

export async function locateQwenArchive(environment: HarnessEnvironmentSpec | undefined, cwd: string | undefined, id: string) {
  const name = checkNativeSessionId(id) + ".jsonl";
  const roots = await qwenArchiveRoots(environment, cwd ?? homedir());
  if (roots.length === 1 && cwd) return undefined;
  for (const root of roots) {
    for (const dir of await projectChatDirs(root)) {
      const file = join(dir, name);
      if (!(await stat(file).catch(() => undefined))?.isFile()) continue;
      const project = await readFirstJsonlCwd(file);
      if (project) return { root, cwd: project };
    }
  }
  return undefined;
}
