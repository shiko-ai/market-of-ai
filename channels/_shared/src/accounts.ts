import { failedPrecondition, invalidArgument, notFound, DEFAULT_CHANNEL_ACCOUNT_ID, type ChannelBinding, type PluginContext } from "@vortex-of-ai/ai-law-contracts";
import { parseWithSchema, readJsonFile, SerialQueue, shikoIdSchema, writeJsonAtomic, z } from "@vortex-of-ai/ai-tide-core";
import { join } from "node:path";
import { ChannelVault } from "./vault.js";
import { channelFetch, createChannelProxyAgent, type ChannelFetch } from "./egress.js";

export interface AccountConfig {
  specVersion: string;
  enabled: boolean;
  bindings: ChannelBinding[];
}

export const accountSelection = z.object({ accountId: shikoIdSchema.optional() });
const labelSchema = z.string().trim().max(120);
const secretaryIdSchema = shikoIdSchema.nullable();
export const accountSettings = accountSelection.extend({
  label: labelSchema.optional(), secretaryId: secretaryIdSchema.optional(), egressNodeId: shikoIdSchema.nullable().optional(),
});
const accountSchema = accountSettings.required({ accountId: true }).extend({
  config: z.looseObject({}),
});
const accountsSchema = z.object({
  specVersion: z.literal("1"),
  accounts: z.array(accountSchema).refine(
    accounts => new Set(accounts.map(({ accountId }) => accountId)).size === accounts.length,
    "Channel account IDs must be unique.",
  ),
});
const version = z.string().regex(/^1(?:\.\d+){0,2}$/);

type AccountRecord<C> = Omit<z.infer<typeof accountSchema>, "config"> & { config: C };
type AccountSettings = Omit<z.infer<typeof accountSettings>, "accountId">;

export function legacyBindings<T>(schema: z.ZodType<T>) {
  return z.preprocess(raw => Array.isArray(raw) ? raw.filter(binding => binding?.target?.kind !== "group") : raw, schema);
}

function bindingOwners(bindings: ChannelBinding[]) {
  return new Set(bindings.flatMap(({ target }) => target.secretaryId ? [target.secretaryId] : []));
}

function clearBindingOwners(bindings: ChannelBinding[]): ChannelBinding[] {
  return bindings.map(binding => ({ ...binding, target: { kind: "secretary" } }));
}

export class ChannelAccountStore<C extends AccountConfig> {
  private accounts = new Map<string, AccountRecord<C>>();
  private readonly queue = new SerialQueue();

  constructor(private readonly file: string, private readonly schema: z.ZodType<C>) {}

  async initialize(recoverLegacy: () => Promise<C | undefined>) {
    const raw = await readJsonFile<unknown>(this.file).catch(error => {
      if (error instanceof SyntaxError) throw invalidArgument("渠道配置不是有效的 JSON。");
      throw error;
    });
    if (raw && typeof raw === "object" && "accounts" in raw) {
      for (const record of parseWithSchema(accountsSchema, raw, "渠道账号").accounts) {
        this.accounts.set(record.accountId, { ...record, config: parseWithSchema(this.schema, record.config, "渠道配置") });
      }
    } else {
      if (raw !== undefined) parseWithSchema(z.object({ specVersion: version }), raw, "旧渠道配置");
      const config = raw === undefined ? await recoverLegacy() : parseWithSchema(this.schema, raw, "旧渠道配置");
      if (config) {
        const owners = bindingOwners(config.bindings);
        // Retain ambiguous legacy assignments for review without routing to multiple secretaries.
        const migrated = owners.size > 1
          ? { ...config, legacySecretaryBindings: config.bindings, bindings: clearBindingOwners(config.bindings) } : config;
        await this.update(DEFAULT_CHANNEL_ACCOUNT_ID, () => ({
          accountId: DEFAULT_CHANNEL_ACCOUNT_ID,
          secretaryId: owners.size > 1 ? null : owners.values().next().value,
          config: migrated,
        }));
      }
    }
    return [...this.accounts.keys()];
  }

