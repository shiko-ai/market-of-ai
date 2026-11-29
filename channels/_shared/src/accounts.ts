import { isValidShikoId, type ChannelConnectionState } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile, SerialQueue, shikoIdSchema, writeJsonAtomic, z } from "@vortex-of-ai/ai-tide-core";

export const DEFAULT_ACCOUNT_ID = "default";

const configSchema = z.looseObject({ specVersion: z.string().regex(/^1(?:\.\d+){0,2}$/) });
const accountSchema = z.strictObject({
  accountId: shikoIdSchema,
  config: configSchema,
  secretaryId: shikoIdSchema.nullable().optional(),
});
const accountsSchema = z.strictObject({
  specVersion: z.literal("1"),
  accounts: z.array(accountSchema).refine(
    accounts => new Set(accounts.map(({ accountId }) => accountId)).size === accounts.length,
    "Channel account IDs must be unique.",
  ),
});

export type ChannelAccount = z.infer<typeof accountSchema>;
export type ChannelAccountChange =
  | { kind: "accounts"; accountId: string }
  | { kind: "state"; accountId: string; state: ChannelConnectionState };

export function accountVaultKey(accountId: string, key: string): string {
  return shikoIdSchema.parse(accountId) + ":" + key;
}

function fromLegacy(config: ChannelAccount["config"]): ChannelAccount {
  const bindings = z.looseObject({
    bindings: z.array(z.object({
      target: z.object({ kind: z.string(), secretaryId: z.unknown().optional() }),
    })),
  }).safeParse(config);
  const targets = (bindings.success ? bindings.data.bindings : []).flatMap(({ target }) =>
    target.kind === "secretary" ? [target.secretaryId] : [],
  );
  const secretaryId = targets[0];
  // A legacy account with conflicting routes needs an explicit choice. Keep all old settings.
  return {
    accountId: DEFAULT_ACCOUNT_ID,
    config,
    ...(isValidShikoId(secretaryId) && targets.every(id => id === secretaryId) ? { secretaryId } : {}),
  };
}

export class ChannelAccountStore {
  private readonly queue = new SerialQueue();

  constructor(
    private readonly file: string,
    private readonly broadcast: (change: ChannelAccountChange) => void,
  ) {}

  private async load(): Promise<ChannelAccount[]> {
    const value = await readJsonFile<unknown>(this.file);
    if (value === undefined) return [];
    if (value && typeof value === "object" && "accounts" in value) return accountsSchema.parse(value).accounts;
    const account = fromLegacy(configSchema.parse(value));
    await this.write([account]);
    return [account];
  }

  private write(accounts: ChannelAccount[]) {
    return writeJsonAtomic(this.file, { specVersion: "1", accounts });
  }

  list() {
    return this.queue.run(() => this.load());
  }

  update(accountId: string, change: (previous: ChannelAccount | undefined) => Omit<ChannelAccount, "accountId"> | undefined) {
    return this.queue.run(async () => {
      shikoIdSchema.parse(accountId);
      const accounts = await this.load();
      const index = accounts.findIndex(account => account.accountId === accountId);
      const next = change(accounts[index]);
      const account = next && accountSchema.parse({ ...next, accountId });
      if (account) {
        if (index === -1) accounts.push(account);
        else accounts[index] = account;
      } else {
        if (index === -1) return;
        accounts.splice(index, 1);
      }
      await this.write(accounts);
      this.broadcast({ kind: "accounts", accountId });
      return account;
    });
  }

  stateChanged(accountId: string, state: ChannelConnectionState) {
    this.broadcast({ kind: "state", accountId: shikoIdSchema.parse(accountId), state });
  }
}
