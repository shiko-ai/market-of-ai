import { invalidArgument } from "@vortex-of-ai/ai-law-contracts";
import { definePlugin, rpcMethod } from "@vortex-of-ai/ai-tide-core";
import { BaileysTransport } from "./baileys-transport.js";
import { MAIN_APP_PLUGIN_ID, PLUGIN_MANIFEST } from "./contract.js";
import { WhatsAppService } from "./service.js";
import type { WhatsAppTransport } from "./transport.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

const PROVIDER_ACCESS = { kind: "plugin" as const, allowPlugins: [MAIN_APP_PLUGIN_ID] };

export function createWhatsAppPlugin({ transport = new BaileysTransport() }: { transport?: WhatsAppTransport } = {}) {
  return definePlugin(PLUGIN_MANIFEST, (context, kit) => {
    const service = new WhatsAppService(context, kit.events, transport);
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
          access: PROVIDER_ACCESS, input: secretRevealInputSchema, handler: () => { throw invalidArgument("此渠道没有可查看的凭据字段。"); },
        }),
        "channel.auth.action": rpcMethod({
          access: PROVIDER_ACCESS, input: authActionInputSchema,
          handler: (input) => {
            if (input.action === "startQr") return service.startQr();
            if (input.action === "startCode") return service.startCode(input.params.phoneNumber);
            return service.logout();
          },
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
            externalChatId, text: text ?? "WhatsApp 渠道测试消息。",
          }, { skipRouteCheck: true }),
        }),
      }),
    };
  });
}

export const whatsappPlugin = createWhatsAppPlugin();
export default whatsappPlugin;
