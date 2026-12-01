import { isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import { legacyBindings, uniqueById, type ChannelVault } from "@shiko-ai/channel-shared";
import { z } from "@vortex-of-ai/ai-tide-core";
import {
  CHANNEL_ACCESS_TOKEN_SECRET_KEY, CHANNEL_SECRET_SECRET_KEY,
} from "./contract.js";
import type { LineCredentials } from "./line-api.js";
import {
  allowedSenderSchema, channelBindingSchema, LINE_USER_ID_RE, lineWebhookConfigSchema,
  DEFAULT_WEBHOOK_PATH, DEFAULT_WEBHOOK_PORT, webhookPortSchema, SPEC_VERSION_RE, type LineConfig,
} from "./types.js";

const defaultWebhook = { port: DEFAULT_WEBHOOK_PORT, path: DEFAULT_WEBHOOK_PATH };
const credentialKeys = { accessToken: CHANNEL_ACCESS_TOKEN_SECRET_KEY, channelSecret: CHANNEL_SECRET_SECRET_KEY };
export const DEFAULT_CONFIG: LineConfig = {
  specVersion: "1", enabled: false, webhook: defaultWebhook, allowedSenders: [], bindings: [],
};
const legacyBindingSchema = channelBindingSchema.extend({ externalChatId: z.string().trim().regex(/^[UCR][0-9a-fA-F]{32}$/) });

export const configSchema = z.looseObject({
  specVersion: z.string().regex(SPEC_VERSION_RE),
  enabled: z.boolean().default(false),
  webhook: lineWebhookConfigSchema.extend({ port: z.union([z.literal(0), webhookPortSchema]).default(DEFAULT_WEBHOOK_PORT) }).default(defaultWebhook),
  allowedSenders: z.array(allowedSenderSchema).default([]).transform((rows) => uniqueById(rows, (row) => row.userId)),
  bindings: legacyBindings(z.array(legacyBindingSchema).default([]).transform(rows =>
    uniqueById(rows.filter(row => LINE_USER_ID_RE.test(row.externalChatId)), row => row.externalChatId))),
});

export class LineStore {
  constructor(private readonly vault: ChannelVault) {}

  async readCredential(field: keyof LineCredentials) {
    try {
      return await this.vault.read(credentialKeys[field]);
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
    const entries = [[credentialKeys.accessToken, input.accessToken], [credentialKeys.channelSecret, input.channelSecret]] as const;
    const results = await Promise.allSettled(entries.flatMap(([key, value]) => value === undefined ? []
      : [value === null ? this.vault.delete(key) : this.vault.set(key, value)]));
    if (results.some(({ status }) => status === "rejected")) throw unavailable("无法更新 Vault 中的 LINE 凭据。");
    return this.readCredentials();
  }
}
