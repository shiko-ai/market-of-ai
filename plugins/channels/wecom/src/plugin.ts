import { createSocketChannel, socketDeliverySchema, type SocketTiming } from "@shiko-ai/channel-shared/socket";
import { z } from "@vortex-of-ai/ai-tide-core";
import { PLUGIN_MANIFEST } from "./contract.js";
import { wecomChatId, wecomTransport } from "./transport.js";

const chatId = z.string().regex(wecomChatId);
const deliverSchema = socketDeliverySchema(chatId).refine(input => Boolean(input.text.trim() || input.attachments?.length), "请输入企业微信消息。");

export function createWecomPlugin(options: SocketTiming & { gatewayUrl?: string } = {}) {
  return createSocketChannel({
    manifest: PLUGIN_MANIFEST, name: "wecom", displayName: "企业微信", chatId, deliverSchema, textLimit: 20_480, utf8Limit: true,
    credentials: { botId: { label: "Bot ID" }, secret: { label: "长连接 Secret" } },
    connect: (io, secrets) => wecomTransport(io, secrets, options),
  });
}

export const wecomPlugin = createWecomPlugin();
export default wecomPlugin;
