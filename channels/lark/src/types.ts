import { shikoIdSchema, z } from "@vortex-of-ai/ai-tide-core";

export type {
  ChannelConnectionState, ChannelDeliverInput, ChannelDeliverResponse, ChannelStatusResponse,
} from "@vortex-of-ai/ai-law-contracts";

export const SPEC_VERSION_RE = /^1(?:\.\d+){0,2}$/;
export const LARK_APP_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
export const LARK_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{8,128}$/;
export const LARK_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/;
export const LARK_MESSAGE_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

export const LARK_DOMAINS = ["lark", "feishu", "custom"] as const;
export type LarkDomain = (typeof LARK_DOMAINS)[number];

export const LARK_DOMAIN_BASE_URLS: Record<Exclude<LarkDomain, "custom">, string> = {
  lark: "https://open.larksuite.com",
  feishu: "https://open.feishu.cn",
};

export const larkAppIdSchema = z
  .string()
  .trim()
  .regex(LARK_APP_ID_RE, "Lark App ID must be 6-128 alphanumeric, underscore, or hyphen characters.");

export const larkChatIdSchema = z
  .string()
  .trim()
  .regex(LARK_CHAT_ID_RE, "Lark Chat ID must start with oc_.");

export const larkOpenIdSchema = z
  .string()
  .trim()
  .regex(LARK_OPEN_ID_RE, "Lark User open_id must start with ou_.");

export const larkCustomBaseUrlSchema = z
  .string()
  .trim()
  .min(8)
  .max(512)
  .transform((v) => v.replace(/\/+$/, ""))
  .refine((v) => {
    if (/[\s\x00-\x1f\x7f]/.test(v)) return false;
    try {
      const parsed = new URL(v);
      if (parsed.username || parsed.password) return false;
      if (parsed.protocol === "https:") return Boolean(parsed.hostname);
      if (parsed.protocol === "http:") {
        const host = parsed.hostname.toLowerCase();
        return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
      }
      return false;
    } catch {
      return false;
    }
  }, "Enter a service URL without credentials and store credentials in Vault. Use HTTPS or loopback HTTP for local verification.");

export function resolveLarkBaseUrl(domain: LarkDomain, customBaseUrl?: string): string | undefined {
  if (domain === "custom") return customBaseUrl ? customBaseUrl.replace(/\/+$/, "") : undefined;
  return LARK_DOMAIN_BASE_URLS[domain];
}

export const channelRouteTargetSchema = z.object({
  kind: z.literal("secretary"),
  secretaryId: shikoIdSchema.optional(),
});

export const channelBindingSchema = z.object({
  externalChatId: larkChatIdSchema,
  label: z.string().trim().max(120).optional(),
  target: channelRouteTargetSchema,
}).transform((binding) => ({ ...binding, groupNotifyMode: "user-only" as const }));
export type ChannelBinding = z.output<typeof channelBindingSchema>;

export const channelDeliverInputSchema = z.object({
  externalChatId: larkChatIdSchema,
  text: z.string().trim().min(1, "Message text is required.").max(64_000),
  replyToExternalId: z.string().trim().regex(LARK_MESSAGE_ID_RE, "Invalid Lark message ID.").optional(),
});

export const allowedSenderSchema = z.object({
  openId: larkOpenIdSchema,
  displayName: z.string().trim().max(160).optional(),
  privateChatId: larkChatIdSchema.optional(),
  pairedAt: z.string().trim().min(1),
});
export type LarkAllowedSender = z.infer<typeof allowedSenderSchema>;

export interface LarkConfig {
  specVersion: string;
  enabled: boolean;
  domain: LarkDomain;
  customBaseUrl?: string;
  appId?: string;
  allowedSenders: LarkAllowedSender[];
  bindings: ChannelBinding[];
}

export interface PairingSessionState {
  code: string;
  expiresAt: string;
}

export interface LarkTestResponse {
  ok: true;
  botOpenId?: string;
  botName: string;
  activateStatus?: number;
}

const appSecretSchema = z.string().trim().min(12, "App Secret appears too short.").max(256)
  .refine((value) => !/[\s\x00-\x1f]/.test(value), "App Secret must not contain whitespace or control characters.");
export const configSaveInputSchema = z.object({
  enabled: z.boolean().optional(),
  fields: z.strictObject({
    domain: z.enum(LARK_DOMAINS).optional(),
    customBaseUrl: z.union([larkCustomBaseUrlSchema, z.literal(""), z.null()]).optional(),
    appId: z.union([larkAppIdSchema, z.literal(""), z.null()]).optional(),
  }).optional(),
  secrets: z.strictObject({ appSecret: appSecretSchema.nullish() }).optional(),
});
export const secretRevealInputSchema = z.object({ key: z.literal("appSecret") });
export const authActionInputSchema = z.object({ action: z.literal("test") });
export type ConfigSaveInput = z.output<typeof configSaveInputSchema>;

const senderIdSchema = allowedSenderSchema.shape.openId;
export const pairingManageInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }),
  z.object({ action: z.literal("addSender"), senderId: senderIdSchema, label: allowedSenderSchema.shape.displayName,
    privateChatId: larkChatIdSchema.optional() }),
  z.object({ action: z.literal("revoke"), senderId: senderIdSchema }),
]);

export const bindingsSetInputSchema = z.object({
  bindings: z.array(channelBindingSchema).max(200).refine(
    (bindings) => new Set(bindings.map(({ externalChatId }) => externalChatId)).size === bindings.length,
    "Lark chat IDs must be unique.",
  ),
});

export const bindingUpsertInputSchema = z.object({
  previousExternalChatId: larkChatIdSchema.optional(),
  binding: channelBindingSchema,
});
export type BindingUpsertInput = z.infer<typeof bindingUpsertInputSchema>;

export const bindingRemoveInputSchema = z.object({
  externalChatId: larkChatIdSchema,
});

export const sendTestInputSchema = z.object({
  externalChatId: larkChatIdSchema,
  text: z.string().trim().min(1).max(2000).optional(),
});
