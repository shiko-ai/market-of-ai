import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import { quitMacApp, runProcess } from "@vortex-of-ai/ai-tide-core";

const LOCK = join(homedir(), ".shiko", "runtime", "desktop-dispatch.lock");
const LOCK_STALE_MS = 60_000;

const raiseExactWindow = `
on raiseExactWindow(processId, wanted)
  tell application "System Events"
    if not (exists (first application process whose unix id is processId)) then return false
    tell (first application process whose unix id is processId)
      considering case
        set matchingWindows to every window whose name is wanted and subrole is "AXStandardWindow"
      end considering
      set eligibleWindows to {}
      repeat with w in matchingWindows
        if (count of sheets of w) is 0 then
          set end of eligibleWindows to w
        end if
      end repeat
      if (count of eligibleWindows) is 0 then return false
      set targetWindow to item 1 of eligibleWindows
      if (count of eligibleWindows) > 1 then
        set bestArea to -1
        repeat with w in eligibleWindows
          try
            set sz to size of w
            set area to (item 1 of sz) * (item 2 of sz)
            if area > bestArea then
              set bestArea to area
              set targetWindow to w
            end if
          end try
        end repeat
      end if
      set frontmost to true
      perform action "AXRaise" of targetWindow
      return true
    end tell
  end tell
end raiseExactWindow`;

function applyScript() {
  return `${raiseExactWindow}
on run argv
  if my raiseExactWindow((item 1 of argv as integer), item 2 of argv) then return "FOCUSED"
  return "NOT_FOCUSED"
end run`;
}

export const desktopPromptGuard = `
on sameText(leftText, rightText)
  if (class of leftText) is not text or (class of rightText) is not text then return false
  set literalText to current application's NSString's stringWithString:leftText
  return (literalText's isEqualToString:rightText) as boolean
end sameText

on beforePaste(draft, clipboardText, expectedText)
  if not (my sameText(draft, "")) then return "DRAFT_PRESENT"
  if not (my sameText(clipboardText, expectedText)) then return "CLIPBOARD_CHANGED"
  return "READY"
end beforePaste

on beforeSubmit(inputText, expectedText)
  if not (my sameText(inputText, expectedText)) then return "INPUT_CHANGED"
  return "READY"
end beforeSubmit`;

function pasteScript() {
  return `use framework "Foundation"
use scripting additions
${raiseExactWindow}
${desktopPromptGuard}

on clipboardText()
  try
    return the clipboard as text
  on error
    return missing value
  end try
end clipboardText

on focusedInput(processId, wanted)
  tell application "System Events"
    try
      tell (first application process whose unix id is processId)
        if frontmost is false then return missing value
        set activeWindow to value of attribute "AXFocusedWindow"
        considering case
          if (name of activeWindow) is not wanted then return missing value
        end considering
        if (subrole of activeWindow) is not "AXStandardWindow" then return missing value
        if (count of sheets of activeWindow) > 0 then return missing value
        set field to value of attribute "AXFocusedUIElement"
        if (role of field) is not "AXTextArea" or not (enabled of field) then return missing value
        return field
      end tell
    on error
      return missing value
    end try
  end tell
end focusedInput

on run argv
  set processId to item 1 of argv as integer
  set wanted to item 2 of argv
  set submit to item 3 of argv
  set waitSeconds to 0.25
  if (count of argv) > 3 then set waitSeconds to (item 4 of argv) as real
  set reader to current application's NSFileHandle's fileHandleWithStandardInput()
  set payload to reader's readDataToEndOfFile()
  set expectedText to (current application's NSString's alloc()'s initWithData:payload encoding:(current application's NSUTF8StringEncoding)) as text
  if not (my raiseExactWindow(processId, wanted)) then return "NOT_FOCUSED"
  delay 0.15
  set inputField to my focusedInput(processId, wanted)
  if inputField is missing value then return "NO_FOCUSED_INPUT"
  tell application "System Events"
    tell (first application process whose unix id is processId)
      set readiness to my beforePaste(value of inputField, my clipboardText(), expectedText)
      if readiness is not "READY" then return readiness
      keystroke "v" using command down
    end tell
  end tell
  delay waitSeconds
  set currentField to my focusedInput(processId, wanted)
  if currentField is missing value or currentField is not inputField then return "INPUT_FOCUS_CHANGED"
  tell application "System Events"
    tell (first application process whose unix id is processId)
      set readiness to my beforeSubmit(value of currentField, expectedText)
      if readiness is not "READY" then return readiness
      if submit is "cmd-enter" then
        key code 36 using command down
      else
        key code 36
      end if
    end tell
  end tell
  return "SENT"
end run`;
}

function checkDesktopPermission(stderr: string): void {
  if (/-(?:1719|1743)\b|not allowed assistive access|not authorized/i.test(stderr)) {
    throw failedPrecondition(
      "Shiko 缺少 macOS 桌面控制权限。请打开「系统设置 → 隐私与安全性」，在「辅助功能」和「自动化」中允许 Shiko，再重试。",
      { code: "MACOS_PERMISSION_DENIED" },
    );
  }
}

export async function runScript(script: string, args: string[], stdin?: string) {
  const result = await runProcess("/usr/bin/osascript", ["-e", script, ...args], { timeoutMs: 12_000, stdin });
  if (result.code !== 0 || result.timedOut) {
    checkDesktopPermission(result.stderr);
    throw failedPrecondition("macOS desktop automation failed.", { reason: result.stderr.trim() || "osascript error" });
  }
  return result.stdout.trim();
}

