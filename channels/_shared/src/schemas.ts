import { shikoIdSchema, z } from "@vortex-of-ai/ai-tide-core";

const channelRouteTargetSchema = z.object({
  kind: z.literal("secretary"),
  secretaryId: shikoIdSchema.optional(),
});

export function channelBindingSchemas(chatId: z.ZodType<string>, duplicateMessage: string, lookupId = chatId) {
  const channelBindingSchema = z.object({
    externalChatId: chatId,
    label: z.string().trim().max(120).optional(),
    target: channelRouteTargetSchema,
  });
  return {
    channelBindingSchema,
    bindingsSetInputSchema: z.object({
      bindings: z.array(channelBindingSchema).max(200).refine(
        bindings => new Set(bindings.map(({ externalChatId }) => externalChatId)).size === bindings.length,
        duplicateMessage,
      ),
    }),
    bindingUpsertInputSchema: z.object({ previousExternalChatId: lookupId.optional(), binding: channelBindingSchema }),
    bindingRemoveInputSchema: z.object({ externalChatId: lookupId }),
  };
}

export function channelPairingInputSchema<T extends z.ZodRawShape & { senderId: z.ZodType<string> }>(addSender: T) {
  return z.discriminatedUnion("action", [
    z.object({ action: z.literal("start") }),
    z.object({ ...addSender, action: z.literal("addSender") }),
    z.object({ action: z.literal("revoke"), senderId: addSender.senderId }),
  ]);
}
