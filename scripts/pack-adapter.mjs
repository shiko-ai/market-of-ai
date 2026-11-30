import { createHash, createPrivateKey, sign } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    out: { type: "string" },
    key: { type: "string" },
  },
});

if (!values.dir) throw new Error("Supply the adapter package directory with --dir <path>.");
const adapterRoot = resolve(values.dir);
const pkgRequire = createRequire(join(adapterRoot, "package.json"));
const { build } = pkgRequire("esbuild");
const { create } = pkgRequire("tar");
const { validatePluginManifest } = await import(
  join(adapterRoot, "node_modules", "@vortex-of-ai", "ai-law-contracts", "dist", "index.js")
);

const keyFile = values.key ?? process.env.SHIKO_RELEASE_KEY_FILE;
if (!keyFile) throw new Error("Supply the Ed25519 signing key file with --key or SHIKO_RELEASE_KEY_FILE.");

const key = createPrivateKey(await readFile(keyFile));
if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 release key.");

const out = resolve(values.out ?? join(adapterRoot, "dist", "release"));
await mkdir(out, { recursive: true });
const stage = await mkdtemp(join(out, ".pack-adapter-"));

try {
  const pkgJson = JSON.parse(await readFile(join(adapterRoot, "package.json"), "utf8"));
  const manifest = validatePluginManifest(JSON.parse(await readFile(join(adapterRoot, "plugin.json"), "utf8")));
  if (manifest.kind !== "harness-adapter") {
    throw new Error(`Expected plugin kind "harness-adapter", got "${manifest.kind}".`);
  }
  if (pkgJson.version !== manifest.version) {
    throw new Error(`package.json version (${pkgJson.version}) does not match plugin.json (${manifest.version}).`);
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(manifest.version)) {
    throw new Error(`Invalid release version "${manifest.version}".`);
  }

  const payload = join(stage, "package");
  await mkdir(join(payload, "dist"), { recursive: true });

  const commonEsbuild = {
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    banner: {
      js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);",
    },
  };

  await build({
    ...commonEsbuild,
    entryPoints: [join(adapterRoot, "src", "index.ts")],
    outfile: join(payload, "dist", "index.js"),
  });

  const extraEntries = Array.isArray(pkgJson.shikoPack?.entries) ? pkgJson.shikoPack.entries : [];
  for (const entry of extraEntries) {
    await build({
      ...commonEsbuild,
      entryPoints: [join(adapterRoot, entry.in)],
      outfile: join(payload, entry.out),
    });
  }

  await cp(join(adapterRoot, "plugin.json"), join(payload, "plugin.json"));
  await writeFile(join(payload, "package.json"), JSON.stringify({ type: "module" }) + "\n");

  const supportedPlatforms = manifest.platforms?.length ? manifest.platforms : ["any"];
  const target = supportedPlatforms.includes("any") ? "any" : `${process.platform}-${process.arch}`;
  const name = `${manifest.id}-${manifest.version}-${target}`;
  const basename = `${name}.tar.gz`;
  const artifacts = join(stage, "artifacts");
  await mkdir(artifacts);
  const archive = join(artifacts, basename);

  await create(
    {
      file: archive,
      cwd: payload,
      gzip: true,
      portable: true,
      noMtime: true,
      onWriteEntry(entry) {
        entry.stat.mode = entry.type === "Directory" ? 0o755 : 0o644;
      },
    },
    ["plugin.json", "package.json", "dist"],
  );

  const sha256 = createHash("sha256").update(await readFile(archive)).digest("hex");
  const statement = { pluginId: manifest.id, version: manifest.version, target, sha256 };
  const signature = sign(null, Buffer.from(JSON.stringify(statement)), key).toString("base64");
  await writeFile(archive + ".sha256", `${sha256}  ${basename}\n`);
  await writeFile(archive + ".signature.json", JSON.stringify({ ...statement, signature }, null, 2) + "\n");

  const destination = join(out, name);
  try {
    await rename(artifacts, destination);
  } catch (error) {
    if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
    for (const suffix of ["", ".sha256", ".signature.json"]) {
      const prior = await readFile(join(destination, basename + suffix));
      if (!prior.equals(await readFile(archive + suffix))) {
        throw new Error(`A different release already exists at ${destination}`);
      }
    }
  }
  console.log(join(destination, basename));
} finally {
  await rm(stage, { recursive: true, force: true });
}
