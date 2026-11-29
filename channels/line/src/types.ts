import { shikoIdSchema, z } from "@vortex-of-ai/ai-tide-core";

export type {
  ChannelConnectionState, ChannelDeliverInput, ChannelDeliverResponse, ChannelStatusResponse,
} from "@vortex-of-ai/ai-law-contracts";

export const SPEC_VERSION_RE = /^1(?:\.\d+){0,2}$/;
export const LINE_USER_ID_RE = /^U[0-9a-fA-F]{32}$/;
export const LINE_CHAT_ID_RE = /^[UCR][0-9a-fA-F]{32}$/;
export const LINE_MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const DEFAULT_WEBHOOK_PORT = 18791;
export const DEFAULT_WEBHOOK_PATH = "/webhook/line";

export const lineUserIdSchema = z
  .string()
  .trim()
  .regex(LINE_USER_ID_RE, "LINE User ID must start with U followed by 32 hex characters.");

export const lineChatIdSchema = z
  .string()
  .trim()
  .regex(LINE_CHAT_ID_RE, "LINE Chat ID must start with U (user), C (group), or R (room) followed by 32 hex characters.");

export const webhookPortSchema = z
  .number()
  .int()
  .min(1024, "Webhook port must be between 1024 and 65535.")
  .max(65535, "Webhook port must be between 1024 and 65535.");

export const webhookPathSchema = z
  .string()
  .trim()
  .min(1, "Webhook path is required.")
  .max(128)
  .refine(
    (v) => v.startsWith("/") && !/[\s?#\x00-\x1f\x7f]/.test(v),
    "Webhook path must start with '/' and contain no whitespace, query, fragment, or control characters.",
  );

export const httpsWebhookUrlSchema = z
  .string()
  .trim()
  .min(10)
  .max(512)
  .refine((v) => {
    if (/[\s\x00-\x1f\x7f]/.test(v)) return false;
    try {
      const parsed = new URL(v);
      return parsed.protocol === "https:" && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }, "Public Webhook URL must be a valid https:// URL.");

export const lineWebhookConfigSchema = z.object({
  port: webhookPortSchema.default(DEFAULT_WEBHOOK_PORT),
  path: webhookPathSchema.default(DEFAULT_WEBHOOK_PATH),
  publicUrl: httpsWebhookUrlSchema.optional(),
});
export type LineWebhookConfig = z.infer<typeof lineWebhookConfigSchema>;

export const channelRouteTargetSchema = z.object({
  kind: z.literal("secretary"),
  secretaryId: shikoIdSchema.optional(),
});

export const channelBindingSchema = z.object({
  externalChatId: lineChatIdSchema,
  label: z.string().trim().max(120).optional(),
  target: channelRouteTargetSchema,
}).transform((binding) => ({ ...binding, groupNotifyMode: "user-only" as const }));
export type ChannelBinding = z.output<typeof channelBindingSchema>;

export const channelDeliverInputSchema = z.object({
  externalChatId: lineChatIdSchema,
  text: z.string().trim().min(1, "Message text is required.").max(64_000),
  replyToExternalId: z.string().trim().regex(LINE_MESSAGE_ID_RE, "Invalid LINE message ID.").optional(),
});

export const allowedSenderSchema = z.object({
  userId: lineUserIdSchema,
  displayName: z.string().trim().max(160).optional(),
  pairedAt: z.string().trim().min(1),
});
export type LineAllowedSender = z.infer<typeof allowedSenderSchema>;

export interface LineConfig {
  specVersion: string;
  enabled: boolean;
  webhook: LineWebhookConfig;
  allowedSenders: LineAllowedSender[];
  bindings: ChannelBinding[];
}

export interface PairingSessionState {
  code: string;
  expiresAt: string;
}

export interface LineTestResponse {
  ok: true;
  botUserId: string;
  botBasicId?: string;
  botDisplayName: string;
  webhookEndpoint?: string;
  webhookActive?: boolean;
}

export interface LineWebhookSyncResponse {
  ok: true;
  endpoint: string;
  verified: boolean;
  statusCode?: number;
  reason?: string;
  detail?: string;
}

const secretValueSchema = (label: string, min: number, max: number) => z.string().trim()
  .min(min, `${label} appears too short.`).max(max, `${label} appears too long.`)
  .refine((value) => !/[\s\x00-\x1f]/.test(value), `${label} must not contain whitespace or control characters.`);
export const configSaveInputSchema = z.object({
  enabled: z.boolean().optional(),
  fields: z.strictObject({
    webhookPort: webhookPortSchema.optional(),
    webhookPath: webhookPathSchema.optional(),
    webhookPublicUrl: z.union([httpsWebhookUrlSchema, z.literal(""), z.null()]).optional(),
  }).optional(),
  secrets: z.strictObject({
    accessToken: secretValueSchema("Channel Access Token", 20, 512).nullish(),
    channelSecret: secretValueSchema("Channel Secret", 16, 256).nullish(),
  }).optional(),
});
export const secretRevealInputSchema = z.object({ key: z.enum(["accessToken", "channelSecret"]) });
export const authActionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("test") }),
  z.object({ action: z.literal("webhookSync"), params: z.object({ endpoint: httpsWebhookUrlSchema.optional() }).optional() }),
]);
export type ConfigSaveInput = z.output<typeof configSaveInputSchema>;

const senderIdSchema = allowedSenderSchema.shape.userId;
export const pairingManageInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }),
  z.object({ action: z.literal("addSender"), senderId: senderIdSchema, label: allowedSenderSchema.shape.displayName }),
  z.object({ action: z.literal("revoke"), senderId: senderIdSchema }),
]);

export const bindingsSetInputSchema = z.object({
  bindings: z.array(channelBindingSchema).max(200).refine(
    (bindings) => new Set(bindings.map(({ externalChatId }) => externalChatId)).size === bindings.length,
    "LINE chat IDs must be unique.",
  ),
});

export const bindingUpsertInputSchema = z.object({
  previousExternalChatId: lineChatIdSchema.optional(),
  binding: channelBindingSchema,
});
export type BindingUpsertInput = z.infer<typeof bindingUpsertInputSchema>;

export const bindingRemoveInputSchema = z.object({
  externalChatId: lineChatIdSchema,
});

export const sendTestInputSchema = z.object({
  externalChatId: lineChatIdSchema,
  text: z.string().trim().min(1).max(2000).optional(),
});
