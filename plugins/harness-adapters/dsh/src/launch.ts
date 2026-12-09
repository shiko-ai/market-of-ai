import { randomUUID } from "node:crypto";
import { lstat, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  failedPrecondition, isSecretRef, notSupported,
  type HarnessLaunchPlan, type HarnessSessionOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, findPathExecutables } from "@vortex-of-ai/ai-tide-core";
import { gatewayBaseUrl } from "@vortex-of-ai/ai-tide-core/adapter";
import { dshEnv, dshExtraDirs, MODEL_KEY_ENV } from "./shared.js";

const DSH_PROTOCOLS = {
  "openai-chat": "openai-completions",
  "openai-responses": "openai-responses",
  "anthropic-messages": "anthropic-messages",
} as const;

export type DshAcpMcpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface PreparedDshLaunch {
  plan: HarnessLaunchPlan;
  mcpServers: DshAcpMcpServer[];
  targetModel?: { provider?: string; model: string };
  cleanup(): Promise<void>;
}

export function resolveDshTargetModel(options: HarnessSessionOptions): { provider?: string; model: string } | undefined {
  const endpoint = options.modelEndpoint;
  if (endpoint) {
    const provider = endpoint.providerId?.trim() || "vortex-gateway";
    const model = options.model ?? endpoint.defaultModelId ?? endpoint.models?.[0]?.id;
    return model ? { provider, model } : undefined;
  }
  const raw = options.model?.trim();
  if (!raw) return undefined;
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  }
  return { model: raw };
}

export function buildDshPatchEntries(
  options: HarnessSessionOptions,
  env: Record<string, string>,
): Record<string, unknown>[] {
  const patches: Record<string, unknown>[] = [];
  const endpoint = options.modelEndpoint;
  const targetModel = resolveDshTargetModel(options);

  if (endpoint) {
    const providerId = endpoint.providerId?.trim() || "vortex-gateway";
    const modelIds = new Set<string>(endpoint.models?.map((m) => m.id) ?? []);
    if (targetModel?.model) modelIds.add(targetModel.model);
    patches.push({
      op: "patch",
      id: "llm-pi-ai",
      config: {
        providers: {
          [providerId]: {
            displayName: providerId,
            api: DSH_PROTOCOLS[endpoint.protocol ?? "openai-chat"],
            baseURL: gatewayBaseUrl(endpoint.baseUrl, endpoint.protocol !== "anthropic-messages"),
            apiKeyEnv: MODEL_KEY_ENV,
            models: [...modelIds].map((id) => ({ id, name: id })),
          },
        },
      },
    });
    env[MODEL_KEY_ENV] = endpoint.apiKey;
  }

  if (targetModel) {
    patches.push({
      op: "patch",
      id: "agent-default-model",
      config: {
        ...(targetModel.provider ? { provider: targetModel.provider } : {}),
        model: targetModel.model,
      },
    });
  }

  if (options.systemPrompt) {
    patches.push({
      op: "patch",
      id: "system-prompt",
      config: {
        personaPrefix: options.systemPrompt,
      },
    });
  }

  if (options.skills?.length) {
    const customSkillDirs = [...new Set(options.skills.map((skill) => resolve(skill.dirPath)))];
    patches.push({
      op: "patch",
      id: "skill-filesystem",
      config: { customSkillDirs },
    });
  }

  return patches;
}

export async function buildDshMcpServers(
  options: HarnessSessionOptions,
  env: Record<string, string>,
): Promise<DshAcpMcpServer[]> {
  if (!options.mcpServers?.length) return [];
  const result: DshAcpMcpServer[] = [];
  for (const server of options.mcpServers) {
    if (server.transport === "stdio") {
      let command = server.command;
      if (!isAbsolute(command)) {
        const found = (await findPathExecutables([command], { env, extraDirs: dshExtraDirs() }))[0];
        if (!found) {
          throw failedPrecondition(`Could not resolve absolute path for MCP command "${command}" on server "${server.name}".`);
        }
        command = found;
      }
      const envEntries: Array<{ name: string; value: string }> = [];
      for (const [name, value] of Object.entries(server.env ?? {})) {
        if (isSecretRef(value)) {
          throw failedPrecondition(`Unresolved SecretRef "${name}" on dsh MCP server "${server.name}".`);
        }
        envEntries.push({ name, value });
      }
      result.push({
        name: server.name,
        command,
        args: server.args ?? [],
        env: envEntries,
      });
    } else if (server.transport === "http") {
      const headers: Array<{ name: string; value: string }> = [];
      for (const [name, value] of Object.entries(server.headers ?? {})) {
        if (isSecretRef(value)) {
          throw failedPrecondition(`Unresolved SecretRef header "${name}" on dsh MCP server "${server.name}".`);
        }
        headers.push({ name, value });
      }
      result.push({
        type: "http",
        name: server.name,
        url: server.url,
        headers,
      });
    } else if (server.transport === "sse") {
      throw notSupported(`DeepSeek Harness (dsh) does not support SSE MCP server "${server.name}".`);
    }
  }
  return result;
}

export async function prepareDshLaunch(
  options: HarnessSessionOptions,
  materializePatch = true,
): Promise<PreparedDshLaunch> {
  const environment = options.environment;
  for (const dir of new Set([
    environment?.homeDir,
    environment?.configDir,
    environment?.dataDir,
    environment?.stateDir,
    environment?.cacheDir,
    environment?.tempDir,
  ])) {
    if (dir) await ensureDir(dir);
  }

  const restricted = Boolean(options.assessmentWorkspace || options.omitTools);
  const requestedMode = restricted ? undefined : options.permissionMode;
  if (requestedMode && requestedMode !== "inherit" && requestedMode !== "full-access") {
    throw failedPrecondition(`DeepSeek Harness (dsh) does not support identity permission mode "${requestedMode}".`);
  }
  const env = dshEnv(environment, requestedMode, restricted);
  const patches = buildDshPatchEntries(options, env);
  const mcpServers = await buildDshMcpServers(options, env);
  const args = ["--profile", "acp"];

  let patchFile: string | undefined;
  if (patches.length > 0 && materializePatch) {
    const managed = env.SHIKO_SANDBOX_TMP_ROOT;
    if (managed && (!env.TMPDIR || !(await lstat(managed)).isDirectory() || await realpath(managed) !== managed ||
        await realpath(env.TMPDIR) !== managed))
      throw failedPrecondition("DSh patch files require the workspace temporary directory.");
    const tempRoot = managed ?? await ensureDir(env.TMPDIR ?? tmpdir());
    patchFile = join(tempRoot, `shiko-dsh-patch-${randomUUID()}.json`);
    await writeFile(patchFile, JSON.stringify(patches, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    args.push("--patch", patchFile);
  }

  const cleanup = async () => {
    if (patchFile) {
      await rm(patchFile, { force: true }).catch(() => undefined);
      patchFile = undefined;
    }
  };

  const command = resolve(options.entryPath);
  const { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
  return {
    plan: { command: launcher ?? command, args: launcher ? [command, ...args] : args, cwd: resolve(options.cwd), env: childEnv },
    mcpServers,
    targetModel: resolveDshTargetModel(options),
    cleanup,
  };
}