async function frontmostProcess(): Promise<number> {
  const result = await runProcess("/usr/bin/osascript", ["-e",
    'tell application "System Events" to get unix id of first application process whose frontmost is true'], { timeoutMs: 8_000 });
  return result.code === 0 ? Number(result.stdout.trim()) : 0;
}

async function activateProcess(processId: number): Promise<void> {
  await runScript(`on run argv
  set processId to item 1 of argv as integer
  tell application "System Events" to set frontmost of first application process whose unix id is processId to true
end run`, [String(processId)]);
}

export async function findDesktopProcess(bundleIds: string[], processNames: string[]): Promise<number> {
  const byBundle = bundleIds.length > 0;
  const property = byBundle ? "bundle identifier" : "name";
  return Number(await runScript(`on run argv
  tell application "System Events"
    repeat with entry in argv
      set identifier to contents of entry
      set processesFound to every application process whose ${property} is identifier
      if (count of processesFound) > 0 then return unix id of item 1 of processesFound
    end repeat
  end tell
  return 0
end run`, byBundle ? bundleIds : processNames));
}

export async function listDesktopWindows(processId: number): Promise<string[]> {
  const result = await runScript(`on run argv
  set processId to item 1 of argv as integer
  tell application "System Events"
    if not (exists (first application process whose unix id is processId)) then return ""
    tell (first application process whose unix id is processId)
      set out to ""
      repeat with w in windows
        try
          if (subrole of w) is "AXStandardWindow" then
            set out to out & (name of w) & linefeed
          end if
        end try
      end repeat
      return out
    end tell
  end tell
end run`, [String(processId)]).catch((error: unknown) => {
    if (isVortexError(error) && error.details?.code === "MACOS_PERMISSION_DENIED") throw error;
    return "";
  });
  return [...new Set(result.split("\n").map(value => value.trim()).filter(Boolean))];
}

export async function focusDesktopWindow(processId: number, title: string): Promise<boolean> {
  return await runScript(applyScript(), [String(processId), title]) === "FOCUSED";
}

async function readClipboard() {
  const result = await runProcess("/usr/bin/pbpaste", [], { timeoutMs: 4_000 });
  return result.code === 0 ? result.stdout : "";
}

async function writeClipboard(text: string) {
  const result = await runProcess("/usr/bin/pbcopy", [], { stdin: text, timeoutMs: 4_000 });
  if (result.code !== 0) throw unavailable("Could not write the macOS clipboard.");
}

export interface DesktopDispatchOptions {
  restoreFocus?: boolean;
  submitDelayMs?: number;
}

export async function dispatchDesktopPrompt(
  processId: number,
  title: string,
  text: string,
  submitKey: "return" | "cmd-enter",
  options: DesktopDispatchOptions = {},
): Promise<void> {
  await mkdir(join(homedir(), ".shiko", "runtime"), { recursive: true, mode: 0o700 });
  await acquireDispatchLock();
  const clipboard = await readClipboard();
  const previous = options.restoreFocus ? await frontmostProcess() : null;
  try {
    await writeClipboard(text);
    const result = await runScript(pasteScript(), [String(processId), title, submitKey, String((options.submitDelayMs ?? 250) / 1000)], text);
    if (result !== "SENT") {
      throw failedPrecondition("The desktop chat input could not be submitted safely.", {
        code: "DESKTOP_DISPATCH_BLOCKED", reason: result,
      });
    }
  } finally {
    await delay(350);
    const current = await readClipboard();
    if (current === text) await writeClipboard(clipboard).catch(() => undefined);
    if (options.restoreFocus && previous && previous !== processId)
      await activateProcess(previous).catch(() => undefined);
    await releaseDispatchLock();
  }
}

export function quitDesktopApp(appNameOrPath: string): Promise<boolean> {
  return quitMacApp(appNameOrPath, { byBundleId: false });
}

export async function openDesktopApp(
  appPath: string,
  options: { args?: string[]; env?: Record<string, string>; newInstance?: boolean; directory?: string } = {},
  run = runProcess,
): Promise<void> {
  const openArgs = [
    ...(options.newInstance ? ["-n"] : []),
    "-a",
    appPath,
    ...(options.directory ? [options.directory] : []),
    ...(options.args?.length ? ["--args", ...options.args] : []),
  ];
  const result = await run("/usr/bin/open", openArgs, {
    timeoutMs: 15_000,
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  });
  if (result.code !== 0 || result.error || result.timedOut) throw failedPrecondition("Could not open the desktop app.");
}

export async function acquireDesktopDispatch(signal?: AbortSignal) {
  await mkdir(dirname(LOCK), { recursive: true, mode: 0o700 });
  await acquireDispatchLock(signal);
  return releaseDispatchLock;
}

async function acquireDispatchLock(signal?: AbortSignal) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(LOCK, { mode: 0o700 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(LOCK).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rm(LOCK, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) throw failedPrecondition("Timed out waiting for the desktop dispatch lock.");
      await delay(80, undefined, { signal });
    }
  }
}

async function releaseDispatchLock() {
  await rm(LOCK, { recursive: true, force: true }).catch(() => undefined);
}