  get(accountId: string) { return this.accounts.get(accountId); }

  update(accountId: string, change: (previous: AccountRecord<C> | undefined) => AccountRecord<C> | undefined) {
    return this.queue.run(async () => {
      const next = new Map(this.accounts), record = change(next.get(accountId));
      if (record) next.set(accountId, { ...record, config: this.schema.parse(record.config) });
      else next.delete(accountId);
      await writeJsonAtomic(this.file, { specVersion: "1", accounts: [...next.values()] });
      this.accounts = next;
    });
  }
}

export class ChannelAccount<C extends AccountConfig> {
  readonly dataDir: string;
  readonly vault: ChannelVault;
  private egressSave?: Promise<void>;

  constructor(private readonly context: PluginContext, private readonly store: ChannelAccountStore<C>,
    readonly accountId: string, private readonly changed: (accountId: string) => void) {
    this.dataDir = join(context.dataDir, "accounts", accountId);
    this.vault = new ChannelVault(context, accountId);
  }

  private get record() {
    const record = this.store.get(this.accountId);
    if (!record) throw notFound("渠道账号不存在。", { accountId: this.accountId });
    return record;
  }

  get config() { return this.record.config; }

  private readonly readEgressNodeId = async () => {
    await this.egressSave;
    return this.record.egressNodeId;
  };

  readonly fetch: ChannelFetch = (url, init) => channelFetch(this.context.host, this.readEgressNodeId, url, init);

  proxyAgent(signal: AbortSignal) {
    return createChannelProxyAgent(this.context.host, this.readEgressNodeId, signal);
  }

  get metadata() {
    const { accountId, label, secretaryId, egressNodeId } = this.record;
    return { accountId, ...(label === undefined ? {} : { label }), ...(secretaryId === undefined ? {} : { secretaryId }),
      ...(egressNodeId === undefined ? {} : { egressNodeId }) };
  }

  async saveConfig(config: C) {
    await this.store.update(this.accountId, record => {
      if (!record) throw notFound("渠道账号不存在。", { accountId: this.accountId });
      const owners = bindingOwners(config.bindings);
      if (owners.size > 1 || (owners.size > 0 && record.secretaryId !== undefined && !owners.has(record.secretaryId ?? ""))) {
        throw failedPrecondition("每个外部渠道账号只能绑定一位秘书。请先设置账号归属。");
      }
      return { ...record, config };
    });
  }

  async updateSettings({ label, secretaryId, egressNodeId }: AccountSettings) {
    if (label === undefined && secretaryId === undefined && egressNodeId === undefined) return;
    await this.store.update(this.accountId, record => {
      if (!record) throw notFound("渠道账号不存在。", { accountId: this.accountId });
      const rebind = secretaryId !== undefined && record.secretaryId !== secretaryId;
      return {
        ...record, ...(label === undefined ? {} : { label: label || undefined }),
        ...(secretaryId === undefined ? {} : { secretaryId }),
        ...(egressNodeId === undefined ? {} : { egressNodeId }),
        config: rebind ? { ...record.config, bindings: clearBindingOwners(record.config.bindings) } : record.config,
      };
    });
    this.changed(this.accountId);
  }

  async saveSettings(settings: AccountSettings, saveConfig: () => void | Promise<void>) {
    const { egressNodeId } = settings;
    const routeChanged = egressNodeId !== undefined && egressNodeId !== (this.record.egressNodeId ?? null);
    let finishEgressSave: (() => void) | undefined;
    // Startup from saveConfig can begin while the account settings are still being written.
    if (routeChanged) this.egressSave = new Promise(resolve => { finishEgressSave = resolve; });
    try {
      await saveConfig();
      await this.updateSettings(settings);
      return routeChanged;
    } finally {
      this.egressSave = undefined;
      finishEgressSave?.();
    }
  }
}
