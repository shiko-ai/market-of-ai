import { createPublicKey, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { sha256 } from "./catalog.mjs";
import { githubId, githubLogin } from "./skill-v5.mjs";

const mebibyte = 1024 ** 2;
const hex = /^[0-9a-f]{64}$/;
const commit = /^[0-9a-f]{40}$/;
const slugPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]+$/i;
const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const securePath = value => typeof value === "string" && !/[\\:\x00-\x1f\x7f]/.test(value) &&
  value.split("/").every(part => part && part !== "." && part !== ".." && part !== ".shiko-release.json");

export const isCommunityExecutable = manifest => ["channel", "harness_adapter"].includes(manifest.type) && manifest.owner_github !== "official";

function requireValue(ok, message) {
  if (!ok) throw Error(message);
}

function tarString(bytes) {
  const end = bytes.indexOf(0);
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function octal(field) {
  const text = tarString(field).trim();
  requireValue(/^[0-7]+$/.test(text), "社区归档包含无效的 tar 数值");
  return Number.parseInt(text, 8);
}

export function inspectCommunityArchive(archive) {
  requireValue(archive.length <= 32 * mebibyte, "社区插件压缩归档不得超过 32 MiB");
  const tar = gunzipSync(archive, { maxOutputLength: 131 * mebibyte });
  const entries = new Map();
  let offset = 0, total = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    requireValue(octal(header.subarray(148, 156)) === header.reduce((sum, byte, index) =>
      sum + (index >= 148 && index < 156 ? 32 : byte), 0), "社区归档的 tar 校验和无效");
    const prefix = tarString(header.subarray(345, 500));
    const name = (prefix ? prefix + "/" : "") + tarString(header.subarray(0, 100));
    const path = name.replace(/\/$/, "");
    const flag = header[156], directory = flag === 53;
    const size = octal(header.subarray(124, 136)), mode = octal(header.subarray(100, 108));
    requireValue(securePath(path) && !entries.has(path) && (directory ? size === 0 : name === path && (flag === 48 || flag === 0)) && mode <= 0o777,
      "社区归档只接受不重复的包内普通文件和目录");
    requireValue(entries.size < 2000 && (total += size) <= 128 * mebibyte && offset + 512 + size <= tar.length,
      "社区归档超过 2000 项或展开字节预算");
    const bytes = tar.subarray(offset + 512, offset + 512 + size);
    if (!directory) {
      const magic = bytes.subarray(0, 4).toString("hex");
      requireValue(!/\.node$/i.test(path) && !/^(?:7f454c46|feedfa(?:ce|cf)|c[ef]faedfe|cafebab[ef]|bebafeca|4d5a)/.test(magic),
        "社区插件归档不得包含原生扩展或平台二进制");
    }
    entries.set(path, { directory, bytes, mode });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  requireValue(tar.length - offset >= 1024 && tar.subarray(offset).every(byte => byte === 0), "社区归档 tar 结尾无效");
  for (const path of entries.keys()) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const parent = entries.get(segments.slice(0, i).join("/"));
      requireValue(!parent || parent.directory, "社区归档文件与目录路径重叠");
    }
  }
  return entries;
}

