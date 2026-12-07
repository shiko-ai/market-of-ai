import type { ChildProcess } from "node:child_process";
import { unavailable, type HarnessLaunchPlan } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function isActiveWriterError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /already has an active writer/i.test(msg);
}

export async function resumeCodexThread(peer: JsonRpcPeer, params: Record<string, unknown>): Promise<unknown> {
  try {
    return await peer.call("thread/resume", { ...params, excludeTurns: true });
  } catch (error) {
    if (!(error instanceof Error) || !/\bunknown field\s+[`'"]?excludeTurns\b/i.test(error.message)) throw error;
    return peer.call("thread/resume", params);
  }
}

export const CODEX_EXPERIMENTAL_API = false;

export interface AppServerConn {
  child: ChildProcess;
  peer: JsonRpcPeer;
  externalWriter: boolean;
  releasing?: boolean;
}

export async function spawnCodexAppServer(params: {
  launch: HarnessLaunchPlan;
  timeoutMs?: number;
  configuredMcpServers: ReadonlySet<string>;
}): Promise<{ child: ChildProcess; peer: JsonRpcPeer }> {
  const { command, args, cwd, env: { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...env } } = params.launch;
  const child = await spawnOwned(launcher ?? command, launcher ? [command, ...args] : args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!child.stdin || !child.stdout) {
    await stopOwned(child);
    throw unavailable("Failed to open stdio pipes for Codex app-server.");
  }
  child.stderr?.resume();
  // Older Codex versions can return the entire thread in a single resume response.
  const transport = new LineTransport({ input: child.stdout, output: child.stdin, maxLineBytes: 128 * 1024 * 1024 });
  const peer = new JsonRpcPeer(transport, {
    defaultTimeoutMs: params.timeoutMs ?? 30_000,
    includeJsonRpcHeader: false,
  });
  peer.onRequest("mcpServer/elicitation/request", (reqParams) => {
    const meta = asRecord(reqParams._meta);
    const serverName = asString(reqParams.serverName);
    if (meta?.codex_approval_kind === "mcp_tool_call" && serverName && params.configuredMcpServers.has(serverName)) {
      return { action: "accept" };
    }
    return { action: "decline" };
  });
  try {
    await peer.call("initialize", {
      clientInfo: { name: "vortex-of-ai", title: "Vortex of AI", version: "0.1.0" },
      capabilities: { experimentalApi: CODEX_EXPERIMENTAL_API },
    });
    peer.notify("initialized", {});
    return { child, peer };
  } catch (error) {
    peer.close();
    await stopOwned(child);
    throw error;
  }
}
