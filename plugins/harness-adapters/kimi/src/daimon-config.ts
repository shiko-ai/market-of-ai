import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { failedPrecondition } from "@vortex-of-ai/ai-law-contracts";
import { writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString, daimonConfigPath } from "./shared.js";

type Config = Record<string, unknown>;

export async function readDaimonConfig(file: string): Promise<Config | null> {
  try {
    return asRecord(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function selectedModel(config: Config, alias?: string) {
  const model = asRecord(config.model);
  const name = alias ?? asString(model?.current);
  return name ? asRecord(asRecord(model?.models)?.[name]) : null;
}

export function daimonHasLogin(config: Config | null, env: Record<string, string>, alias?: string): boolean {
  if (!config) return false;
  const model = asRecord(config.model);
  const providerId = asString(selectedModel(config, alias)?.provider);
  const provider = providerId ? asRecord(asRecord(model?.providers)?.[providerId]) : null;
  if (!provider) return false;
  const ref = asString(provider.credential);
  const credential = ref ? asRecord(asRecord(config.credentials)?.[ref]) : null;
  const keyEnv = asString(provider.apiKeyEnv);
  return Boolean(asString(credential?.apiKey) || asString(credential?.accessToken) || asString(provider.apiKey)
    || (keyEnv && asString(env[keyEnv])) || (ref === "kimiCode" && asString(env.KIMI_CODE_API_KEY)));
}

export function daimonContextWindow(config: Config, nativeModel: string | undefined, alias?: string): number | undefined {
  if (!nativeModel) return;
  const preferred = selectedModel(config, alias);
  const models = Object.values(asRecord(asRecord(config.model)?.models) ?? {}).map(asRecord);
  const matches = preferred?.model === nativeModel ? [preferred] : models.filter(model => model?.model === nativeModel);
  const windows = new Set(matches.map(model => model?.maxContextSize));
  const [window] = windows;
  if (windows.size === 1 && typeof window === "number" && Number.isSafeInteger(window) && window > 0) return window;
}

async function profileDaimonDir(root: string): Promise<string> {
  if (!isAbsolute(root)) throw failedPrecondition("Kimi Daimon requires an absolute profile directory.");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = join(await realpath(root), "daimon");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realpath(dir) !== dir) throw failedPrecondition("Kimi Daimon configuration is outside its profile.");
  return dir;
}

function isolatedConfig(source: Config, dir: string, cwd: string): Config {
  const model = asRecord(source.model);
  const refs = new Set(Object.values(asRecord(model?.providers) ?? {}).map(value => asString(asRecord(value)?.credential)));
  const credentials = Object.fromEntries(Object.entries(asRecord(source.credentials) ?? {}).filter(([name]) => refs.has(name)));
  const systemTools = asRecord(source.runtime)?.systemTools;
  return {
    model,
    credentials,
    runtime: { agentKernel: "kimi-code", ...(systemTools !== undefined && { systemTools }) },
    control: { enabled: false },
    agents: {
      default: "main",
      defaults: { agentFile: join(dir, "runtime", "kimi-code", "config.toml") },
      entries: { main: { workDir: cwd, agentDir: join(dir, "agents", "main", "agent"), sessionNamespace: "daimon" } },
    },
  };
}

export async function shareDaimonLogin(sourceRoot: string, profileRoot: string): Promise<void> {
  const source = await readDaimonConfig(daimonConfigPath(sourceRoot));
  if (!source || !asRecord(source.model)) {
    throw failedPrecondition("Configure or log in with the selected Kimi Desktop before sharing credentials.", {
      code: "LOGIN_REQUIRED",
      engineName: "Kimi",
      shareLogin: true,
    });
  }
  const dir = await profileDaimonDir(profileRoot);
  if (await realpath(daimonConfigPath(sourceRoot)) === join(dir, "config.json")) return;
  await writeJsonAtomic(join(dir, "config.json"), isolatedConfig(source, dir, join(dir, "agents", "main", "workspace")));
}

export async function daimonRunConfig(source: Config, environment: Record<string, string>, cwd: string): Promise<string> {
  const dir = await profileDaimonDir(environment.KIMI_SHARE_DIR);
  const file = join(dir, `config.shiko-${randomUUID()}.json`);
  await writeJsonAtomic(file, isolatedConfig(source, dir, cwd));
  return file;
}
