import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";

export const QUESTION_TOOL_WARN_DELAY_MS = 1_500;
const QUESTION_TOOL_RE = /(?:^|[:./])(?:ask_question|AskUserQuestion)$/i;

export function isBlockingQuestionTool(name: string): boolean {
  return QUESTION_TOOL_RE.test(name.trim());
}

function extractQuestionLines(rawInput?: string): string[] {
  if (!rawInput?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    const fallback = rawInput.replace(/\s+/g, " ").trim();
    return fallback ? [fallback.slice(0, 240)] : [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  const list = Array.isArray(record.questions)
    ? record.questions
    : typeof record.question === "string" ? [record] : [];
  const lines: string[] = [];
  for (const [index, entry] of list.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const text = typeof item.question === "string" ? item.question.trim() : "";
    if (!text) continue;
    const prefix = list.length > 1 ? `${index + 1}. ` : "";
    lines.push(`${prefix}${text}`);
    if (Array.isArray(item.options)) {
      const options = item.options.flatMap((option) => {
        if (typeof option === "string" && option.trim()) return [option.trim()];
        if (option && typeof option === "object" && !Array.isArray(option)) {
          const row = option as Record<string, unknown>;
          const label = typeof row.label === "string" ? row.label.trim()
            : typeof row.title === "string" ? row.title.trim() : "";
          const desc = typeof row.description === "string" ? row.description.trim() : "";
          if (label) return [desc ? `${label}（${desc}）` : label];
        }
        return [];
      });
      if (options.length) lines.push(`选项：${options.map((opt, i) => `${i + 1}) ${opt}`).join("；")}`);
    }
  }
  return lines;
}

export function formatBlockingQuestionNotice(toolName: string, rawInput: string | undefined, clientName: string): string {
  const detail = extractQuestionLines(rawInput);
  const header = `${clientName} 正在原生窗口等待交互式提问（${toolName}）确认，Shiko 内无法直接点选原生弹窗。`;
  const guide = "请前往 Antigravity 原生窗口确认。";
  return detail.length ? `${header}\n${detail.join("\n")}\n${guide}` : `${header}${guide}`;
}

type ToolUpdateInput = { messageId: string; callId?: string; name: string; status: string; input?: string };

export class BlockingQuestionWatchdog {
  private readonly pending = new Map<string, { messageId: string; name: string; input?: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly notified = new Set<string>();

  constructor(
    private readonly emit: (event: HarnessTurnEvent) => void,
    private readonly clientName: string,
    private readonly delayMs = QUESTION_TOOL_WARN_DELAY_MS,
  ) {}

  observeToolUpdate({ messageId, callId, name, status, input }: ToolUpdateInput): void {
    const key = callId ?? `${messageId}:${name}`;
    if (status === "completed" || status === "error") {
      const existing = this.pending.get(key);
      if (existing) {
        clearTimeout(existing.timer);
        this.pending.delete(key);
      }
      if (existing || isBlockingQuestionTool(name)) this.notified.add(key);
      return;
    }
    if (!isBlockingQuestionTool(name) || status !== "running") return;
    if (this.notified.has(key)) return;
    const existing = this.pending.get(key);
    if (existing) {
      existing.name = name;
      const trimmed = input?.trim();
      if (trimmed && trimmed !== "{}") existing.input = input;
      else if (existing.input === undefined && input !== undefined) existing.input = input;
      return;
    }
    const timer = setTimeout(() => {
      const current = this.pending.get(key);
      if (!current) return;
      this.pending.delete(key);
      if (this.notified.has(key)) return;
      this.notified.add(key);
      this.emit({
        type: "notice",
        messageId: current.messageId,
        level: "warn",
        text: formatBlockingQuestionNotice(current.name, current.input, this.clientName),
      });
    }, this.delayMs);
    timer.unref?.();
    this.pending.set(key, { messageId, name, input, timer });
  }

  clear(): void {
    for (const { timer } of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.notified.clear();
  }
}
