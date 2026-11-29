import { join } from "node:path";
import type { PluginContext } from "@ai-vortex/ai-law-contracts";
import { resolveShikoHome } from "@ai-vortex/ai-scroll-spec";
import { readJsonValidated, writeJsonValidated, z } from "@ai-vortex/ai-tide-core";
import { allowedSenderSchema, channelBindingSchema, SPEC_VERSION_RE, type ChannelBinding, type TelegramConfig } from "./types.js";

function uniqueBindings(bindings: ChannelBinding[]): ChannelBinding[] {
  const byChatId = new Map<string, ChannelBinding>();
  for (const binding of bindings) {
    if (!byChatId.has(binding.externalChatId)) byChatId.set(binding.externalChatId, binding);
  }
  return [...byChatId.values()];
}

const configSchema = z.object({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean(),
  allowedSenders: z.array(allowedSenderSchema),
  bindings: z.array(channelBindingSchema).transform(uniqueBindings),
});

const offsetSchema = z.object({
  botId: z.string(),
  lastUpdateId: z.number().int().nonnegative(),
});

export class TelegramStore {
  private readonly configPath: string;
  private readonly offsetPath: string;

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

  constructor(private readonly context: Pick<PluginContext, "homeDir" | "dataDir" | "logger">) {
    this.configPath = join(resolveShikoHome(context.homeDir), "channels", "telegram.json");
    this.offsetPath = join(context.dataDir, "telegram-offset.json");
  }

  readConfig(): Promise<TelegramConfig> {
    return readJsonValidated(this.configPath, this.persistedConfigSchema, {
      specVersion: "1",
      enabled: false,
      allowedSenders: [],
      bindings: [],
    });
  }

  writeConfig(config: TelegramConfig): Promise<TelegramConfig> {
    return writeJsonValidated(this.configPath, configSchema, { ...config, specVersion: "1" });
  }

  readOffset() {
    return readJsonValidated(this.offsetPath, offsetSchema);
  }

  writeOffset(botId: string, lastUpdateId: number) {
    return writeJsonValidated(this.offsetPath, offsetSchema, { botId, lastUpdateId });
  }
}
