import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { failedPrecondition, isVortexError, type PluginContext } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile, SerialQueue, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { AUTH_KEY_SECRET_NAME, CORE_VAULT_PLUGIN_ID, VAULT_CAPABILITY } from "./contract.js";

export const AUTH_RELINK_NOTICE = "本机 WhatsApp 认证状态不可用，请重新关联设备。";

interface Credentials {
  registered?: boolean;
  account?: unknown;
  me?: { id: string };
}

interface Ciphertext {
  iv: string;
  tag: string;
  data: string;
}

function seal(key: Buffer, name: string, value: unknown): Ciphertext {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(name));
  const encoded = JSON.stringify(value, function (property: string, item: unknown) {
    const original = this[property];
    return original instanceof Uint8Array
      ? { type: "Buffer", data: Buffer.from(original).toString("base64") }
      : item;
  });
  const data = Buffer.concat([cipher.update(encoded, "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function unseal<T>(key: Buffer, name: string, encrypted: Ciphertext): T {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "base64"));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(Buffer.from(encrypted.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(encrypted.data, "base64")), decipher.final()]);
  return JSON.parse(plain.toString("utf8"), (_, value) =>
    value?.type === "Buffer" && typeof value.data === "string" ? Buffer.from(value.data, "base64") : value,
  ) as T;
}

export class WhatsAppAuthStore {
  private readonly queue = new SerialQueue();
  private readonly dir: string;
  private damaged = false;

  constructor(private readonly context: Pick<PluginContext, "dataDir" | "host">) {
    this.dir = join(context.dataDir, "auth");
  }

  get relinkRequired(): boolean {
    return this.damaged;
  }

  readLinkedAccount(): Promise<string | undefined> {
    return this.queue.run(async () => {
      const creds = (await this.readCredentials())?.creds;
      if (creds?.registered || creds?.account) return creds.me?.id;
    });
  }

  loadState<T extends Credentials>(
    initialize: () => T, signal: AbortSignal, onCorrupt: () => void = () => undefined,
  ) {
    return this.queue.run(async () => {
      signal.throwIfAborted();
      const saved = await this.readCredentials<T>();
      if (this.damaged) throw failedPrecondition(AUTH_RELINK_NOTICE);
      const creds = saved?.creds ?? initialize();
      let key = saved?.key;
      const write = async (path: string, name: string, value: unknown) => {
        if (!key) {
          await rm(this.dir, { recursive: true, force: true });
          const generated = randomBytes(32);
          await this.vault("secrets.set", { value: generated.toString("base64") });
          key = generated;
        }
        await writeJsonAtomic(path, seal(key, name, value));
      };
      const useState = <R>(work: () => Promise<R>) => this.queue.run(async () => {
        signal.throwIfAborted();
        return work();
      });
      return {
        creds,
        saveCreds: () => useState(() => write(join(this.dir, "creds.json"), "creds", creds)),
        getKeys: <V>(type: string, ids: string[]) => useState(async () => {
          const entries: Array<[string, V]> = [];
          try {
            for (const id of ids) {
              const name = `${type}:${id}`;
              const blob = await readJsonFile<Ciphertext>(this.keyPath(name));
              if (blob === undefined) continue;
              if (!key) throw failedPrecondition(AUTH_RELINK_NOTICE);
              entries.push([id, unseal<V>(key, name, blob)]);
            }
          } catch {
            this.damaged = true;
            onCorrupt();
            throw failedPrecondition(AUTH_RELINK_NOTICE);
          }
          return Object.fromEntries(entries);
        }),
        setKeys: (data: Record<string, Record<string, unknown>>) => useState(async () => {
          for (const [type, values] of Object.entries(data)) {
            for (const [id, value] of Object.entries(values)) {
              const name = `${type}:${id}`;
              const path = this.keyPath(name);
              if (value == null) await rm(path, { force: true });
              else await write(path, name, value);
            }
          }
        }),
      };
    });
  }

  clear(): Promise<void> {
    return this.queue.run(async () => {
      try {
        await this.vault("secrets.delete");
      } finally {
        await rm(this.dir, { recursive: true, force: true });
      }
      this.damaged = false;
    });
  }

  private keyPath(name: string): string {
    return join(this.dir, createHash("sha256").update(name).digest("hex") + ".json");
  }

  private async readCredentials<T extends Credentials = Credentials>(): Promise<{ key: Buffer; creds: T } | undefined> {
    if (this.damaged) return;
    try {
      const blob = await readJsonFile<Ciphertext>(join(this.dir, "creds.json"));
      if (blob === undefined) return;
      const value = await this.vault<string>("secrets.readOwn");
      const key = Buffer.from(value, "base64");
      return { key, creds: unseal<T>(key, "creds", blob) };
    } catch (error) {
      if (isVortexError(error) && error.code !== "FAILED_PRECONDITION" && error.code !== "NOT_FOUND") throw error;
      this.damaged = true;
    }
  }

  private vault<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability(VAULT_CAPABILITY, method, {
      ...params, key: AUTH_KEY_SECRET_NAME,
    }, { pluginId: CORE_VAULT_PLUGIN_ID });
  }
}