export const canonicalCommunityArchive = archive => [...inspectCommunityArchive(archive)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  .map(([path, row]) => [path, row.directory ? "dir" : "file", row.mode, row.directory ? null : sha256(row.bytes)]);

function publisherKey(registry, owner, namespace, pem, previous) {
  requireValue(registry?.owner_github_id === owner && registry.owner_namespace_slug === namespace && Array.isArray(registry.keys),
    "社区插件需要与永久命名空间一致的发布者登记册");
  const key = createPublicKey(pem);
  const fingerprint = sha256(key.export({ type: "spki", format: "der" }));
  requireValue(key.asymmetricKeyType === "ed25519" && registry.keys.some(row => row.spki_sha256 === fingerprint &&
    row.spki_pem.trim() === pem.trim() && (row.status === "active" ||
      (["rotated", "revoked"].includes(row.status) && previous?.signer_spki_sha256 === fingerprint))), "归档公钥没有匹配的已审核活动记录");
  return { key, fingerprint };
}

export function checkCommunityExecutable(manifest, files, readPublisher, previous) {
  const { owner_github_id: owner, owner_namespace_slug: namespace, native_plugin_id: id, compat, provenance } = manifest;
  const slug = manifest.id.split("/")[1], adapter = manifest.type === "harness_adapter";
  requireValue(typeof owner === "string" && githubId.test(owner) && githubLogin.test(manifest.owner_github) &&
    typeof namespace === "string" && slugPattern.test(namespace) && id === "community." + namespace + "." + slug,
  "社区插件作者数字 ID、永久命名空间与原生插件 ID 不匹配");
  const target = compat?.target_id, prefix = "community-" + owner + "-";
  requireValue(adapter ? typeof target === "string" && slugPattern.test(target) && target.startsWith(prefix) && slugPattern.test(target.slice(prefix.length))
    : target === undefined, "社区适配器须使用自己的合法短横线 target_id");
  requireValue(Array.isArray(compat?.egress_hosts) && new Set(compat.egress_hosts).size === compat.egress_hosts.length &&
    compat.egress_hosts.every(host => typeof host === "string" && hostname.test(host)), "社区插件须声明合法且唯一的出站主机");
  const entry = key => {
    const path = manifest.entrypoints?.[key], file = files.find(file => file.path === path && file.mode === "100644");
    requireValue(securePath(path) && file, "缺少社区插件封存入口 " + key);
    return file.bytes;
  };
  const archive = entry("plugin"), signature = JSON.parse(entry("signature")), pem = entry("publisher_key").toString("utf8");
  const archiveSha = sha256(archive);
  requireValue(manifest.entrypoints.plugin.endsWith(".tar.gz") && signature.pluginId === id && signature.version === manifest.version &&
    signature.target === "any" && signature.sha256 === archiveSha && /^[A-Za-z0-9+/]{86}==$/.test(signature.signature),
  "社区插件归档、原生 ID、版本或签名摘要不匹配");
  const { key, fingerprint } = publisherKey(readPublisher(owner), owner, namespace, pem, previous);
  requireValue(verify(null, Buffer.from(JSON.stringify({ pluginId: id, version: signature.version, target: "any", sha256: archiveSha })),
    key, Buffer.from(signature.signature, "base64")), "社区插件 Ed25519 归档签名无效");
  requireValue(provenance && ["github_attestation", "ci_rebuilt"].includes(provenance.build_mode) && repoPattern.test(provenance.source_repo) &&
    commit.test(provenance.source_commit) && provenance.archive_sha256 === archiveSha,
  "社区插件需要绑定固定源码提交和归档摘要的自动化构建证明");
  if (provenance.build_mode === "github_attestation") {
    requireValue(/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(provenance.workflow), "构建证明须指定固定 GitHub workflow");
    entry("provenance");
  } else {
    requireValue(hex.test(provenance.lockfile_sha256) && securePath(provenance.source_path) &&
      typeof provenance.build === "string" && provenance.build.trim(), "CI 复建需要锁文件摘要、源码目录和构建入口");
  }
  const extracted = inspectCommunityArchive(archive);
  const native = JSON.parse(extracted.get("plugin.json")?.bytes ?? "null");
  const module = native?.entry?.module?.replace(/^\.\//, "");
  const cap = adapter ? "harness.adapter" : "channel.provider", kind = adapter ? "harness-adapter" : "capability";
  requireValue(native?.id === id && native.version === signature.version && native.manifestVersion === 1 && native.protocolMajor === 1 &&
    native.kind === kind && native.ui === undefined && !native.entry?.command && /\.m?js$/.test(module) &&
    extracted.has(module) && !extracted.get(module).directory && native.capabilities?.length === 1 &&
    native.capabilities[0]?.name === cap && native.capabilities[0]?.version === 1,
  "社区插件只能声明对应的纯 JS 能力和入口");
  requireValue(!Object.values(manifest.dependencies || {}).flat().length, "社区可执行归档须为离线自包含载荷");
  return { owner_github_id: owner, owner_namespace_slug: namespace, native_plugin_id: id, ...(adapter ? { target_id: target } : {}),
    signer_spki_sha256: fingerprint, archive_sha256: archiveSha };
}

export function checkCommunityIdentities(rows) {
  const byId = new Map(), byNative = new Map(), byTarget = new Map(), byOwner = new Map(), byNamespace = new Map();
  for (const { id, community: value } of rows) {
    if (!value) continue;
    const identity = [id, value.owner_github_id, value.owner_namespace_slug, value.native_plugin_id, value.target_id].join(":");
    const market = byId.get(id);
    const native = byNative.get(value.native_plugin_id), target = value.target_id && byTarget.get(value.target_id);
    const namespace = byOwner.get(value.owner_github_id);
    const owner = byNamespace.get(value.owner_namespace_slug);
    requireValue((!market || market === identity) && (!native || native === identity) && (!target || target === identity) &&
      (!namespace || namespace === value.owner_namespace_slug) && (!owner || owner === value.owner_github_id),
    "社区插件或目标 ID 已被另一发行身份占用");
    byId.set(id, identity);
    byNative.set(value.native_plugin_id, identity);
    if (value.target_id) byTarget.set(value.target_id, identity);
    byOwner.set(value.owner_github_id, value.owner_namespace_slug);
    byNamespace.set(value.owner_namespace_slug, value.owner_github_id);
  }
}
