import { DEFAULT_CHANNEL_ACCOUNT_ID } from "@vortex-of-ai/ai-law-contracts";
import { definePlugin } from "@vortex-of-ai/ai-tide-core";
import { channelProvider } from "@shiko-ai/channel-shared";
import { CHANNEL_ACCESS_TOKEN_SECRET_KEY, CHANNEL_SECRET_SECRET_KEY, PLUGIN_MANIFEST } from "./contract.js";
import { LineApi } from "./line-api.js";
import { LineService } from "./service.js";
import {
  authActionInputSchema, bindingRemoveInputSchema, bindingUpsertInputSchema, bindingsSetInputSchema,
  channelDeliverInputSchema, configSaveInputSchema, pairingManageInputSchema, secretRevealInputSchema, sendTestInputSchema,
} from "./types.js";

import { configSchema, DEFAULT_CONFIG } from "./store.js";

export function createLinePlugin({ apiBaseUrl, webhookPort }: { apiBaseUrl?: string; webhookPort?: number } = {}) {
  return definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
    const provider = await channelProvider(context, kit, {
      name: "line", displayName: "LINE", config: DEFAULT_CONFIG, schema: configSchema,
      credentials: [CHANNEL_ACCESS_TOKEN_SECRET_KEY, CHANNEL_SECRET_SECRET_KEY],
      newConfig: accountId => accountId === DEFAULT_CHANNEL_ACCOUNT_ID ? DEFAULT_CONFIG
        : { ...DEFAULT_CONFIG, webhook: { port: 0, path: "/webhook/" + accountId } },
      create: account => new LineService(context, kit.events, account, new LineApi(apiBaseUrl, account.fetch), account.accountId === DEFAULT_CHANNEL_ACCOUNT_ID ? webhookPort : undefined),
    });
    return {
      methods: kit.rpc({
        ...provider.methods,
        "channel.deliver": provider.byAccount(channelDeliverInputSchema, (service, input) => service.deliver(input)),
        "channel.config.save": provider.save(configSaveInputSchema, (service, input) => service.saveConfiguration(input)),
        "channel.secret.reveal": provider.byAccount(secretRevealInputSchema, (service, { key }) => service.revealSecret(key)),
        "channel.auth.action": provider.byAccount(authActionInputSchema, async (service, input) => input.action === "test" ? service.testConnection() : service.syncWebhook(input.params?.endpoint)),
        "channel.pairing.manage": provider.byAccount(pairingManageInputSchema, async (service, input) => {
            if (input.action === "start") return service.startPairing();
            if (input.action === "revoke") return service.revokeSender(input.senderId);
            return service.addSender(input.senderId, input.label);
          }),
        "channel.bindings.set": provider.byAccount(bindingsSetInputSchema, (service, { bindings }) => service.setBindings(bindings)),
        "channel.bindings.upsert": provider.byAccount(bindingUpsertInputSchema, (service, input) => service.upsertBinding(input)),
        "channel.bindings.remove": provider.byAccount(bindingRemoveInputSchema, (service, { externalChatId }) => service.removeBinding(externalChatId)),
        "channel.sendTest": provider.byAccount(sendTestInputSchema, (service, { externalChatId, text }) => service.deliver({
            externalChatId, text: text ?? "LINE 渠道测试消息。",
          }, { skipRouteCheck: true })),
      }),
    };
  });
}

export const linePlugin = createLinePlugin();
export default linePlugin;
