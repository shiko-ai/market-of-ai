import { channelBindingSchemas, channelPairingInputSchema } from "@shiko-ai/channel-shared";
import { z } from "@vortex-of-ai/ai-tide-core";

export type {
  ChannelConnectionState, ChannelDeliverInput, ChannelDeliverResponse, ChannelStatusResponse,
} from "@vortex-of-ai/ai-law-contracts";

export const SPEC_VERSION_RE = /^1(?:\.\d+){0,2}$/;
export const TELEGRAM_ID_RE = /^-?\d{1,32}$/;

export const { channelBindingSchema, bindingsSetInputSchema, bindingUpsertInputSchema, bindingRemoveInputSchema } =
  channelBindingSchemas(
    z.string().trim().regex(TELEGRAM_ID_RE, "Telegram chat ID must be a numeric ID."),
    "Telegram chat IDs must be unique.", z.string().trim().regex(TELEGRAM_ID_RE),
  );
export type ChannelBinding = z.output<typeof channelBindingSchema>;
export type BindingUpsertInput = z.infer<typeof bindingUpsertInputSchema>;

export const channelDeliverInputSchema = z.object({
  externalChatId: z.string().trim().regex(TELEGRAM_ID_RE, "Telegram chat ID must be a numeric ID."),
  text: z.string().trim().min(1, "Message text is required.").max(64_000),
  replyToExternalId: z.string().trim().regex(/^\d{1,32}$/).optional(),
});

export const allowedSenderSchema = z.object({
  userId: z.string().trim().regex(/^\d{1,32}$/, "Telegram user ID must be a positive numeric ID."),
  username: z.string().trim().max(120).optional(),
  displayName: z.string().trim().max(160).optional(),
  pairedAt: z.string().trim().min(1),
});
export type TelegramAllowedSender = z.infer<typeof allowedSenderSchema>;

export interface TelegramConfig {
  specVersion: string;
  enabled: boolean;
  allowedSenders: TelegramAllowedSender[];
  bindings: ChannelBinding[];
}

export interface PairingSessionState {
  code: string;
  expiresAt: string;
}

export interface TelegramTestResponse {
  ok: true;
  botId: string;
  botUsername?: string;
  botDisplayName: string;
}

const tokenSchema = z.string().trim().min(10, "Bot token appears too short.").max(256)
  .refine((value) => !/[\s\x00-\x1f]/.test(value), "Bot token must not contain whitespace or control characters.");
export const configSaveInputSchema = z.object({
  enabled: z.boolean().optional(),
  fields: z.strictObject({}).optional(),
  secrets: z.strictObject({ botToken: tokenSchema.nullish() }).optional(),
});
export const secretRevealInputSchema = z.object({ key: z.literal("botToken") });
export const authActionInputSchema = z.object({ action: z.literal("test") });
export type ConfigSaveInput = z.output<typeof configSaveInputSchema>;

export const pairingManageInputSchema = channelPairingInputSchema({
  senderId: allowedSenderSchema.shape.userId, label: allowedSenderSchema.shape.displayName,
});

export const sendTestInputSchema = z.object({
  externalChatId: z.string().trim().regex(TELEGRAM_ID_RE, "Telegram chat ID must be a numeric ID."),
  text: z.string().trim().min(1).max(2000).optional(),
});
