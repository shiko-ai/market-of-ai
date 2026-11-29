import { definePlugin, rpcMethod } from "@vortex-of-ai/ai-tide-core";
import { MAIN_APP_PLUGIN_ID, PLUGIN_MANIFEST } from "./contract.js";
import { TelegramService } from "./service.js";
import { TelegramStore } from "./store.js";
import { TelegramApi } from "./telegram-api.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

const PROVIDER_ACCESS = { kind: "plugin" as const, allowPlugins: [MAIN_APP_PLUGIN_ID] };

export function createTelegramPlugin({ apiBaseUrl }: { apiBaseUrl?: string } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const store = new TelegramStore(context);
    const api = new TelegramApi(apiBaseUrl);
    const service = new TelegramService(context, kit.events, store, api, await store.readConfig());
    kit.onDispose(() => service.dispose());
    service.start();

    return {
      methods: kit.rpc({
        "channel.status": rpcMethod({ access: PROVIDER_ACCESS, handler: () => service.status() }),
        "channel.deliver": rpcMethod({
          access: PROVIDER_ACCESS, input: channelDeliverInputSchema, handler: (input) => service.deliver(input),
        }),
        "channel.config.get": rpcMethod({ access: PROVIDER_ACCESS, handler: () => service.configuration() }),
        "channel.config.save": rpcMethod({
          access: PROVIDER_ACCESS, input: configSaveInputSchema, handler: (input) => service.saveConfiguration(input),
        }),
        "channel.secret.reveal": rpcMethod({
          access: PROVIDER_ACCESS, input: secretRevealInputSchema, handler: ({ key }) => service.revealSecret(key),
        }),
        "channel.auth.action": rpcMethod({
          access: PROVIDER_ACCESS, input: authActionInputSchema,
          handler: () => service.testConnection(),
        }),
        "channel.pairing.manage": rpcMethod({
          access: PROVIDER_ACCESS, input: pairingManageInputSchema, handler: async (input) => {
            if (input.action === "start") return service.startPairing();
            if (input.action === "revoke") return service.revokeSender(input.senderId);
            return service.addSender(input.senderId, input.label);
          },
        }),
        "channel.bindings.set": rpcMethod({
          access: PROVIDER_ACCESS, input: bindingsSetInputSchema, handler: ({ bindings }) => service.setBindings(bindings),
        }),
        "channel.bindings.upsert": rpcMethod({
          access: PROVIDER_ACCESS, input: bindingUpsertInputSchema, handler: (input) => service.upsertBinding(input),
        }),
        "channel.bindings.remove": rpcMethod({
          access: PROVIDER_ACCESS, input: bindingRemoveInputSchema, handler: ({ externalChatId }) => service.removeBinding(externalChatId),
        }),
        "channel.sendTest": rpcMethod({
          access: PROVIDER_ACCESS, input: sendTestInputSchema,
          handler: ({ externalChatId, text }) => service.deliver({
            externalChatId, text: text ?? "Telegram 渠道测试消息。",
          }, { skipRouteCheck: true }),
        }),
      }),
    };
  });
}

export const telegramPlugin = createTelegramPlugin();
export default telegramPlugin;
