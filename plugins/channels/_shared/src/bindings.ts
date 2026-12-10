import { alreadyExists, CHANNEL_BINDINGS_CHANGED_EVENT, notFound, type ChannelBinding, type ChannelRouteTarget } from "@vortex-of-ai/ai-law-contracts";
import type { PluginEventBus } from "@vortex-of-ai/ai-tide-core/plugin";
import type { AccountConfig, ChannelAccount } from "./accounts.js";

type BindingOptions = {
  run(work: () => Promise<void>): Promise<void>;
  changed(): void;
  duplicate: string;
  missing: string;
  checkDuplicateFirst?: boolean;
  requirePrevious?: boolean;
  validate?(bindings: ChannelBinding[]): void;
};

export class ChannelBindingRegistry<C extends AccountConfig> {
  constructor(
    private readonly account: ChannelAccount<C>,
    private readonly events: PluginEventBus,
    private readonly options: BindingOptions,
  ) {}

  find(externalChatId: string) {
    return this.account.config.bindings.find(binding => binding.externalChatId === externalChatId);
  }

  matchesTarget(externalChatId: string, target: ChannelRouteTarget, secretaryId?: string | null): boolean {
    const current = this.find(externalChatId)?.target;
    return this.account.config.enabled && this.account.metadata.secretaryId === secretaryId
      && current?.kind === target.kind && current.secretaryId === target.secretaryId;
  }

  withDefault(externalChatId?: string): ChannelBinding[] {
    const { bindings } = this.account.config;
    return externalChatId && !this.find(externalChatId)
      ? [...bindings, { externalChatId, target: { kind: "secretary" } }]
      : bindings;
  }

  without(externalChatId?: string): ChannelBinding[] {
    return this.account.config.bindings.filter(binding => binding.externalChatId !== externalChatId);
  }

  emitChanged(): void {
    const { accountId, config } = this.account;
    this.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { accountId, bindings: config.bindings });
  }

  set(bindings: ChannelBinding[]) {
    return this.update(() => bindings);
  }

  upsert({ binding, previousExternalChatId }: { binding: ChannelBinding; previousExternalChatId?: string }) {
    return this.update(() => {
      const { externalChatId } = binding;
      const previous = previousExternalChatId ?? externalChatId;
      const bindings = [...this.account.config.bindings];
      const index = bindings.findIndex(row => row.externalChatId === previous);
      const renaming = previous !== externalChatId;
      const duplicate = renaming && this.find(externalChatId);
      if (duplicate && this.options.checkDuplicateFirst) throw alreadyExists(this.options.duplicate);
      if (index < 0 && (renaming || (previousExternalChatId !== undefined && this.options.requirePrevious))) {
        throw notFound(this.options.missing);
      }
      if (duplicate) throw alreadyExists(this.options.duplicate);
      if (index < 0) bindings.push(binding);
      else bindings[index] = binding;
      return bindings;
    });
  }

  remove(externalChatId: string) {
    return this.update(() => this.without(externalChatId));
  }

  private update(edit: () => ChannelBinding[]): Promise<void> {
    return this.options.run(async () => {
      const bindings = edit();
      this.options.validate?.(bindings);
      await this.account.saveConfig({ ...this.account.config, bindings });
      this.options.changed();
    });
  }
}
