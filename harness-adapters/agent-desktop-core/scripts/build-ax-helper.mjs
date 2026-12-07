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
  try {
    await run("xcrun", ["--sdk", "macosx", "swiftc", "-module-cache-path", join(staging, "module-cache"), "-O", source, "-o", binary]);
    await chmod(binary, 0o755);
    await run("/usr/bin/codesign", ["--sign", "-", binary]);
    await run("/usr/bin/codesign", ["--verify", "--strict", binary]);
    await rename(binary, join(directory, "shiko-ax-helper"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
