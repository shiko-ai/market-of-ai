import { chmod, copyFile } from "node:fs/promises";
import { join } from "node:path";

if (process.platform === "darwin") {
  const source = new URL("../dist/shiko-ax-helper", import.meta.url);
  const destination = join(process.cwd(), "dist", "shiko-ax-helper");
  await copyFile(source, destination);
  await chmod(destination, 0o755);
}
