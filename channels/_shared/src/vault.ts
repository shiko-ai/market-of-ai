import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_CHANNEL_ACCOUNT_ID, failedPrecondition, type PluginContext } from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue, shikoIdSchema } from "@vortex-of-ai/ai-tide-core";

const VAULT = { pluginId: "vortex.core" };

export function accountVaultKey(accountId: string, key: string) {
  return shikoIdSchema.parse(accountId) + ":" + key;
}

export class ChannelVault {
  private readonly queue = new SerialQueue();
  private readonly migrated = new Set<string>();

  constructor(private readonly context: Pick<PluginContext, "pluginId" | "host">, private readonly accountId: string) {}

  private path(key: string) { return "plugins/" + this.context.pluginId + "/" + key; }

  private invoke<T>(method: string, params: Record<string, unknown>) {
    return this.context.host.callCapability<T>("shiko.core", method, params, VAULT);
  }

  private status(keys: string[]) {
    return this.invoke<{ key: string; configured: boolean }[]>("secrets.status", { keys });
  }

  async hasLegacy(names: readonly string[]) {
    return (await this.status(names.map(name => this.path(name)))).some(({ configured }) => configured);
  }

  private async migrate(name: string, key: string) {
    if (this.accountId !== DEFAULT_CHANNEL_ACCOUNT_ID || this.migrated.has(name)) return;
    const legacy = this.path(name);
    const [source, destination] = await this.status([legacy, key]);
    if (source?.configured) {
      const value = await this.invoke<string>("secrets.readOwn", { key: legacy });
      if (!destination?.configured) await this.invoke("secrets.set", { key, value });
      if (!destination?.configured || value === await this.invoke<string>("secrets.readOwn", { key })) {
        await this.invoke("secrets.delete", { key: legacy });
      }
    }
    this.migrated.add(name);
  }

  private use<T>(name: string, work: (key: string) => Promise<T>) {
    return this.queue.run(async () => {
      const key = this.path(accountVaultKey(this.accountId, name));
      await this.migrate(name, key);
      return work(key);
    });
  }

  configured(name: string) {
    return this.use(name, async key => (await this.status([key]))[0]?.configured ?? false);
  }

  read(name: string) { return this.use(name, key => this.invoke<string>("secrets.readOwn", { key })); }

  set(name: string, value: string) {
    return this.use(name, key => this.invoke("secrets.set", { key, value }));
  }

  delete(name: string) {
    return this.queue.run(async () => {
      await this.invoke("secrets.delete", { key: this.path(accountVaultKey(this.accountId, name)) });
      if (this.accountId === DEFAULT_CHANNEL_ACCOUNT_ID) await this.invoke("secrets.delete", { key: this.path(name) });
      this.migrated.add(name);
    });
  }
}

export function statePathInfo(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function migrateLegacyState(dataDir: string, accountDir: string, names: readonly string[]) {
  for (const name of names) {
    const source = join(dataDir, name), destination = join(accountDir, name), info = await statePathInfo(source);
    if (!info || await statePathInfo(destination)) continue;
    if (!info.isFile() && !info.isDirectory()) throw failedPrecondition("Invalid local channel authentication state.");
    await mkdir(accountDir, { recursive: true, mode: 0o700 });
    await rename(source, destination);
  }
}

export async function clearState(dataDir: string, accountDir: string, legacy: readonly string[]) {
  await Promise.all([accountDir, ...legacy.map(name => join(dataDir, name))]
    .map(path => rm(path, { recursive: true, force: true })));
}
