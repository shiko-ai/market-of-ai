import { definePlugin } from "@vortex-of-ai/ai-tide-core";
import { channelProvider } from "@shiko-ai/channel-shared";
import { APP_SECRET_KEY, PLUGIN_MANIFEST } from "./contract.js";
import { LarkApi } from "./lark-api.js";
import { larkWsTransport } from "./lark-ws-transport.js";
import { LarkService } from "./service.js";
import type { LarkTransport } from "./transport.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

import { configSchema, DEFAULT_CONFIG } from "./store.js";

export function createLarkPlugin({ transport = larkWsTransport, apiBaseUrl }: { transport?: LarkTransport; apiBaseUrl?: string } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: "lark", displayName: "Lark / 飞书", config: DEFAULT_CONFIG, schema: configSchema,
      credentials: [APP_SECRET_KEY],
      create: account => new LarkService(context, kit.events, account, new LarkApi(apiBaseUrl, account.fetch), transport),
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
            return service.addSender(input.senderId, input.label, input.privateChatId);
          }),
        "channel.bindings.set": provider.byAccount(bindingsSetInputSchema, (service, { bindings }) => service.setBindings(bindings)),
        "channel.bindings.upsert": provider.byAccount(bindingUpsertInputSchema, (service, input) => service.upsertBinding(input)),
        "channel.bindings.remove": provider.byAccount(bindingRemoveInputSchema, (service, { externalChatId }) => service.removeBinding(externalChatId)),
        "channel.sendTest": provider.byAccount(sendTestInputSchema, (service, { externalChatId, text }) => service.deliver({
            externalChatId, text: text ?? "Lark 渠道测试消息。",
          }, { skipRouteCheck: true })),
      }),
    };
  });
}

export const larkPlugin = createLarkPlugin();
export default larkPlugin;
