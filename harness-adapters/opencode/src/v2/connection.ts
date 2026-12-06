import { type HarnessLaunchPlan, isVortexError, unavailable, VortexError } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { asRecord } from "../shared.js";

export interface OpenCodeAcpConnection {
  peer: JsonRpcPeer;
  steering: boolean;
  closeSession: boolean;
  failureContext(): string | undefined;
  stop(): Promise<void>;
}

const stderrLimit = 4 * 1024;
const knownDiagnostics: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ConfigInvalidError|ConfigJsonError|SyntaxError)\b|invalid (?:inline )?config(?:uration)?|failed to (?:read|parse|load) (?:the )?config/i,
    "invalid or unreadable configuration"],
  [/\b(?:EACCES|EPERM|SQLITE_READONLY)\b|permission denied/i, "permission denied"],
  [/\b(?:ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b|cannot find (?:module|package)/i, "required file or dependency missing"],
  [/\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked/i, "database locked"],
  [/\bSQLITE_CORRUPT\b|database disk image is malformed/i, "invalid SQLite database"],
  [/\b(?:ENOSPC|SQLITE_FULL)\b|no space left on device/i, "storage full"],
  [/\bEADDRINUSE\b|address already in use/i, "address already in use"],
];

export async function connectOpenCodeAcp(plan: HarnessLaunchPlan, timeoutMs: number): Promise<OpenCodeAcpConnection> {
  const { command, args, cwd, env: { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...env } } = plan;
  const child = await spawnOwned(launcher ?? command, launcher ? [command, ...args] : args, {
    cwd, env, stdio: ["pipe", "pipe", "pipe"],
  });
  let stopped: Promise<void> | undefined;
  const stopChild = () => stopped ??= stopOwned(child).then(() => undefined);
  if (!child.stdout || !child.stdin || !child.stderr) {
    await stopChild();
    throw unavailable("OpenCode ACP did not open its stdio pipes.");
  }
  let stderr: Buffer = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk.subarray(-stderrLimit)]).subarray(-stderrLimit);
  });
  child.stderr.on("error", () => {});
  const failureContext = () => {
    const tail = stderr.toString("utf8");
    // OpenCode's logs can contain stored credentials. Only fixed diagnostic labels cross the plugin boundary.
    const diagnostics = knownDiagnostics.filter(([pattern]) => pattern.test(tail)).map(([, label]) => label);
    const exit = child.exitCode !== null ? `exit code ${child.exitCode}` : child.signalCode ?? undefined;
    const parts = [...diagnostics, exit].filter(Boolean);
    return parts.length ? `OpenCode ACP diagnostic: ${parts.join(", ")}.` : undefined;
  };

  const peer = new JsonRpcPeer(new LineTransport({ input: child.stdout, output: child.stdin }), { defaultTimeoutMs: timeoutMs });
  const stop = () => {
    peer.close();
    return stopChild();
  };
  peer.onClose(() => void stopChild());
  child.once("error", () => peer.close());
  child.once("exit", () => peer.close());
  try {
    const info = asRecord(await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} }));
    if (info?.protocolVersion !== 1 || !asRecord(info.agentCapabilities)) {
      throw unavailable("OpenCode did not negotiate ACP protocol version 1.");
    }
    const capabilities = asRecord(asRecord(info.agentCapabilities)?.sessionCapabilities);
    return {
      peer, stop, failureContext,
      steering: asRecord(asRecord(info._meta)?.steering)?.supported === true,
      closeSession: asRecord(capabilities?.close) !== null,
    };
  } catch (error) {
    const diagnostic = failureContext();
    await stop();
    if (!diagnostic) throw error;
    if (isVortexError(error)) throw new VortexError(error.code, `${error.message} ${diagnostic}`, error.details);
    throw unavailable(`OpenCode ACP initialization failed. ${diagnostic}`);
  }
}
