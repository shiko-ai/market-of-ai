import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  alreadyExists, CHANNEL_BINDINGS_CHANGED_EVENT, DEFAULT_CHANNEL_ACCOUNT_ID, notFound,
  type ChannelAccountStatus, type ChannelConfigGetResponse, type ChannelStatusResponse, type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { resolveShikoHome } from "@vortex-of-ai/ai-scroll-spec";
import { KeyedSerialQueue, shikoIdSchema, z } from "@vortex-of-ai/ai-tide-core";
import { rpcMethod, type PluginServiceKit } from "@vortex-of-ai/ai-tide-core/plugin";
import { accountSelection, accountSettings, ChannelAccount, ChannelAccountStore, type AccountConfig } from "./accounts.js";
import type { ChannelBindingRegistry } from "./bindings.js";
import type { channelBindingSchemas } from "./schemas.js";
import { ChannelVault, clearState, migrateLegacyState, statePathInfo } from "./vault.js";

const access = { kind: "plugin" as const, allowPlugins: ["shiko.as-ai-has-written"] };
export const PERMANENT_BRIDGE_ERRORS: ReadonlySet<string> = new Set(["NOT_FOUND", "INVALID_ARGUMENT", "FORBIDDEN", "FAILED_PRECONDITION"]);

export type ProviderConfiguration = Omit<ChannelConfigGetResponse, "accountId" | "label" | "secretaryId">;

type AccountService = {
  bindings: Pick<ChannelBindingRegistry<AccountConfig>, "set" | "upsert" | "remove">;
  start(): void | Promise<void>;
  dispose(): void | Promise<void>;
  egressChanged?(): void | Promise<void>;
  status(): Pick<ChannelAccountStatus, "state" | "accountLabel" | "lastError">;
  configuration(): Promise<ProviderConfiguration>;
};

type ProviderOptions<C extends AccountConfig, S extends AccountService> = {
  name: string;
  displayName: string;
  config: C;
  schema: z.ZodType<C>;
  bindingSchemas: ReturnType<typeof channelBindingSchemas>;
  credentials: readonly string[];
  legacyState?: readonly string[];
  newConfig?(accountId: string): C;
  create(account: ChannelAccount<C>): S;
};

