import { legacyBindings, uniqueById } from "@shiko-ai/channel-shared";
import { z } from "@vortex-of-ai/ai-tide-core";
import { allowedSenderSchema, channelBindingSchema, SPEC_VERSION_RE, type WhatsAppConfig } from "./types.js";

export const DEFAULT_CONFIG: WhatsAppConfig = {
  specVersion: "1",
  enabled: false,
  selfChatEnabled: true,
  allowedSenders: [],
  bindings: [],
};

export const configSchema = z.looseObject({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  selfChatEnabled: z.boolean().default(true),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.jid)),
  bindings: legacyBindings(z.array(channelBindingSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.externalChatId))),
});
