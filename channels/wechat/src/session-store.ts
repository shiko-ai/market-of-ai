import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { failedPrecondition, isVortexError, type PluginContext } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile, writeJsonAtomic, z } from "@vortex-of-ai/ai-tide-core";
import { AUTH_KEY_SECRET_KEY, BOT_TOKEN_SECRET_KEY, CORE_VAULT_PLUGIN_ID, VAULT_CAPABILITY } from "./contract.js";
import { normalizeApiBaseUrl, wechatUserIdSchema } from "./types.js";

export const RESCAN_NOTICE = "本机微信登录状态不可用，请重新扫码。";

const AAD = Buffer.from("wechat-session-state");
const TOKEN_LIMIT = 500;
const contextTokenSchema = z.object({ token: z.string().min(1), updatedAt: z.iso.datetime() });
const stateSchema = z.object({
  botId: z.string().optional(),
  ownerUserId: wechatUserIdSchema.optional(),
  baseUrl: z.string().optional(),
  getUpdatesBuf: z.string(),
  contextTokens: z.record(wechatUserIdSchema, contextTokenSchema),
});

type SessionState = z.infer<typeof stateSchema>;
export type WeChatLogin = Pick<SessionState, "botId" | "ownerUserId" | "baseUrl"> & { botToken: string };
type Ciphertext = { iv: string; tag: string; data: string };

function seal(key: Buffer, state: SessionState): Ciphertext {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function unseal(key: Buffer, encrypted: Ciphertext): SessionState {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "base64"))
    .setAAD(AAD).setAuthTag(Buffer.from(encrypted.tag, "base64"));
  const data = Buffer.concat([decipher.update(Buffer.from(encrypted.data, "base64")), decipher.final()]);
  return stateSchema.parse(JSON.parse(data.toString("utf8")));
}

export class WeChatSessionStore {
  private readonly path: string;
  private login?: WeChatLogin;
  private key?: Buffer;
  private cursor = "";
  private readonly tokens = new Map<string, z.infer<typeof contextTokenSchema>>();
  private tokensChanged = false;
  damaged = false;

  constructor(private readonly context: Pick<PluginContext, "dataDir" | "host">) {
    this.path = join(context.dataDir, "state.enc.json");
  }

  get current() { return this.login; }
  get getUpdatesBuf() { return this.cursor; }

  contextToken(userId: string): string | undefined {
    return this.tokens.get(userId)?.token;
  }

  async load(allowLoopbackHttp: boolean): Promise<void> {
    try {
      const encrypted = await readJsonFile<Ciphertext>(this.path);
      if (encrypted === undefined) return;
      const key = Buffer.from(await this.vault<string>("secrets.readOwn", AUTH_KEY_SECRET_KEY), "base64");
      const { getUpdatesBuf, contextTokens, baseUrl, ...account } = unseal(key, encrypted);
      const normalized = baseUrl === undefined ? undefined : normalizeApiBaseUrl(baseUrl, allowLoopbackHttp);
      if (normalized === null) throw failedPrecondition(RESCAN_NOTICE);
      const botToken = await this.vault<string>("secrets.readOwn", BOT_TOKEN_SECRET_KEY);
      this.key = key;
      this.login = { ...account, baseUrl: normalized, botToken };
      this.cursor = getUpdatesBuf;
      const entries = Object.entries(contextTokens);
      if (entries.length > TOKEN_LIMIT) {
        entries.sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt));
        entries.length = TOKEN_LIMIT;
        this.tokensChanged = true;
      }
      for (const [id, token] of entries) this.tokens.set(id, token);
    } catch (error) {
      if (isVortexError(error) && error.code !== "FAILED_PRECONDITION" && error.code !== "NOT_FOUND") throw error;
      this.damaged = true;
    }
  }

  async saveLogin(login: WeChatLogin, signal: AbortSignal): Promise<void> {
    const key = randomBytes(32);
    const { botToken, ...account } = login;
    try {
      await this.vault("secrets.set", AUTH_KEY_SECRET_KEY, key.toString("base64"));
      await this.vault("secrets.set", BOT_TOKEN_SECRET_KEY, botToken);
      signal.throwIfAborted();
      await writeJsonAtomic(this.path, seal(key, { ...account, getUpdatesBuf: "", contextTokens: {} }));
      signal.throwIfAborted();
    } catch (error) {
      await this.clear().catch(() => undefined);
      throw error;
    }
    this.login = login;
    this.key = key;
    this.cursor = "";
    this.tokens.clear();
    this.tokensChanged = false;
    this.damaged = false;
  }

  rememberToken(userId: string, token: string): boolean {
    if (this.contextToken(userId) === token) return false;
    this.tokens.set(userId, { token, updatedAt: new Date().toISOString() });
    if (this.tokens.size > TOKEN_LIMIT) {
      let oldest: [string, { updatedAt: string }] | undefined;
      for (const entry of this.tokens) {
        if (!oldest || entry[1].updatedAt < oldest[1].updatedAt) oldest = entry;
      }
      this.tokens.delete(oldest![0]);
    }
    this.tokensChanged = true;
    return true;
  }

  forgetToken(userId: string): void {
    if (this.tokens.delete(userId)) this.tokensChanged = true;
  }

  async flush(getUpdatesBuf = this.cursor): Promise<void> {
    if (!this.login || !this.key || (getUpdatesBuf === this.cursor && !this.tokensChanged)) return;
    const { botToken: _, ...account } = this.login;
    await writeJsonAtomic(this.path, seal(this.key, {
      ...account, getUpdatesBuf, contextTokens: Object.fromEntries(this.tokens),
    }));
    this.cursor = getUpdatesBuf;
    this.tokensChanged = false;
  }

  async clear(): Promise<void> {
    this.login = undefined;
    this.key = undefined;
    this.cursor = "";
    this.tokens.clear();
    this.tokensChanged = false;
    this.damaged = false;
    const results = await Promise.allSettled([
      this.vault("secrets.delete", BOT_TOKEN_SECRET_KEY), this.vault("secrets.delete", AUTH_KEY_SECRET_KEY),
      rm(this.path, { force: true }),
    ]);
    if (results.some((result) => result.status === "rejected")) throw failedPrecondition("无法清除微信本机凭据，请重试。");
  }

  private vault<T>(method: string, key: string, value?: string): Promise<T> {
    return this.context.host.callCapability<T>(
      VAULT_CAPABILITY, method, value === undefined ? { key } : { key, value }, { pluginId: CORE_VAULT_PLUGIN_ID },
    );
  }
}
