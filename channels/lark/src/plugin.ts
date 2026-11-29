import { definePlugin, rpcMethod } from "@vortex-of-ai/ai-tide-core";
import { MAIN_APP_PLUGIN_ID, PLUGIN_MANIFEST } from "./contract.js";
import { LarkApi } from "./lark-api.js";
import { larkWsTransport } from "./lark-ws-transport.js";
import { LarkService } from "./service.js";
import type { LarkTransport } from "./transport.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

const PROVIDER_ACCESS = { kind: "plugin" as const, allowPlugins: [MAIN_APP_PLUGIN_ID] };

export function createLarkPlugin({ transport = larkWsTransport, apiBaseUrl }: { transport?: LarkTransport; apiBaseUrl?: string } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const service = new LarkService(context, kit.events, new LarkApi(apiBaseUrl), transport);
    kit.onDispose(() => service.dispose());
    await service.start();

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
            return service.addSender(input.senderId, input.label, input.privateChatId);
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
            externalChatId, text: text ?? "Lark 渠道测试消息。",
          }, { skipRouteCheck: true }),
        }),
      }),
    };
  });
}

export const larkPlugin = createLarkPlugin();
export default larkPlugin;
