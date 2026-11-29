import type { QrMatrixData } from "@vortex-of-ai/ai-law-contracts";
import { shikoIdSchema, z } from "@vortex-of-ai/ai-tide-core";

export type {
  ChannelConnectionState, ChannelDeliverInput, ChannelDeliverResponse, ChannelStatusResponse,
} from "@vortex-of-ai/ai-law-contracts";

export const SPEC_VERSION_RE = /^1(?:\.\d+){0,2}$/;
export const WHATSAPP_USER_JID_RE = /^\d{5,20}@s\.whatsapp\.net$/;
const WHATSAPP_DEVICE_JID_RE = /^(\d{5,20})(?::\d+)?@s\.whatsapp\.net$/i;
const PHONE_INPUT_RE = /^\+?[\d\s\-()]{5,32}$/;

/**
 * Normalize either a 1v1 WhatsApp JID (optionally carrying a `:device` suffix)
 * or a plain international phone number into canonical `<digits>@s.whatsapp.net`.
 * Rejects group (`@g.us`), broadcast, newsletter, and malformed inputs.
 */
export function normalizeWhatsAppJid(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.includes("@")) {
    const match = WHATSAPP_DEVICE_JID_RE.exec(trimmed);
    return match ? `${match[1]}@s.whatsapp.net` : null;
  }
  if (!PHONE_INPUT_RE.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 5 || digits.length > 20) return null;
  return `${digits}@s.whatsapp.net`;
}

export function normalizePhoneDigits(raw: string): string | null {
  const trimmed = raw.trim();
  if (!PHONE_INPUT_RE.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}

export function jidToPhoneLabel(jid: string): string {
  const at = jid.indexOf("@");
  const digits = at > 0 ? jid.slice(0, at) : jid;
  return /^\d+$/.test(digits) ? `+${digits}` : jid;
}

export const whatsappJidSchema = z
  .string()
  .transform((value, ctx) => {
    const normalized = normalizeWhatsAppJid(value);
    if (!normalized) {
      ctx.addIssue({
        code: "custom",
        message: "Expected a 1v1 WhatsApp JID (<digits>@s.whatsapp.net) or international phone number.",
      });
      return z.NEVER;
    }
    return normalized;
  });

export const phoneNumberSchema = z
  .string()
  .transform((value, ctx) => {
    const digits = normalizePhoneDigits(value);
    if (!digits) {
      ctx.addIssue({
        code: "custom",
        message: "Expected an international phone number with country code (7-15 digits, e.g. +14155550100).",
      });
      return z.NEVER;
    }
    return digits;
  });

export const channelRouteTargetSchema = z.object({
  kind: z.literal("secretary"),
  secretaryId: shikoIdSchema.optional(),
});

export const channelBindingSchema = z.object({
  externalChatId: whatsappJidSchema,
  label: z.string().trim().max(120).optional(),
  target: channelRouteTargetSchema,
}).transform((binding) => ({ ...binding, groupNotifyMode: "user-only" as const }));
export type ChannelBinding = z.output<typeof channelBindingSchema>;

export const channelDeliverInputSchema = z.object({
  externalChatId: whatsappJidSchema,
  text: z.string().trim().min(1, "Message text is required.").max(64_000),
  replyToExternalId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .refine((v) => !/[\x00-\x1f\x7f]/.test(v), "Invalid replyToExternalId.")
    .optional(),
});

export const allowedSenderSchema = z.object({
  jid: whatsappJidSchema,
  displayName: z.string().trim().max(160).optional(),
  pairedAt: z.string().trim().min(1),
});
export type WhatsAppAllowedSender = z.infer<typeof allowedSenderSchema>;

export interface WhatsAppConfig {
  specVersion: string;
  enabled: boolean;
  selfChatEnabled: boolean;
  allowedSenders: WhatsAppAllowedSender[];
  bindings: ChannelBinding[];
}

export interface PairingSessionState {
  code: string;
  expiresAt: string;
}

export type LinkChallengeState =
  | {
      kind: "qr";
      qr: string;
      qrMatrix?: QrMatrixData;
      updatedAt: string;
    }
  | {
      kind: "code";
      phoneNumber: string;
      pairingCode: string;
      updatedAt: string;
    };

export const configSaveInputSchema = z.object({
  enabled: z.boolean().optional(),
  fields: z.strictObject({ selfChatEnabled: z.boolean().optional() }).optional(),
  secrets: z.strictObject({}).optional(),
});
export const secretRevealInputSchema = z.object({ key: z.string() });
export const authActionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("startQr") }),
  z.object({ action: z.literal("startCode"), params: z.object({ phoneNumber: phoneNumberSchema }) }),
  z.object({ action: z.literal("logout") }),
]);
export type ConfigSaveInput = z.output<typeof configSaveInputSchema>;

const senderIdSchema = allowedSenderSchema.shape.jid;
export const pairingManageInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }),
  z.object({ action: z.literal("addSender"), senderId: senderIdSchema, label: allowedSenderSchema.shape.displayName }),
  z.object({ action: z.literal("revoke"), senderId: senderIdSchema }),
]);

export const bindingsSetInputSchema = z.object({
  bindings: z.array(channelBindingSchema).max(200).refine(
    (bindings) => new Set(bindings.map(({ externalChatId }) => externalChatId)).size === bindings.length,
    "WhatsApp chat JIDs must be unique.",
  ),
});

export const bindingUpsertInputSchema = z.object({
  previousExternalChatId: whatsappJidSchema.optional(),
  binding: channelBindingSchema,
});
export type BindingUpsertInput = z.infer<typeof bindingUpsertInputSchema>;

export const bindingRemoveInputSchema = z.object({
  externalChatId: whatsappJidSchema,
});

export const sendTestInputSchema = z.object({
  externalChatId: whatsappJidSchema,
  text: z.string().trim().min(1).max(2000).optional(),
});
