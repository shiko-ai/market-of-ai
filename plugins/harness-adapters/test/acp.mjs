// Stdio peer used by the adapters' executable fixtures.
export async function serveAcp(coreUrl, { version, help, capabilities = {}, appServer = false } = {}) {
  if (version && process.argv.includes("--version")) { console.log(version); process.exit(0); }
  if (help && process.argv.includes("--help")) { console.log(help); process.exit(0); }
  const { JsonRpcPeer, LineTransport } = await import(coreUrl);
  const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
  const on = (method, handler) => peer.onRequest("session/" + method, handler);
  const update = (sessionId, update) => peer.notify("session/update", { sessionId, update });
  const text = (sessionId, role, text) => update(sessionId,
    { sessionUpdate: role + "_message_chunk", content: { type: "text", text } });
  const replay = (sessionId, answer) => { text(sessionId, "user", "ping"); text(sessionId, "agent", answer); };
  peer.onRequest("initialize", () => appServer ? {} : { protocolVersion: 1, agentCapabilities: {
    loadSession: true, sessionCapabilities: { close: {}, ...capabilities },
  } });
  on("close", () => ({}));
  const prompt = (answer) => on("prompt", async ({ sessionId }) => {
    text(sessionId, "agent", await answer(sessionId));
    return { stopReason: "end_turn" };
  });
  return { peer, on, update, replay, prompt };
}

export function configOption(id, currentValue, values, category) {
  return { configOptions: [{ id, category, currentValue, options: values.map(value => ({ value })) }] };
}
