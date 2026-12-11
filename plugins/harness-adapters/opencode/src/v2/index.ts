import { resolve } from "node:path";
import { failedPrecondition, unavailable, type HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString, openCodeEnv } from "../shared.js";
import { connectOpenCodeAcp } from "./connection.js";
import { isMissingOpenCodeSession, listOpenCodeV2Sessions, openCodeSessionId, readOpenCodeV2History, waitForOpenCodeMigration } from "./history.js";
import { openCodeV2Model, prepareOpenCodeV2, SHIKO_AGENT } from "./launch.js";
import { OpenCodeAcpSession } from "./session.js";

export class OpenCodeV2 {
  prepareLaunch = prepareOpenCodeV2;
  listNativeSessions = listOpenCodeV2Sessions;
  readHistory = readOpenCodeV2History;

  async openSession(options: HarnessSessionOptions) {
    const resume = options.action === "resume";
    const requested = resume ? openCodeSessionId(options.nativeSessionId?.trim()) : undefined;
    const plan = await this.prepareLaunch(options);
    const connection = await connectOpenCodeAcp(plan, options.timeoutMs ?? 12_000);
    const { peer } = connection;
    try {
      const params = {
        cwd: plan.cwd, mcpServers: [],
        ...(options.extraDirs?.length ? { additionalDirectories: options.extraDirs.map(dir => resolve(dir)) } : {}),
      };
      const attach = () => resume
        ? peer.call("session/resume", { ...params, sessionId: requested })
        : peer.call("session/new", params);
      let sessionResponse: unknown;
      try { sessionResponse = await attach(); }
      catch (error) {
        if (!resume || !(error instanceof Error) || !isMissingOpenCodeSession(error.message) ||
            !(await waitForOpenCodeMigration(plan.command, openCodeEnv(options.environment), plan.cwd,
              Date.now() + (options.timeoutMs ?? 12_000)))) throw error;
        sessionResponse = await attach();
      }
      const attached = asRecord(sessionResponse);
      const nativeSessionId = requested ?? asString(attached?.sessionId);
      if (!attached || !nativeSessionId || !Array.isArray(attached.configOptions))
        throw unavailable("OpenCode returned an invalid ACP session response.");

      let configOptions = attached.configOptions;
      const setOption = async (configId: string, value?: string) => {
        if (!value) return;
        const option = configOptions.map(asRecord).find(item => item?.id === configId);
        if (option?.currentValue === value) return;
        if (!option && configId === "effort" && value === "default") return;
        if (!option) throw failedPrecondition(`OpenCode model does not expose the ${configId} setting.`);
        const updated = asRecord(await peer.call("session/set_config_option", { sessionId: nativeSessionId, configId, value }));
        if (!Array.isArray(updated?.configOptions)) throw unavailable(`OpenCode could not configure ${configId}.`);
        configOptions = updated.configOptions;
      };

      try {
        await setOption("mode", options.systemPrompt ? SHIKO_AGENT : undefined);
        await setOption("model", openCodeV2Model(options));
        await setOption("effort", options.reasoningEffort);
      } catch (error) {
        if (connection.closeSession && !peer.isClosed) {
          await peer.call("session/close", { sessionId: nativeSessionId }, 3_000).catch(() => undefined);
        }
        throw error;
      }
      return new OpenCodeAcpSession(connection, nativeSessionId, {
        entryPath: plan.command, cwd: plan.cwd, environment: options.environment, nativeSessionId,
      }, configOptions, plan.env);
    } catch (error) {
      await connection.stop();
      throw error;
    }
  }
}
