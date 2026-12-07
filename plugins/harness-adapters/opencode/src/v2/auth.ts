import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  failedPrecondition, invalidArgument, unavailable,
  type HarnessAuthStartOptions, type HarnessEnvironmentSpec, type HarnessInstallation, type HarnessLoginShareOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, runProcess, KeyedSerialQueue } from "@vortex-of-ai/ai-tide-core";
import { isolatedAuthDirectory, syncNativeExtensionLinks } from "@vortex-of-ai/ai-tide-core/adapter";
import { openCodeConfigDir } from "../native.js";
import { asRecord, asString, openCodeEnv } from "../shared.js";
import { nativeOpenCodeEnv } from "./location.js";

const queues = new KeyedSerialQueue();
const maxAuthBytes = 8 * 1024 * 1024;

interface Credential {
  id: string;
  integrationID: string;
  active: boolean;
}

async function auth(entryPath: string, env: Record<string, string>, command: string[], stdin?: string) {
  const result = await runProcess(entryPath, ["auth", ...command, "--standalone"], {
    env, cwd: homedir(), stdin, timeoutMs: 12_000, maxOutputBytes: maxAuthBytes,
  });
  if (result.code !== 0 || result.stdoutTruncated) throw unavailable(`OpenCode auth ${command[0]} failed.`);
  return result.stdout;
}

function jsonArray(output: string): unknown[] {
  try {
    const rows: unknown = JSON.parse(output);
    if (Array.isArray(rows)) return rows;
  } catch { /* Avoid including credential output in an error. */ }
  throw unavailable("OpenCode returned an invalid authentication response.");
}

function credentialList(output: string): Credential[] {
  return jsonArray(output).map(row => {
    const item = asRecord(row);
    const id = asString(item?.id), integrationID = asString(item?.integrationID);
    if (!id || !integrationID || id.startsWith("-") || integrationID.startsWith("-") || typeof item?.active !== "boolean")
      throw unavailable("OpenCode returned an invalid credential record.");
    return { id, integrationID, active: item.active };
  });
}

function authEnvironment(environment: HarnessEnvironmentSpec) {
  const env = openCodeEnv(environment);
  delete env.OPENCODE_DB;
  return env;
}

export async function openCodeV2LoginStatus(entryPath: string, environment: HarnessEnvironmentSpec) {
  try {
    const rows = jsonArray(await auth(entryPath, authEnvironment(environment), ["list", "--format", "json"]));
    const connections = rows.flatMap(row => {
      const values = asRecord(row)?.connections;
      if (!Array.isArray(values)) throw unavailable("OpenCode returned an invalid integration.");
      return values;
    });
    return { state: connections.some(connection => asRecord(connection)?.type === "credential") ? "logged-in" as const : "logged-out" as const };
  } catch {
    return { state: "unknown" as const };
  }
}

async function optionalStat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function isolatedData(environment: HarnessEnvironmentSpec, nativeData = nativeOpenCodeEnv().XDG_DATA_HOME ?? join(homedir(), ".local", "share")) {
  const data = await isolatedAuthDirectory(environment.dataDir, nativeData);
  const directory = join(data, "opencode");
  const info = await optionalStat(directory);
  const stores = await Promise.all(["opencode.db", "opencode.db-wal", "opencode.db-shm"]
    .map(name => optionalStat(join(directory, name))));
  if ((info && !info.isDirectory()) || stores.some(store => store && (!store.isFile() || store.nlink > 1))) {
    throw failedPrecondition("OpenCode credentials require an independent profile database.");
  }
  return data;
}

export async function startOpenCodeV2Auth({ environment }: HarnessAuthStartOptions) {
  await isolatedData(environment);
  return { flowId: randomUUID(), kind: "terminal" as const, terminalArgs: ["auth", "login", "--standalone"] };
}

export async function logoutOpenCodeV2(installation: HarnessInstallation, environment: HarnessEnvironmentSpec) {
  const data = await isolatedData(environment);
  const env = authEnvironment({ ...environment, dataDir: data });
  return queues.run(await realpath(data), async () => {
    const credentials = credentialList(await auth(installation.entryPath, env, ["export"]));
    for (const { id, integrationID } of credentials) await auth(installation.entryPath, env, ["logout", integrationID, id]);
    return { loggedOut: true };
  });
}

export async function shareOpenCodeV2Login({ nativeDir, harnessDir, identityProfileDir, nativeExtensions }: HarnessLoginShareOptions, installation: HarnessInstallation) {
  if (!isAbsolute(nativeDir) || !isAbsolute(harnessDir) || (identityProfileDir && !isAbsolute(identityProfileDir)))
    throw invalidArgument("Login paths must be absolute.");
  if (identityProfileDir === harnessDir) return;
  if (!identityProfileDir) {
    await syncNativeExtensionLinks(openCodeConfigDir(), harnessDir, ["opencode.json", "opencode.jsonc", "plugins", "agents", "commands", "skills"],
      nativeExtensions !== false, ["config", "opencode"]);
  }
  const targetData = await ensureDir(join(harnessDir, "data"));
  await isolatedData({ dataDir: targetData }, dirname(nativeDir));
  const sourceEnv = identityProfileDir
    ? authEnvironment({ homeDir: homedir(), dataDir: join(identityProfileDir, "data"),
        configDir: join(identityProfileDir, "config"), stateDir: join(identityProfileDir, "state"),
        cacheDir: join(identityProfileDir, "cache"), tempDir: join(identityProfileDir, "tmp") })
    : { ...nativeOpenCodeEnv(), XDG_DATA_HOME: dirname(nativeDir) };
  const targetEnv = authEnvironment({ homeDir: homedir(), dataDir: targetData,
    configDir: join(harnessDir, "config"), stateDir: join(harnessDir, "state"),
    cacheDir: join(harnessDir, "cache"), tempDir: join(harnessDir, "tmp") });
  await queues.run(await realpath(targetData), async () => {
    const entry = installation.entryPath;
    const source = await auth(entry, sourceEnv, ["export"]);
    const credentials = credentialList(source);
    if (!credentials.length) {
      if (!identityProfileDir && await openCodeV2LoginStatus(entry, { env: targetEnv }).then(status => status.state === "logged-in")) return;
      throw failedPrecondition(identityProfileDir ? "Log in with the isolated OpenCode identity." : "Log in with the CLI before sharing credentials.", {
        code: "LOGIN_REQUIRED", ...(identityProfileDir ? { loginMode: "identity" } : {}),
      });
    }
    await auth(entry, targetEnv, ["import"], source);
    if (identityProfileDir) {
      const selected = new Map(credentialList(await auth(entry, targetEnv, ["export"]))
        .filter(credential => credential.active).map(credential => [credential.integrationID, credential.id]));
      for (const { id, integrationID, active } of credentials) {
        if (active && selected.get(integrationID) !== id) await auth(entry, targetEnv, ["switch", integrationID, id]);
      }
    }
  });
}
