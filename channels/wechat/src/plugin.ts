import { invalidArgument } from "@vortex-of-ai/ai-law-contracts";
import { definePlugin } from "@vortex-of-ai/ai-tide-core";
import { channelProvider } from "@shiko-ai/channel-shared";
import { BOT_TOKEN_SECRET_KEY, AUTH_KEY_SECRET_KEY, PLUGIN_MANIFEST } from "./contract.js";
import { WeChatService } from "./service.js";
import { HttpWeChatTransport, type WeChatTransport } from "./transport.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

import { configSchema, DEFAULT_CONFIG } from "./store.js";

export function createWeChatPlugin({ transport }: { transport?: WeChatTransport } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: "wechat", displayName: "微信（WeChat）", config: DEFAULT_CONFIG, schema: configSchema,
      credentials: [BOT_TOKEN_SECRET_KEY, AUTH_KEY_SECRET_KEY],
      legacyState: ["state.enc.json"],
      create: account => new WeChatService(context, kit.events, account, transport ?? new HttpWeChatTransport(account.fetch)),
    });
    return {
      methods: kit.rpc({
        ...provider.methods,
        "channel.deliver": provider.byAccount(channelDeliverInputSchema, (service, input) => service.deliver(input)),
        "channel.config.save": provider.save(configSaveInputSchema, (service, input) => service.saveConfiguration(input)),
        "channel.secret.reveal": provider.byAccount(secretRevealInputSchema, (service) => { throw invalidArgument("此渠道没有可查看的凭据字段。"); }),
        "channel.auth.action": provider.byAccount(authActionInputSchema, (service, { action }) => {
            if (action === "startQr") return service.startQr();
            if (action === "cancelQr") return service.cancelQr();
            return service.logout();
          }),
        "channel.pairing.manage": provider.byAccount(pairingManageInputSchema, async (service, input) => {
            if (input.action === "start") return service.startPairing();
            if (input.action === "revoke") return service.revokeSender(input.senderId);
            return service.addSender(input.senderId, input.label);
          }),
        "channel.bindings.set": provider.byAccount(bindingsSetInputSchema, (service, { bindings }) => service.setBindings(bindings)),
        "channel.bindings.upsert": provider.byAccount(bindingUpsertInputSchema, (service, input) => service.upsertBinding(input)),
        "channel.bindings.remove": provider.byAccount(bindingRemoveInputSchema, (service, { externalChatId }) => service.removeBinding(externalChatId)),
        "channel.sendTest": provider.byAccount(sendTestInputSchema, (service, { externalChatId, text }) => service.deliver({
            externalChatId, text: text ?? "WeChat 渠道测试消息。",
          }, { skipRouteCheck: true })),
      }),
    };
  });
}

export const wechatPlugin = createWeChatPlugin();
export default wechatPlugin;
