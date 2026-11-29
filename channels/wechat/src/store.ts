import type { PluginContext } from "@vortex-of-ai/ai-law-contracts";
import { join } from "node:path";
import { resolveShikoHome } from "@vortex-of-ai/ai-scroll-spec";
import { uniqueById } from "@shiko-ai/channel-shared";
import { readJsonValidated, writeJsonValidated, z } from "@vortex-of-ai/ai-tide-core";
import {
  allowedSenderSchema, apiBaseUrlSchema, channelBindingSchema, SPEC_VERSION_RE, type WeChatConfig,
} from "./types.js";

export const DEFAULT_CONFIG: WeChatConfig = {
  specVersion: "1", enabled: false, selfChatEnabled: true, allowedSenders: [], bindings: [],
};

const configSchema = z.object({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  apiBaseUrl: apiBaseUrlSchema.optional(),
  selfChatEnabled: z.boolean().default(true),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.userId)),
  bindings: z.array(channelBindingSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.externalChatId)),
});

export class WeChatStore {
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

  constructor(private readonly context: Pick<PluginContext, "homeDir" | "logger">) {
    this.path = join(resolveShikoHome(context.homeDir), "channels", "wechat.json");
  }

  readConfig(): Promise<WeChatConfig> {
    return readJsonValidated(this.path, this.persistedConfigSchema, DEFAULT_CONFIG);
  }

  writeConfig(config: WeChatConfig): Promise<WeChatConfig> {
    return writeJsonValidated(this.path, configSchema, { ...config, specVersion: "1" });
  }
}
