import { join } from "node:path";
import { invalidArgument, isVortexError, unavailable, type PluginContext } from "@ai-vortex/ai-law-contracts";
import { resolveShikoHome } from "@ai-vortex/ai-scroll-spec";
import { readJsonValidated, writeJsonValidated, z } from "@ai-vortex/ai-tide-core";
import {
  CHANNEL_ACCESS_TOKEN_SECRET_KEY, CHANNEL_SECRET_SECRET_KEY, CORE_VAULT_PLUGIN_ID, VAULT_CAPABILITY,
} from "./contract.js";
import type { LineCredentials } from "./line-api.js";
import {
  allowedSenderSchema, channelBindingSchema, lineWebhookConfigSchema,
  DEFAULT_WEBHOOK_PATH, DEFAULT_WEBHOOK_PORT, SPEC_VERSION_RE, type LineConfig,
} from "./types.js";

function firstBy<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const id = key(row);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const defaultWebhook = { port: DEFAULT_WEBHOOK_PORT, path: DEFAULT_WEBHOOK_PATH };
const credentialKeys = { accessToken: CHANNEL_ACCESS_TOKEN_SECRET_KEY, channelSecret: CHANNEL_SECRET_SECRET_KEY };
export const DEFAULT_CONFIG: LineConfig = {
  specVersion: "1", enabled: false, webhook: defaultWebhook, allowedSenders: [], bindings: [],
};

const configSchema = z.object({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  webhook: lineWebhookConfigSchema.default(defaultWebhook),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => firstBy(rows, (row) => row.userId)),
  bindings: z.array(channelBindingSchema).default([]).transform((rows) => firstBy(rows, (row) => row.externalChatId)),
});

export class LineStore {
  private readonly path: string;

  private warnedLegacyBindings = false;
  private readonly persistedConfigSchema = configSchema.extend({
    bindings: z.preprocess((raw) => {
      if (!Array.isArray(raw)) return raw;
      const current = raw.filter((binding) => binding?.target?.kind !== "group");
      if (current.length !== raw.length && !this.warnedLegacyBindings) {
        this.context.logger.warn("Ignored retired project-group channel bindings.");
        this.warnedLegacyBindings = true;
      }
      return current;
    }, configSchema.shape.bindings),
  });

  constructor(private readonly context: Pick<PluginContext, "homeDir" | "host" | "logger">) {
    this.path = join(resolveShikoHome(context.homeDir), "channels", "line.json");
  }

  async readConfig(): Promise<LineConfig> {
    try {
      return await readJsonValidated(this.path, this.persistedConfigSchema, DEFAULT_CONFIG);
    } catch (error) {
      // JSON parser errors can include a fragment of the source.
      if (isVortexError(error) && error.code === "INVALID_ARGUMENT") {
        throw invalidArgument("LINE 配置格式无效，请检查 channels/line.json。");
      }
      throw error;
    }
  }

  writeConfig(config: LineConfig): Promise<LineConfig> {
    return writeJsonValidated(this.path, configSchema, { ...config, specVersion: "1" });
  }

  async readCredential(field: keyof LineCredentials) {
    try {
      return await this.vault<string>("secrets.readOwn", { key: credentialKeys[field] });
    } catch (error) {
      if (isVortexError(error) && error.code === "FAILED_PRECONDITION") return undefined;
      throw unavailable("无法读取 Vault 中的 LINE 凭据。");
    }
  }

  async readCredentials(): Promise<LineCredentials> {
    const [accessToken, channelSecret] = await Promise.all([this.readCredential("accessToken"), this.readCredential("channelSecret")]);
    return { accessToken, channelSecret };
  }

  async writeCredentials(input: { accessToken?: string | null; channelSecret?: string | null }): Promise<LineCredentials> {
    const entries = [
      [credentialKeys.accessToken, input.accessToken],
      [credentialKeys.channelSecret, input.channelSecret],
    ] as const;
    const writes = entries.flatMap(([key, value]) => {
      if (value === null) return [this.vault("secrets.delete", { key })];
      return value === undefined ? [] : [this.vault("secrets.set", { key, value })];
    });
    const results = await Promise.allSettled(writes);
    if (results.some(({ status }) => status === "rejected")) throw unavailable("无法更新 Vault 中的 LINE 凭据。");
    return this.readCredentials();
  }

  private vault<T>(method: string, params: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability(VAULT_CAPABILITY, method, params, { pluginId: CORE_VAULT_PLUGIN_ID });
  }
}