export async function channelProvider<C extends AccountConfig, S extends AccountService>(
  context: PluginContext, kit: PluginServiceKit, options: ProviderOptions<C, S>,
) {
  const { pluginId, dataDir } = context, { bindingSchemas, credentials, legacyState = [] } = options;
  const descriptor = { pluginId, displayName: options.displayName, nodeId: "local" };
  const store = new ChannelAccountStore(join(resolveShikoHome(context.homeDir), "channels", options.name + ".json"), options.schema);
  const runtimes = new Map<string, { account: ChannelAccount<C>; service: S; deleting?: boolean }>();
  const changes = new KeyedSerialQueue();
  const changed = (accountId: string, deleted = false) =>
    kit.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { accountId, ...(deleted ? { deleted } : {}) });

  function get(accountId: string) {
    const runtime = runtimes.get(accountId);
    if (!runtime || runtime.deleting) throw notFound("渠道账号不存在或正在删除。", { accountId });
    return runtime;
  }

  async function start(accountId: string) {
    const account = new ChannelAccount(context, store, accountId, changed);
    if (accountId === DEFAULT_CHANNEL_ACCOUNT_ID) await migrateLegacyState(dataDir, account.dataDir, legacyState);
    const service = options.create(account);
    runtimes.set(accountId, { account, service });
    await service.start();
    return runtimeStatus({ account, service });
  }

  function runtimeStatus({ account, service, deleting }: { account: ChannelAccount<C>; service: S; deleting?: boolean }): ChannelAccountStatus {
    return {
      ...account.metadata, enabled: !deleting && account.config.enabled, ...service.status(),
      ...(deleting ? { state: "stopped" as const } : {}),
      bindings: account.config.bindings.map(({ externalChatId, target }) => ({ externalChatId, target })),
    };
  }

  async function recoverLegacy() {
    const paths = await Promise.all(legacyState.map(name => statePathInfo(join(dataDir, name))));
    if (paths.some(Boolean) || await new ChannelVault(context, DEFAULT_CHANNEL_ACCOUNT_ID).hasLegacy(credentials)) return options.config;
  }

  kit.onDispose(async () => { await Promise.all([...runtimes.values()].map(({ service }) => service.dispose())); });
  await Promise.all((await store.initialize(recoverLegacy)).map(start));

  function byAccount<I extends object, R>(schema: z.ZodType<I>, handler: (service: S, input: I) => R | Promise<R>) {
    return rpcMethod({ access, input: z.intersection(accountSelection, schema),
      handler: input => handler(get(input.accountId ?? DEFAULT_CHANNEL_ACCOUNT_ID).service, input),
    });
  }

  function save<I extends object>(schema: z.ZodType<I>, handler: (service: S, input: I) => void | Promise<void>) {
    return rpcMethod({
      access, input: z.intersection(accountSettings, schema),
      handler: input => {
        const accountId = input.accountId ?? DEFAULT_CHANNEL_ACCOUNT_ID;
        return changes.run(accountId, async () => {
          const { account, service } = get(accountId);
          if (await account.saveSettings(input, () => handler(service, input))) await service.egressChanged?.();
        });
      },
    });
  }

  const status = rpcMethod({ access, handler: (): ChannelStatusResponse =>
    ({ ...descriptor, accounts: [...runtimes.values()].map(runtimeStatus) }),
  });
  const methods = {
    "channel.status": status,
    "channel.accounts.list": status,
    "channel.accounts.create": rpcMethod({
      access, input: accountSettings.extend({ enabled: z.boolean().optional() }),
      handler: ({ accountId = "account-" + randomUUID(), label, secretaryId = null, enabled = false, egressNodeId }) =>
        changes.run(accountId, async () => {
          if (store.get(accountId)) throw alreadyExists("渠道账号已存在。", { accountId });
          const config = options.newConfig?.(accountId) ?? options.config;
          await store.update(accountId, () => ({ accountId, label, secretaryId, egressNodeId, config: { ...config, enabled } }));
          const account = await start(accountId);
          changed(accountId);
          return { account };
        }),
    }),
    "channel.accounts.delete": rpcMethod({
      access, input: z.object({ accountId: shikoIdSchema }),
      handler: ({ accountId }) => changes.run(accountId, async () => {
        if (!store.get(accountId)) return { deleted: true as const, accountId };
        const runtime = runtimes.get(accountId);
        const account = runtime?.account ?? new ChannelAccount(context, store, accountId, changed);
        if (runtime) {
          runtime.deleting = true;
          await runtime.service.dispose();
        }
        if (account.config.enabled) await account.saveConfig({ ...account.config, enabled: false });
        await Promise.all(credentials.map(name => account.vault.delete(name)));
        await clearState(dataDir, account.dataDir, accountId === DEFAULT_CHANNEL_ACCOUNT_ID ? legacyState : []);
        await store.update(accountId, () => undefined);
        runtimes.delete(accountId);
        changed(accountId, true);
        return { deleted: true as const, accountId };
      }),
    }),
    "channel.account.bindSecretary": rpcMethod({
      access, input: accountSettings.required({ secretaryId: true }).omit({ label: true, egressNodeId: true }),
      handler: ({ accountId = DEFAULT_CHANNEL_ACCOUNT_ID, secretaryId }) => changes.run(accountId, async () => {
        await get(accountId).account.updateSettings({ secretaryId });
        return { accountId, secretaryId };
      }),
    }),
    "channel.bindings.set": byAccount(bindingSchemas.bindingsSetInputSchema, (service, { bindings }) => service.bindings.set(bindings)),
    "channel.bindings.upsert": byAccount(bindingSchemas.bindingUpsertInputSchema, (service, input) => service.bindings.upsert(input)),
    "channel.bindings.remove": byAccount(bindingSchemas.bindingRemoveInputSchema, (service, { externalChatId }) => service.bindings.remove(externalChatId)),
    "channel.config.get": rpcMethod({
      access, input: accountSelection,
      handler: async ({ accountId = DEFAULT_CHANNEL_ACCOUNT_ID }): Promise<ChannelConfigGetResponse> => {
        const { account, service } = get(accountId);
        return { ...await service.configuration(), ...account.metadata };
      },
    }),
  };
  return { methods, byAccount, save };
}
