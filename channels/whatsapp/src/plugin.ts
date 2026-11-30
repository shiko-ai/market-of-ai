import { invalidArgument } from "@vortex-of-ai/ai-law-contracts";
import { definePlugin } from "@vortex-of-ai/ai-tide-core";
import { channelProvider } from "@shiko-ai/channel-shared";
import { BaileysTransport } from "./baileys-transport.js";
import { AUTH_KEY_SECRET_NAME, PLUGIN_MANIFEST } from "./contract.js";
import { WhatsAppService } from "./service.js";
import type { WhatsAppTransport } from "./transport.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

import { configSchema, DEFAULT_CONFIG } from "./store.js";

export function createWhatsAppPlugin({ transport }: { transport?: WhatsAppTransport } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: "whatsapp", displayName: "WhatsApp", config: DEFAULT_CONFIG, schema: configSchema,
      credentials: [AUTH_KEY_SECRET_NAME],
      legacyState: ["auth"],
      create: account => new WhatsAppService(context, kit.events, account, transport ?? new BaileysTransport(signal => account.proxyAgent(signal))),
    });
    return {
      methods: kit.rpc({
        ...provider.methods,
        "channel.deliver": provider.byAccount(channelDeliverInputSchema, (service, input) => service.deliver(input)),
        "channel.config.save": provider.save(configSaveInputSchema, (service, input) => service.saveConfiguration(input)),
        "channel.secret.reveal": provider.byAccount(secretRevealInputSchema, (service) => { throw invalidArgument("此渠道没有可查看的凭据字段。"); }),
        "channel.auth.action": provider.byAccount(authActionInputSchema, (service, input) => {
            if (input.action === "startQr") return service.startQr();
            if (input.action === "startCode") return service.startCode(input.params.phoneNumber);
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
            externalChatId, text: text ?? "WhatsApp 渠道测试消息。",
          }, { skipRouteCheck: true })),
      }),
    };
  });
}

export const whatsappPlugin = createWhatsAppPlugin();
export default whatsappPlugin;
