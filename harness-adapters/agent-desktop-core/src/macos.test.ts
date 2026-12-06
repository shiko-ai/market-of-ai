import * as assert from "node:assert/strict";
import { test } from "node:test";
import { runProcess } from "@vortex-of-ai/ai-tide-core";
import { desktopPromptGuard } from "./macos.js";

test("desktop dispatch guards the user's draft, clipboard text and submitted input", { skip: process.platform !== "darwin" }, async () => {
  const script = `use framework "Foundation"
${desktopPromptGuard}
on run argv
  set expected to item 1 of argv
  return {my beforePaste("user draft", expected, expected), my beforePaste(" ", expected, expected), ¬
    my beforePaste("", "changed clipboard", expected), my beforePaste("", expected, expected), ¬
    my beforeSubmit("changed input", expected), my beforeSubmit("payload", expected), my beforeSubmit(expected, expected)}
end run`;
  const result = await runProcess("/usr/bin/osascript", ["-e", script, "Payload"], { timeoutMs: 5_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(", "), [
    "DRAFT_PRESENT", "DRAFT_PRESENT", "CLIPBOARD_CHANGED", "READY", "INPUT_CHANGED", "INPUT_CHANGED", "READY",
  ]);
});
