import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, unavailable } from "@vortex-of-ai/ai-law-contracts";
import { runProcess } from "@vortex-of-ai/ai-tide-core";

const LOCK = join(homedir(), ".shiko", "runtime", "desktop-dispatch.lock");
const LOCK_STALE_MS = 60_000;

function applyScript() {
  return `
on run argv
  set appName to item 1 of argv
  set wanted to item 2 of argv
  tell application "System Events"
    if not (exists process appName) then return "NOT_RUNNING"
    tell process appName
      set frontmost to true
      if wanted is "" then
        if (count of windows) is 0 then return "NO_WINDOW"
        perform action "AXRaise" of front window
        return name of front window
      end if
      repeat with w in windows
        if (name of w) contains wanted then
          perform action "AXRaise" of w
          return name of w
        end if
      end repeat
      return "NOT_FOUND"
    end tell
  end tell
end run`;
}

function pasteScript() {
  return `
on run argv
  set appName to item 1 of argv
  set wanted to item 2 of argv
  set submit to item 3 of argv
  set waitSeconds to 0.25
  if (count of argv) > 3 then set waitSeconds to (item 4 of argv) as real
  tell application "System Events"
    if not (exists process appName) then return "NOT_RUNNING"
    tell process appName
      set frontmost to true
      if wanted is not "" then
        set matched to false
        repeat with w in windows
          if (name of w) contains wanted then
            perform action "AXRaise" of w
            set matched to true
            exit repeat
          end if
        end repeat
        if matched is false then return "NOT_FOUND"
        if (name of front window) does not contain wanted then return "NOT_FOCUSED"
      end if
      delay 0.15
      keystroke "v" using command down
      delay waitSeconds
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

async function runScript(script: string, args: string[]) {
  const result = await runProcess("/usr/bin/osascript", ["-e", script, ...args], { timeoutMs: 12_000 });
  if (result.code !== 0 || result.timedOut)
    throw failedPrecondition("macOS desktop automation failed.", { reason: result.stderr.trim() || "osascript error" });
  return result.stdout.trim();
}

export async function frontmostProcess(): Promise<string | null> {
  const result = await runProcess("/usr/bin/osascript", ["-e",
    'tell application "System Events" to get name of first application process whose frontmost is true'], { timeoutMs: 8_000 });
  return result.code === 0 ? result.stdout.trim() || null : null;
}

export async function activateProcess(name: string): Promise<void> {
  await runProcess("/usr/bin/osascript", ["-e",
    `tell application "System Events" to set frontmost of process ${JSON.stringify(name)} to true`], { timeoutMs: 8_000 });
}

export async function listProcesses(): Promise<string[]> {
  const result = await runProcess("/usr/bin/osascript", ["-e", 'tell application "System Events" to get name of every process'], { timeoutMs: 8_000 });
  if (result.code !== 0) return [];
  return result.stdout.split(",").map((name) => name.trim()).filter(Boolean);
}


function windowsScript() {
  return `
on run argv
  set appName to item 1 of argv
  tell application "System Events"
    if not (exists process appName) then return ""
    tell process appName
      set out to ""
      repeat with w in windows
        set out to out & (name of w) & linefeed
      end repeat
      return out
    end tell
  end tell
end run`;
}

export async function listDesktopWindows(processNames: string[]): Promise<string[]> {
  for (const name of processNames) {
    const result = await runScript(windowsScript(), [name]).catch(() => "");
    if (!result) continue;
    return result.split("\n").map((value) => value.trim()).filter(Boolean);
  }
  return [];
}

export async function focusDesktopWindow(processNames: string[], title: string): Promise<string | null> {
  for (const name of processNames) {
    const result = await runScript(applyScript(), [name, title]);
    if (result === "NOT_RUNNING") continue;
    if (result === "NO_WINDOW" || result === "NOT_FOUND") continue;
    return result;
  }
  return null;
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
  processNames: string[],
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
    let running = false;
    for (const name of processNames) {
      const result = await runScript(pasteScript(), [name, title, submitKey,
        String((options.submitDelayMs ?? 250) / 1000)]).catch(() => "NOT_RUNNING");
      if (result === "NOT_RUNNING") continue;
      running = true;
      if (result === "SENT") return;
    }
    throw unavailable(running ? "The target desktop window was not found." : "The target desktop app is not running.");
  } finally {
    await delay(350);
    const current = await readClipboard();
    if (current === text) await writeClipboard(clipboard).catch(() => undefined);
    if (options.restoreFocus && previous && !processNames.includes(previous))
      await activateProcess(previous).catch(() => undefined);
    await releaseDispatchLock();
  }
}

export async function quitDesktopApp(appName: string): Promise<boolean> {
  const result = await runProcess("/usr/bin/osascript", ["-e", `tell application ${JSON.stringify(appName)} to quit`], { timeoutMs: 8_000 });
  return result.code === 0;
}

export async function openDesktopApp(appPath: string): Promise<void> {
  const result = await runProcess("/usr/bin/open", ["-a", appPath], { timeoutMs: 15_000 });
  if (result.code !== 0 || result.error || result.timedOut) throw failedPrecondition("Could not open the desktop app.");
}

async function acquireDispatchLock() {
  const deadline = Date.now() + 10_000;
  for (;;) {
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
      await delay(80);
    }
  }
}

async function releaseDispatchLock() {
  await rm(LOCK, { recursive: true, force: true }).catch(() => undefined);
}
