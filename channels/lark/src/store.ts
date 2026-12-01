import { isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import { legacyBindings, uniqueById, type ChannelVault } from "@shiko-ai/channel-shared";
import { z } from "@vortex-of-ai/ai-tide-core";
import { APP_SECRET_KEY } from "./contract.js";
import {
  allowedSenderSchema, channelBindingSchema, larkAppIdSchema, larkCustomBaseUrlSchema,
  LARK_DOMAINS, SPEC_VERSION_RE, type LarkConfig,
} from "./types.js";

export const DEFAULT_CONFIG: LarkConfig = {
  specVersion: "1", enabled: false, domain: "lark", allowedSenders: [], bindings: [],
};

export const configSchema = z.looseObject({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  domain: z.enum(LARK_DOMAINS).default("lark"),
  customBaseUrl: larkCustomBaseUrlSchema.optional(),
  appId: larkAppIdSchema.optional(),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.openId)),
  bindings: legacyBindings(z.array(channelBindingSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.externalChatId))),
}).transform(config => ({
  ...config,
  bindings: config.bindings.filter(binding => config.allowedSenders.some(sender => sender.privateChatId === binding.externalChatId)),
}));

export class LarkStore {
  constructor(private readonly vault: ChannelVault) {}

  async readSecret(): Promise<string | null> {
    try {
      return await this.vault.read(APP_SECRET_KEY);
    } catch (error) {
      if (isVortexError(error) && error.code === "FAILED_PRECONDITION") return null;
      throw unavailable("无法读取 Vault 中的 Lark App Secret。");
    }
  }

  async writeSecret(appSecret?: string): Promise<void> {
    try {
      if (appSecret === undefined) await this.vault.delete(APP_SECRET_KEY);
      else await this.vault.set(APP_SECRET_KEY, appSecret);
    } catch {
      throw unavailable("无法更新 Vault 中的 Lark App Secret。");
    }
  }
}
