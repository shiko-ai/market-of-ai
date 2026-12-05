import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { notFound } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString } from "./shared.js";

export type DaimonConversation = { key: string; kernelId: string; cwd: string; root: string; wire: string };

function absent(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}

export async function openDaimonFile(root: string, file: string) {
  try {
    if (!isPathWithin(root, file) || await realpath(file) !== file) return;
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if ((await fd.stat()).isFile()) return fd;
    await fd.close();
  } catch (error) {
    if (!absent(error)) throw error;
  }
}

export async function daimonConversations(profile: string, cwd?: string): Promise<DaimonConversation[]> {
  try {
    const root = join(await realpath(profile), "daimon", "runtime", "kimi-code", "home", "sessions");
    if (await realpath(root) !== root) return [];
    const workingDir = cwd && await realpath(cwd).catch(() => resolve(cwd));
    const result: DaimonConversation[] = [];
    for (const workspace of await readdir(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      const workspaceDir = join(root, workspace.name);
      for (const entry of await readdir(workspaceDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(workspaceDir, entry.name);
        const fd = await openDaimonFile(root, join(dir, "state.json"));
        if (!fd) continue;
        try {
          const state = asRecord(JSON.parse(await fd.readFile("utf8")));
          const custom = asRecord(state?.custom);
          const key = asString(custom?.conversationKey);
          const where = asString(state?.cwd);
          if (!key || !key.includes(":conversation:") || !where || !isAbsolute(where) || state?.id !== entry.name) continue;
          const canonical = await realpath(where).catch(() => resolve(where));
          if (workingDir && canonical !== workingDir) continue;
          checkNativeSessionId(key);
          const agent = checkNativeSessionId(asString(custom?.agentId) ?? "main");
          result.push({ key, kernelId: entry.name, cwd: canonical, root, wire: join(dir, "agents", agent, "wire.jsonl") });
        } catch (error) {
          if (!(error instanceof SyntaxError) && (error as { code?: string }).code !== "INVALID_ARGUMENT") throw error;
        } finally {
          await fd.close();
        }
      }
    }
    return result;
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}

export async function findDaimonConversation(profile: string, nativeId: string, cwd?: string): Promise<DaimonConversation> {
  const key = checkNativeSessionId(nativeId);
  const matches = (await daimonConversations(profile, cwd)).filter(item => item.key === key);
  if (matches.length !== 1) throw notFound("Kimi Daimon conversation is unavailable in this profile.");
  return matches[0];
}
