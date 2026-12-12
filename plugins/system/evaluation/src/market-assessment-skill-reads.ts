import { isAbsolute, join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { HarnessMessage, HarnessMessagePart, HarnessTurnResult } from '@vortex-of-ai/ai-law-contracts';
import type { SkillFile } from './market-assessment-skill.js';
import type { SkillTurn } from './market-assessment-telemetry.js';

type ToolPart = Extract<HarnessMessagePart, { type: 'tool' }>;
const standaloneCat = /^(?:\/bin\/)?cat (?:-- )?(?:'([^'\r\n]+)'|"([^"$`\\\r\n]+)"|(\/[^\s"'\\$`;&|<>*?()[\]{}!]+))$/;

// Read only structured input or an unambiguous, single cat command. Never run it.
function readOperand(part: ToolPart): string | undefined {
  if (!part.input) return;
  let input: unknown = part.input;
  try { input = JSON.parse(part.input); } catch { /* Some adapters return the shell command directly. */ }
  if (part.name === 'exec') {
    if (typeof input !== 'string') return;
    // Codex also transports a literal exec_command invocation inside its native exec tool.
    const literal = /^\s*text\(await\s+tools\.exec_command\((\{[\s\S]*\})\)\)\s*;?\s*$/.exec(input)?.[1];
    if (!literal) return;
    try { input = JSON.parse(literal); } catch {
      const cmd = /^\{\s*cmd\s*:\s*("(?:[^"\\]|\\.)*")(?:\s*,\s*(?:max_output_tokens|yield_time_ms)\s*:\s*\d+)*\s*\}$/.exec(literal)?.[1];
      if (!cmd) return;
      try { input = { cmd: JSON.parse(cmd) }; } catch { return; }
    }
  }
  if (/^(?:Read|read_file)$/i.test(part.name) && input && typeof input === 'object') {
    const args = input as Record<string, unknown>;
    const path = args.file_path ?? args.path ?? args.filePath;
    return typeof path === 'string' ? path : undefined;
  }
  if (!['exec', 'exec_command', 'functions.exec_command', 'shell', 'commandExecution', 'Bash'].includes(part.name)) return;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const args = input as Record<string, unknown>; input = args.cmd ?? args.command;
  }
  if (Array.isArray(input)) {
    if (['/bin/cat', 'cat'].includes(input[0]) && input.length === 2 && typeof input[1] === 'string') return input[1];
    if (input.length !== 3 || !/^(?:\/bin\/)?(?:ba|z)?sh$/.test(input[0]) || !['-c','-lc'].includes(input[1])) return;
    input = input[2];
  }
  if (typeof input !== 'string') return;
  const match = standaloneCat.exec(input);
  return match?.slice(1).find(Boolean);
}

function returnedOriginal(part: ToolPart, file: SkillFile) {
  let output = part.output!;
  if (part.name === 'exec') {
    try {
      const blocks = JSON.parse(output);
      if (!Array.isArray(blocks) || blocks.length !== 2 || !blocks[0]?.text?.startsWith('Script completed\n')) return false;
      const result = JSON.parse(blocks[1].text);
      if (result.exit_code !== 0 || typeof result.output !== 'string') return false;
      output = result.output;
    } catch { return false; }
  }
  const body = /^(?:Chunk ID: [^\n]+\n)?Wall time: [^\n]+\nProcess exited with code 0\n(?:Original token count: \d+\n)?(?:Final output|Output):\n([\s\S]*)$/.exec(output)?.[1];
  return [output, body].some(value => value !== undefined && Buffer.byteLength(value) === file.size_bytes &&
    createHash('sha256').update(value).digest('hex') === file.sha256);
}

export async function skillReadEvidence(reply: HarnessTurnResult, mount: string, files: readonly SkillFile[],
  history: () => Promise<HarnessMessage[]>): Promise<Pick<SkillTurn, 'tool_call_count' | 'native_reads' | 'native_reads_complete'>> {
  if (reply.toolObservable !== true || !Array.isArray(reply.toolCalls)) return {};
  const calls = reply.toolCalls;
  const count = { tool_call_count: calls.length };
  if (calls.length === 0) return { ...count, native_reads: [] };
  if (!reply.nativeSessionId || !reply.nativeTurnId) return count;
  const messages = [...(reply.messages ?? []), ...await history().catch(() => [])];
  const parts = messages.filter(m => m.role === 'assistant').flatMap(m => m.parts.filter((p): p is ToolPart => p.type === 'tool'));
  const reads: NonNullable<SkillTurn['native_reads']> = [];
  let fullyObserved = true;
  for (const call of calls) {
    if (call.status === 'error') continue;
    if (call.status !== 'completed' || !call.sourceLine || !call.outputLine || call.outputLine <= call.sourceLine) {
      fullyObserved = false; continue;
    }
    const match = parts.filter(p => p.callId === call.callId && p.name === call.name && p.status === 'completed' && p.output !== undefined);
    const operands = new Set(match.map(readOperand));
    const [operand] = operands;
    if (operands.size !== 1 || !operand || !isAbsolute(operand)) { fullyObserved = false; continue; }
    const resolved = await realpath(operand).catch(() => undefined);
    if (!resolved) { fullyObserved = false; continue; }
    const file = files.find(f => join(mount, f.path) === resolved);
    if (!file) continue;
    if (!match.some(p => returnedOriginal(p, file))) { fullyObserved = false; continue; }
    reads.push({ path: file.path, call_id: call.callId, source_line: call.sourceLine, output_line: call.outputLine });
  }
  if (fullyObserved) return { ...count, native_reads: reads };
  if (reads.length) return { ...count, native_reads: reads, native_reads_complete: false };
  return count;
}
