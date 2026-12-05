import type { HarnessMessagePart } from "@vortex-of-ai/ai-law-contracts";
import { limitToolFields } from "@vortex-of-ai/ai-tide-core";

type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;
type Row = Record<string, unknown>;

export interface PendingToolCall {
  part: ToolPart;
  nativeId?: string;
  single: boolean;
  step?: number;
}

function nativeId(primary: unknown, secondary: unknown): string | null | undefined {
  if (primary != null && secondary != null && primary !== secondary) return null;
  const id = primary ?? secondary;
  if (id == null) return;
  return typeof id === "string" && id.trim() ? id : null;
}

export function displayTranscriptValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function plannerToolCalls(row: Row, id: string): PendingToolCall[] | undefined {
  if (row.tool_calls === undefined) return [];
  if (!Array.isArray(row.tool_calls)) return;
  const step = typeof row.step_index === "number" ? row.step_index : undefined;
  const stepId = step === undefined ? id : `step-${step}`;
  const calls: PendingToolCall[] = [];
  const seen = new Set<string>();
  for (const [index, value] of row.tool_calls.entries()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const call = value as Row;
    const identifier = nativeId(call.id, call.call_id);
    if (identifier === null || typeof call.name !== "string" || !call.name.trim() || (identifier && seen.has(identifier))) return;
    if (identifier) seen.add(identifier);
    calls.push({
      nativeId: identifier,
      single: row.tool_calls.length === 1,
      step,
      part: limitToolFields({ type: "tool", status: "running", callId: identifier ?? `${stepId}:tool:${index}`,
        name: call.name, input: displayTranscriptValue(call.args) }),
    });
  }
  return calls;
}

export function genericToolStatus(row: Row): "completed" | "error" | undefined {
  if (row.status === "ERROR" || (typeof row.error === "string" && row.error.trim())) return "error";
  if (row.status === "DONE" && !row.error) return "completed";
}

export function isUniqueUnlinkedResult(rows: readonly Row[], index: number): boolean {
  if (rows[index - 1]?.type !== "PLANNER_RESPONSE") return false;
  for (let next = index + 1; next < rows.length; next++) {
    const type = rows[next].type;
    if (type === "PLANNER_RESPONSE" || type === "USER_INPUT" || type === "SYSTEM_MESSAGE") break;
    if (type === "GENERIC" || (typeof type === "string" && type.startsWith("TOOL_"))) return false;
  }
  return true;
}

export function takeGenericToolResult(row: Row, pending: PendingToolCall[], allowUnlinked: boolean) {
  const resultId = nativeId(row.tool_call_id, row.call_id);
  if (resultId === null || (resultId === undefined && !allowUnlinked)) return;
  // Original batch size matters even after some explicitly identified results arrive.
  const index = resultId === undefined
    ? pending.findIndex(call => call.single && (call.step === undefined || row.step_index === call.step + 1))
    : pending.findIndex(call => call.nativeId === resultId);
  if (index < 0) return;
  const status = genericToolStatus(row);
  if (!status) {
    if (resultId === undefined) pending.splice(index, 1);
    return;
  }
  const [call] = pending.splice(index, 1);
  const resultName = row.tool_name ?? row.name;
  if (resultName != null && resultName !== call.part.name) return;
  return {
    call, status,
    part: limitToolFields({ ...call.part, status, output: displayTranscriptValue(row.output ?? row.error ?? row.content ?? row.text) }),
  };
}
