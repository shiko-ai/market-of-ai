# Agent Desktop Core

macOS Accessibility automation for closed desktop AI apps that have no headless CLI. The adapter injects a prompt into an already-open app window, presses Return, and immediately returns focus to the app that was in front. Replies are expected through the Shiko host MCP configured inside the target app; the adapter does not poll the screen or transcribe answers.

## Targets

- `vortex.adapter.workbuddy` → `workbuddy-desktop`
- `vortex.adapter.workbuddy-ai` → `workbuddy-ai-desktop`
- `vortex.adapter.traework` → `traework-desktop`
- `vortex.adapter.traework-cn` → `traework-cn-desktop`

## Requirements

1. The host app must be granted macOS **Accessibility** permission (System Settings → Privacy & Security → Accessibility).
2. The target app must be open with a usable conversation window.
3. The target app must have the Shiko host MCP configured (`shiko-group-chat` / `shiko-secretary` / `shiko-subagent`). The adapter cannot mount MCP into a closed app.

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
  "nativeDir": "~/Library/Application Support/WorkBuddy",
  "submitKey": "return",
  "allowSingleWindowFallback": true,
  "restoreFocus": true,
  "windowMatch": "regex",
  "windowPattern": "^Sol[0-9]+",
  "promptPreamble": "完成后请用 Shiko MCP 的 send_message 回群。",
  "submitDelayMs": 300
}
```

- `windowMatch`: `contains` (default), `exact`, or `regex`.
- `windowPattern`: overrides the host-provided member title.
- `allowSingleWindowFallback`: only when the app has exactly one window, use it if no title matches.
- `restoreFocus`: return to the previously frontmost app after sending.
- `submitDelayMs`: wait between paste and Return.

## Capability boundary

Declared as a tier-2 desktop adapter:

- no native history
- no MCP mounting
- no tool-free sessions
- no interrupt / steer
- no model override
- no gateway protocol

Member replies and task completion must come from the host MCP inside the app.
