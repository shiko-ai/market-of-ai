# Agent Desktop Core

macOS Accessibility automation for closed desktop AI apps that have no headless CLI. The adapter injects a prompt into an already-open app window, presses Return, and immediately returns focus to the app that was in front. Before dispatch it writes the Shiko host MCP servers into the app's user-level MCP config; after the session closes it restores the file. Replies are expected through that MCP server; the adapter does not poll the screen or transcribe answers.

## Targets

- `vortex.adapter.workbuddy` → `workbuddy-desktop`
- `vortex.adapter.workbuddy-ai` → `workbuddy-ai-desktop`
- `vortex.adapter.traework` → `traework-desktop`
- `vortex.adapter.traework-cn` → `traework-cn-desktop`

## Requirements

1. The host app must be granted macOS **Accessibility** permission (System Settings → Privacy & Security → Accessibility).
2. The target app must be open with a usable conversation window.
3. WorkBuddy requires each newly added custom MCP server to be **Trusted once** in its connector UI. TraeWork may likewise require enabling the server. Until then the app will not launch the MCP process.
4. If the app was already running before the config file existed, restart it or start a new conversation so it reloads MCP. Existing conversations do not hot-load the file.

## Host MCP config injection

At `openSession`, the adapter merges the host MCP servers from the session into the target app's user-level config and writes a private launcher for each stdio server. The launcher avoids command paths with spaces (required by TraeWork) and carries the host environment required by `host-mcp.mjs`. On `close`, Shiko-owned entries are removed and other entries are restored only if they are still equal to what Shiko wrote; user edits are preserved. Concurrent sessions share a process-level refcount so closing one session does not remove another's MCP.

Known paths:

- WorkBuddy: `~/.workbuddy/mcp.json` (or `~/.workbuddy/.mcp.json` when present)
- WorkBuddy AI: `~/.workbuddy-ai/mcp.json` (or `~/.workbuddy-ai/.mcp.json` when present)
- TraeWork: `~/Library/Application Support/TRAE SOLO/User/mcp.json` (international path still to confirm on a live install)
- TraeWork CN: `~/Library/Application Support/TRAE SOLO CN/User/mcp.json`

If both WorkBuddy files exist, both are updated because the embedded CLI reads `.mcp.json` first while the UI writes `mcp.json`. Stdio, HTTP, and SSE servers are supported; unresolved `SecretRef` values are rejected rather than written to disk.

## Per-target configuration

Optional override file:

```text
~/.shiko/agent-desktop/<targetId>.json
```

Example:

```json
{
  "appPaths": ["/Applications/WorkBuddy.app"],
  "processNames": ["WorkBuddy"],
  "appNames": ["WorkBuddy"],
  "nativeDir": "~/.workbuddy",
  "submitKey": "return",
  "allowSingleWindowFallback": true,
  "restoreFocus": true,
  "windowMatch": "regex",
  "windowPattern": "^Sol[0-9]+",
  "promptPreamble": "完成后请用 Shiko MCP 的 send_message 回群。",
  "submitDelayMs": 300,
  "mcpConfigPaths": ["~/.workbuddy/mcp.json"]
}
```

- `windowMatch`: `contains` (default), `exact`, or `regex`.
- `windowPattern`: overrides the host-provided member title.
- `allowSingleWindowFallback`: only when the app has exactly one window, use it if no title matches.
- `restoreFocus`: return to the previously frontmost app after sending.
- `submitDelayMs`: wait between paste and Return.
- `mcpConfigPaths`: override MCP config file candidates. Existing files are updated; if none exists, the first path is created.

## Capability boundary

Declared as a tier-2 desktop adapter:

- no native history
- MCP config injection only; no in-session MCP handshake or tool inventory
- no tool-free sessions
- no interrupt / steer
- no model override
- no gateway protocol

Member replies and task completion must come from the host MCP inside the app.
