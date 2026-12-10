import { channelAttachmentSchema, channelAttachmentsSchema, createSocketChannel, socketDeliverySchema, type SocketTiming } from "@shiko-ai/channel-shared/socket";
import { z } from "@vortex-of-ai/ai-tide-core";
import { PLUGIN_MANIFEST } from "./contract.js";
import { discordTransport, snowflake, type DiscordDelivery } from "./transport.js";
import { DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES } from "@vortex-of-ai/ai-law-contracts";

const ids = z.string().trim().max(4096).refine(value => value.split(/[\s,]+/).filter(Boolean).every(id => snowflake.test(id)));
const chatId = z.string().regex(snowflake);
const delivery = socketDeliverySchema(chatId).extend({
  attachments: z.array(z.union([channelAttachmentSchema, z.object({
    filename: z.string().min(1).max(128),
    dataBase64: z.string().max(4 * Math.ceil(DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES / 3)),
    contentType: z.string().optional(),
  }).transform(({ filename, dataBase64, contentType }) => ({
    filename, dataBase64, mimeType: contentType ?? "application/octet-stream", kind: "file" as const,
  }))])).pipe(channelAttachmentsSchema).optional(),
  approvalId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
}).refine(value => Boolean(value.text.trim() || value.attachments?.length || value.approvalId), "请输入消息或附件。");

export function createDiscordPlugin(options: SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string } = {}) {
  return createSocketChannel({
    manifest: PLUGIN_MANIFEST, name: "discord", displayName: "Discord", chatId, textLimit: 2000,
    deliverSchema: delivery satisfies z.ZodType<DiscordDelivery>,
    credentials: {
      botToken: { label: "Bot Token" },
      allowedGuilds: { label: "Allowed Guilds", required: false, schema: ids, description: "以空格或逗号分隔服务器 ID。" },
      allowedChannels: { label: "Allowed Channels", required: false, schema: ids, description: "以空格或逗号分隔频道或 Thread ID。" },
      allowedUsers: { label: "Allowed Users", required: false, schema: ids, description: "以空格或逗号分隔用户 ID。" },
    },
    connect: (io, secrets) => discordTransport(io, secrets, options),
  });
}

export const discordPlugin = createDiscordPlugin();
export default discordPlugin;
