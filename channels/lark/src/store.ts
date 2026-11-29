import { join } from "node:path";
import { invalidArgument, isVortexError, unavailable, type PluginContext } from "@ai-vortex/ai-law-contracts";
import { resolveShikoHome } from "@ai-vortex/ai-scroll-spec";
import { readJsonValidated, writeJsonValidated, z } from "@ai-vortex/ai-tide-core";
import { APP_SECRET_KEY, CORE_VAULT_PLUGIN_ID, VAULT_CAPABILITY } from "./contract.js";
import {
  allowedSenderSchema, channelBindingSchema, larkAppIdSchema, larkCustomBaseUrlSchema,
  LARK_DOMAINS, SPEC_VERSION_RE, type LarkConfig,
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

export const DEFAULT_CONFIG: LarkConfig = {
  specVersion: "1", enabled: false, domain: "lark", allowedSenders: [], bindings: [],
};

const configSchema = z.object({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  domain: z.enum(LARK_DOMAINS).default("lark"),
  customBaseUrl: larkCustomBaseUrlSchema.optional(),
  appId: larkAppIdSchema.optional(),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => firstBy(rows, (row) => row.openId)),
  bindings: z.array(channelBindingSchema).default([]).transform((rows) => firstBy(rows, (row) => row.externalChatId)),
});

export class LarkStore {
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
    this.path = join(resolveShikoHome(context.homeDir), "channels", "lark.json");
  }

  async readConfig(): Promise<LarkConfig> {
    try {
      return await readJsonValidated(this.path, this.persistedConfigSchema, DEFAULT_CONFIG);
    } catch (error) {
      // JSON parser errors can include a fragment of the source.
      if (isVortexError(error) && error.code === "INVALID_ARGUMENT") {
        throw invalidArgument("Lark 配置格式无效，请检查 channels/lark.json。");
      }
      throw error;
    }
  }

  writeConfig(config: LarkConfig): Promise<LarkConfig> {
    return writeJsonValidated(this.path, configSchema, { ...config, specVersion: "1" });
  }

  async readSecret(): Promise<string | null> {
    try {
      return await this.vault<string>("secrets.readOwn");
    } catch (error) {
      if (isVortexError(error) && error.code === "FAILED_PRECONDITION") return null;
      throw unavailable("无法读取 Vault 中的 Lark App Secret。");
    }
  }

  async writeSecret(appSecret?: string): Promise<void> {
    try {
      if (appSecret === undefined) await this.vault("secrets.delete");
      else await this.vault("secrets.set", { value: appSecret });
    } catch {
      throw unavailable("无法更新 Vault 中的 Lark App Secret。");
    }
  }

  private vault<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability(VAULT_CAPABILITY, method, { key: APP_SECRET_KEY, ...params }, {
      pluginId: CORE_VAULT_PLUGIN_ID,
    });
  }
}
