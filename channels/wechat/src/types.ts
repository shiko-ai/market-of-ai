import type { QrMatrixData } from "@vortex-of-ai/ai-law-contracts";
import { channelBindingSchemas, channelPairingInputSchema } from "@shiko-ai/channel-shared";
import { z } from "@vortex-of-ai/ai-tide-core";

export const SPEC_VERSION_RE = /^1(?:\.\d+){0,2}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Normalize a 1v1 WeChat iLink user/chat ID (e.g. `<id>@im.wechat`).
 * Rejects group chatroom IDs (`@chatroom`, `@@...`), whitespace, and control characters.
 */
export function normalizeWeChatUserId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower.endsWith("@chatroom") || lower.startsWith("@@")) return null;
  return trimmed;
}

export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validate an iLink API base URL: requires `https://`, or `http://127.0.0.1|localhost|[::1]`
 * when `allowLoopbackHttp` is true (used for local stub testing).
 */
export function normalizeApiBaseUrl(raw: string, allowLoopbackHttp = true): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") {
    return parsed.toString().replace(/\/+$/, "");
  }
  if (parsed.protocol === "http:" && allowLoopbackHttp && LOOPBACK_HOSTS.has(host)) {
    return parsed.toString().replace(/\/+$/, "");
  }
  return null;
}

export const wechatUserIdSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeWeChatUserId(value);
  if (!normalized) {
    ctx.addIssue({
      code: "custom",
      message: "Expected a 1v1 WeChat iLink user ID (non-empty, no spaces, group chatrooms disallowed).",
    });
    return z.NEVER;
  }
  return normalized;
});

export const apiBaseUrlSchema = z.string().transform((value, ctx) => {
  const normalized = normalizeApiBaseUrl(value, true);
  if (!normalized) {
    ctx.addIssue({
      code: "custom",
      message: "Expected an https:// URL (or http://127.0.0.1 / http://localhost for local stub).",
    });
    return z.NEVER;
  }
  return normalized;
});

export const { channelBindingSchema, bindingsSetInputSchema, bindingUpsertInputSchema, bindingRemoveInputSchema } =
  channelBindingSchemas(wechatUserIdSchema, "WeChat chat IDs must be unique.");
export type ChannelBinding = z.output<typeof channelBindingSchema>;
export type BindingUpsertInput = z.infer<typeof bindingUpsertInputSchema>;
export const channelDeliverInputSchema = z.object({
  externalChatId: wechatUserIdSchema,
  text: z.string().trim().min(1, "Message text is required.").max(64_000),
  // Silently ignored by iLink sendmessage if unsupported (146re收口 1).
  replyToExternalId: z.string().optional(),
});
export const allowedSenderSchema = z.object({
  userId: wechatUserIdSchema,
  displayName: z.string().trim().max(160).optional(),
  pairedAt: z.string().trim().min(1),
});
export type WeChatAllowedSender = z.infer<typeof allowedSenderSchema>;

export interface WeChatConfig {
  specVersion: string;
  enabled: boolean;
  apiBaseUrl?: string;
  selfChatEnabled: boolean;
  allowedSenders: WeChatAllowedSender[];
  bindings: ChannelBinding[];
}

export interface PairingSessionState {
  code: string;
  expiresAt: string;
}

export type WeChatQrStatus =
  "wait" | "scaned" | "scaned_but_redirect" | "need_verifycode" | "confirmed" | "expired";

export interface QrLoginSessionState {
  status: Exclude<WeChatQrStatus, "confirmed" | "scaned_but_redirect">;
  qrContent: string;
  qrMatrix?: QrMatrixData;
  updatedAt: string;
}

export const configSaveInputSchema = z.object({
  enabled: z.boolean().optional(),
  fields: z.strictObject({
    selfChatEnabled: z.boolean().optional(),
    apiBaseUrl: z.union([z.literal(""), z.null(), apiBaseUrlSchema]).optional(),
  }).optional(),
  secrets: z.strictObject({}).optional(),
});
export const secretRevealInputSchema = z.object({ key: z.string() });
export const authActionInputSchema = z.object({ action: z.enum(["startQr", "cancelQr", "logout"]) });
export type ConfigSaveInput = z.output<typeof configSaveInputSchema>;

export const pairingManageInputSchema = channelPairingInputSchema({
  senderId: allowedSenderSchema.shape.userId, label: allowedSenderSchema.shape.displayName,
});

export const sendTestInputSchema = z.object({
  externalChatId: wechatUserIdSchema,
  text: z.string().trim().min(1).max(2000).optional(),
});
