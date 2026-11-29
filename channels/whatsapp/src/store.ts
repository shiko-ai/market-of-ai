import type { PluginContext } from "@ai-vortex/ai-law-contracts";
import { join } from "node:path";
import { resolveShikoHome } from "@ai-vortex/ai-scroll-spec";
import { readJsonValidated, writeJsonValidated, z } from "@ai-vortex/ai-tide-core";
import { allowedSenderSchema, channelBindingSchema, SPEC_VERSION_RE, type WhatsAppConfig } from "./types.js";

function firstBy<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const id = key(row);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export const DEFAULT_CONFIG: WhatsAppConfig = {
  specVersion: "1",
  enabled: false,
  selfChatEnabled: true,
  allowedSenders: [],
  bindings: [],
};

const configSchema = z.object({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  selfChatEnabled: z.boolean().default(true),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => firstBy(rows, (row) => row.jid)),
  bindings: z.array(channelBindingSchema).default([]).transform((rows) => firstBy(rows, (row) => row.externalChatId)),
});

export class WhatsAppStore {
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
    this.path = join(resolveShikoHome(context.homeDir), "channels", "whatsapp.json");
  }

  readConfig(): Promise<WhatsAppConfig> {
    return readJsonValidated(this.path, this.persistedConfigSchema, DEFAULT_CONFIG);
  }

  writeConfig(config: WhatsAppConfig): Promise<WhatsAppConfig> {
    return writeJsonValidated(this.path, configSchema, { ...config, specVersion: "1" });
  }
}
