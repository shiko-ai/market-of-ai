import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  notFound, type HarnessEnvironmentSpec, type HarnessHistoryOptions, type HarnessHistoryResult,
  type HarnessListNativeSessionsOptions, type HarnessNativeSessionSummary,
} from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { type DaimonConversation } from "./daimon-store.js";
import { readDaimonWire } from "./daimon-wire.js";
import { asRecord, asString, kimiGatewayProfile, kimiIdentityProfile, KIMI_TARGET_ID, nativeKimiDir } from "./shared.js";

type SessionDir = {
  dir: string;
  root: string;
  nativeSessionId: string;
  state: Record<string, unknown>;
  cwd?: string;
  agent?: string;
  updatedAt?: string;
};

function sessionRoots(environment?: HarnessEnvironmentSpec) {
  const profile = kimiIdentityProfile(environment);
  const profiles = profile ? [profile, kimiGatewayProfile(profile)] : [nativeKimiDir()];
  return profiles.map(dir => resolve(dir, "sessions"));
}

async function stateAt(dir: string, root: string): Promise<SessionDir | undefined> {
  const file = join(dir, "state.json");
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile() || !isPathWithin(root, file)) return;
  let state: Record<string, unknown>;
  try { state = asRecord(JSON.parse(await readFile(file, "utf8"))) ?? {}; } catch { return; }
  const nativeSessionId = basename(dir);
  try { checkNativeSessionId(nativeSessionId); } catch { return; }
  const cwd = asString(state.workDir) ?? undefined;
  const agents = asRecord(state.agents);
  const agent = Object.entries(agents ?? {}).find(([, value]) => asString(asRecord(value)?.type) === "main")?.[0] ?? "main";
  return { dir, root, nativeSessionId, state, cwd, agent, updatedAt: asString(state.updatedAt) ?? undefined };
}

export async function listKimiCliSessions({
  environment, cwd, limit = 50,
}: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
  const rows = (await Promise.all(sessionRoots(environment).map(root => sessionsIn(root, cwd)))).flat();
  return rows.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, limit);
}

async function sessionsIn(root: string, cwd?: string) {
  const rows: Array<HarnessNativeSessionSummary & { updatedAt?: string }> = [];
  for (const workspace of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(root, workspace.name);
    for (const entry of await readdir(workspaceDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !entry.name.startsWith("session_")) continue;
      const session = await stateAt(join(workspaceDir, entry.name), root);
      if (!session) continue;
      if (cwd && (!session.cwd || !isPathWithin(cwd, session.cwd))) continue;
      rows.push({
        targetId: KIMI_TARGET_ID,
        nativeSessionId: session.nativeSessionId,
        title: asString(session.state.title) ?? undefined,
        cwd: session.cwd,
        createdAt: asString(session.state.createdAt) ?? undefined,
        updatedAt: session.updatedAt,
        sourceDir: session.dir,
      });
    }
  }
  return rows;
}

async function findSession(root: string, nativeSessionId: string): Promise<SessionDir | undefined> {
  const requested = checkNativeSessionId(nativeSessionId);
  const candidates = new Set([requested, requested.startsWith("session_") ? requested : `session_${requested}`]);
  const canonicalRoot = await realpath(root).catch(() => undefined);
  if (!canonicalRoot) return;
  for (const workspace of await readdir(canonicalRoot, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(canonicalRoot, workspace.name);
    for (const entry of await readdir(workspaceDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !candidates.has(entry.name)) continue;
      const info = await realpath(join(workspaceDir, entry.name)).catch(() => undefined);
      if (!info || !isPathWithin(canonicalRoot, info)) continue;
      const session = await stateAt(info, canonicalRoot);
      if (session) return session;
    }
  }
}

export async function findKimiCliWire(profile: string, nativeSessionId: string, cwd: string): Promise<string | undefined> {
  const session = await findSession(join(profile, "sessions"), nativeSessionId);
  if (!session || (session.cwd && resolve(session.cwd) !== resolve(cwd))) return;
  const agent = checkNativeSessionId(session.agent ?? "main");
  const wire = join(session.dir, "agents", agent, "wire.jsonl");
  const canonical = await realpath(wire).catch(() => undefined);
  return canonical === wire && isPathWithin(session.root, wire) ? wire : undefined;
}

export async function hasKimiGatewaySession(profile: string, nativeSessionId: string, cwd: string): Promise<boolean> {
  const session = await findSession(join(kimiGatewayProfile(profile), "sessions"), nativeSessionId);
  return Boolean(session && (!session.cwd || resolve(session.cwd) === resolve(cwd)));
}

export async function readKimiCliHistory(options: HarnessHistoryOptions & {
  environment?: HarnessEnvironmentSpec;
  nativeSessionId: string;
}): Promise<HarnessHistoryResult> {
  let session: SessionDir | undefined;
  for (const root of sessionRoots(options.environment)) {
    session = await findSession(root, options.nativeSessionId);
    if (session) break;
  }
  if (!session) throw notFound("Kimi session history is unavailable in this profile.");
  const conversation: DaimonConversation = {
    key: session.nativeSessionId,
    kernelId: session.nativeSessionId,
    cwd: session.cwd ?? options.environment?.configDir ?? process.cwd(),
    root: session.root,
    wire: join(session.dir, "agents", session.agent ?? "main", "wire.jsonl"),
  };
  const wire = await readDaimonWire(conversation);
  return pageHistory(wire?.turns.flatMap(turn => turn.messages) ?? [], options);
}
