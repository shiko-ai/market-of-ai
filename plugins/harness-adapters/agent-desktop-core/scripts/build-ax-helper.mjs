import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.platform === "darwin") {
  const run = promisify(execFile);
  const directory = fileURLToPath(new URL("../dist", import.meta.url));
  const source = fileURLToPath(new URL("../native/shiko-ax-helper.swift", import.meta.url));
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, ".ax-build-"));
  const binary = join(staging, "shiko-ax-helper");
  const modCache = join(staging, "module-cache");
  try {
    const arm64Bin = join(staging, "shiko-ax-helper-arm64");
    const x64Bin = join(staging, "shiko-ax-helper-x86_64");
    try {
      await run("xcrun", ["--sdk", "macosx", "swiftc", "-target", "arm64-apple-macosx13.0", "-module-cache-path", modCache, "-O", source, "-o", arm64Bin]);
      await run("xcrun", ["--sdk", "macosx", "swiftc", "-target", "x86_64-apple-macosx13.0", "-module-cache-path", modCache, "-O", source, "-o", x64Bin]);
      await run("xcrun", ["lipo", "-create", arm64Bin, x64Bin, "-output", binary]);
    } catch (error) {
      if (process.env.SHIKO_REQUIRE_UNIVERSAL === "1") throw error;
      const detail = error.stderr?.trim() || error.message;
      console.warn(`[build-ax-helper] Universal build failed, falling back to host architecture: ${detail}`);
      await run("xcrun", ["--sdk", "macosx", "swiftc", "-module-cache-path", modCache, "-O", source, "-o", binary]);
    }
    await chmod(binary, 0o755);
    const signIdentity = process.env.MACOS_SIGN_IDENTITY?.trim();
    if (signIdentity && signIdentity !== "-") {
      await run("/usr/bin/codesign", ["--force", "--sign", signIdentity, "--options", "runtime", "--timestamp", binary]);
    } else {
      await run("/usr/bin/codesign", ["--force", "--sign", "-", binary]);
    }
    await run("/usr/bin/codesign", ["--verify", "--strict", binary]);
    await rename(binary, join(directory, "shiko-ax-helper"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
