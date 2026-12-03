import { uniqueById } from "@shiko-ai/channel-shared";
import { z } from "@vortex-of-ai/ai-tide-core";
import {
  allowedSenderSchema, apiBaseUrlSchema, bindingSchemas, SPEC_VERSION_RE, type WeChatConfig,
} from "./types.js";

export const DEFAULT_CONFIG: WeChatConfig = {
  specVersion: "1", enabled: false, selfChatEnabled: true, allowedSenders: [], bindings: [],
};

export const configSchema = z.looseObject({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  apiBaseUrl: apiBaseUrlSchema.optional(),
  selfChatEnabled: z.boolean().default(true),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.userId)),
  bindings: bindingSchemas.storedBindingsSchema,
});
