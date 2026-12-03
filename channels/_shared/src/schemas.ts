import { shikoIdSchema, z } from "@vortex-of-ai/ai-tide-core";
import { uniqueById } from "./pairing.js";

const channelRouteTargetSchema = z.object({
  kind: z.literal("secretary"),
  secretaryId: shikoIdSchema.optional(),
});

export function channelBindingSchemas(chatId: z.ZodType<string>, duplicateMessage: string, legacyId?: z.ZodType<string>) {
  const channelBindingSchema = z.object({
    externalChatId: chatId,
    label: z.string().trim().max(120).optional(),
    target: channelRouteTargetSchema,
  });
  const stored = legacyId ? channelBindingSchema.extend({ externalChatId: legacyId }) : channelBindingSchema;
  return {
    storedBindingsSchema: z.preprocess(
      raw => Array.isArray(raw) ? raw.filter(binding => binding?.target?.kind !== "group") : raw,
      z.array(stored).default([]).transform(rows =>
        uniqueById(legacyId ? rows.filter(row => chatId.safeParse(row.externalChatId).success) : rows, row => row.externalChatId)),
    ),
    bindingsSetInputSchema: z.object({
      bindings: z.array(channelBindingSchema).max(200).refine(
        bindings => new Set(bindings.map(({ externalChatId }) => externalChatId)).size === bindings.length,
        duplicateMessage,
      ),
    }),
    bindingUpsertInputSchema: z.object({ previousExternalChatId: chatId.optional(), binding: channelBindingSchema }),
    bindingRemoveInputSchema: z.object({ externalChatId: chatId }),
  };
}

export function channelPairingInputSchema<T extends z.ZodRawShape & { senderId: z.ZodType<string> }>(addSender: T) {
  return z.discriminatedUnion("action", [
    z.object({ action: z.literal("start") }),
    z.object({ ...addSender, action: z.literal("addSender") }),
    z.object({ action: z.literal("revoke"), senderId: addSender.senderId }),
  ]);
}
