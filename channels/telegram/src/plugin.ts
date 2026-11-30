import { definePlugin } from "@vortex-of-ai/ai-tide-core";
import { channelProvider } from "@shiko-ai/channel-shared";
import { BOT_TOKEN_SECRET_KEY, PLUGIN_MANIFEST } from "./contract.js";
import { TelegramService } from "./service.js";
import { TelegramApi } from "./telegram-api.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

import { configSchema, DEFAULT_CONFIG } from "./store.js";

export function createTelegramPlugin({ apiBaseUrl }: { apiBaseUrl?: string } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: "telegram", displayName: "Telegram", config: DEFAULT_CONFIG, schema: configSchema,
      credentials: [BOT_TOKEN_SECRET_KEY],
      legacyState: ["telegram-offset.json"],
      create: account => new TelegramService(context, kit.events, account, new TelegramApi(apiBaseUrl, account.fetch)),
    });
    return {
      methods: kit.rpc({
        ...provider.methods,
        "channel.deliver": provider.byAccount(channelDeliverInputSchema, (service, input) => service.deliver(input)),
        "channel.config.save": provider.save(configSaveInputSchema, (service, input) => service.saveConfiguration(input)),
        "channel.secret.reveal": provider.byAccount(secretRevealInputSchema, (service, { key }) => service.revealSecret(key)),
        "channel.auth.action": provider.byAccount(authActionInputSchema, (service) => service.testConnection()),
        "channel.pairing.manage": provider.byAccount(pairingManageInputSchema, async (service, input) => {
            if (input.action === "start") return service.startPairing();
            if (input.action === "revoke") return service.revokeSender(input.senderId);
            return service.addSender(input.senderId, input.label);
          }),
        "channel.bindings.set": provider.byAccount(bindingsSetInputSchema, (service, { bindings }) => service.setBindings(bindings)),
        "channel.bindings.upsert": provider.byAccount(bindingUpsertInputSchema, (service, input) => service.upsertBinding(input)),
        "channel.bindings.remove": provider.byAccount(bindingRemoveInputSchema, (service, { externalChatId }) => service.removeBinding(externalChatId)),
        "channel.sendTest": provider.byAccount(sendTestInputSchema, (service, { externalChatId, text }) => service.deliver({
            externalChatId, text: text ?? "Telegram 渠道测试消息。",
          }, { skipRouteCheck: true })),
      }),
    };
  });
}

export const telegramPlugin = createTelegramPlugin();
export default telegramPlugin;
