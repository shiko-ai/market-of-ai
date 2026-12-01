import { join } from "node:path";
import { legacyBindings, uniqueById } from "@shiko-ai/channel-shared";
import { readJsonValidated, writeJsonValidated, z } from "@vortex-of-ai/ai-tide-core";
import { allowedSenderSchema, channelBindingSchema, SPEC_VERSION_RE, type TelegramConfig } from "./types.js";

export const DEFAULT_CONFIG: TelegramConfig = { specVersion: "1", enabled: false, allowedSenders: [], bindings: [] };
const legacyBindingSchema = channelBindingSchema.extend({ externalChatId: z.string().trim().regex(/^-?\d{1,32}$/) });

export const configSchema = z.looseObject({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  allowedSenders: z.array(allowedSenderSchema).default([]),
  bindings: legacyBindings(z.array(legacyBindingSchema).default([]).transform(rows =>
    uniqueById(rows.filter(row => channelBindingSchema.shape.externalChatId.safeParse(row.externalChatId).success), row => row.externalChatId))),
});

const offsetSchema = z.object({
  botId: z.string(),
  lastUpdateId: z.number().int().nonnegative(),
});

export class TelegramStore {
  private readonly path: string;
  constructor(dataDir: string) { this.path = join(dataDir, "telegram-offset.json"); }

  readOffset() { return readJsonValidated(this.path, offsetSchema); }
  writeOffset(botId: string, lastUpdateId: number) {
    return writeJsonValidated(this.path, offsetSchema, { botId, lastUpdateId });
  }
}
