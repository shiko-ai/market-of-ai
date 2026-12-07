import { createPublicKey, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { sha256, validVersion } from "./catalog.mjs";

const hash = /^[0-9a-f]{64}$/;
const date = value => typeof value === "string" && /Z$/.test(value) && Number.isFinite(Date.parse(value));
const note = row => typeof row?.reason === "string" && !!row.reason.trim() && date(row.issued_at);
const nativeId = /^community\.[a-z0-9-]+\.[a-z0-9-]+$/;
const marketId = /^(?:channels|harness-adapters)\/[a-z0-9-]+$/;
const integerId = /^[1-9][0-9]{0,19}$/;
const keys = ["catalog_revision", "generated_at", "revoked_publishers", "revoked_releases", "schema_version"];
export const releaseRevocationKey = row => [row.id, row.plugin_id, row.version, row.target, row.archive_sha256, row.severity].join(":");
export const publisherRevocationKey = row => row.owner_github_id + ":" + row.spki_sha256;

export function readCommunityRevocations(bytes, signature, authority) {
  if (!authority) throw Error("目录吊销记录需要配置受信 MARKET_REVOCATIONS_PUBKEY");
  const key = createPublicKey(authority);
  if (key.asymmetricKeyType !== "ed25519" || bytes.length > 3 * 1024 ** 2 || signature.length !== 64 || !verify(null, bytes, key, signature)) {
    throw Error("目录 revocations.json 的原始字节或 Ed25519 签名无效");
  }
  const document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!document || !isDeepStrictEqual(Object.keys(document).sort(), keys) || document.schema_version !== "1" ||
    !Number.isSafeInteger(document.catalog_revision) || document.catalog_revision < 1 || !date(document.generated_at) ||
    !Array.isArray(document.revoked_releases) || !Array.isArray(document.revoked_publishers) ||
    document.revoked_releases.some(row => !note(row) || !marketId.test(row.id) || !nativeId.test(row.plugin_id) ||
      !validVersion(row.version) || !/^[a-z0-9-]+$/.test(row.target) || !hash.test(row.archive_sha256) ||
      !["yank", "advisory", "critical"].includes(row.severity) || row.fixed_version !== undefined && !validVersion(row.fixed_version)) ||
    document.revoked_publishers.some(row => !note(row) || typeof row.owner_github_id !== "string" || !integerId.test(row.owner_github_id) ||
      row.severity !== "critical" || !hash.test(row.spki_sha256)) ||
    new Set(document.revoked_releases.map(releaseRevocationKey)).size !== document.revoked_releases.length ||
    new Set(document.revoked_publishers.map(publisherRevocationKey)).size !== document.revoked_publishers.length) {
    throw Error("目录吊销修订或记录格式无效");
  }
  return { ...document, sha256: sha256(bytes) };
}

export function checkCommunityRevocationSuccessor(previous, next) {
  if (!previous) return;
  if (!next || next.catalog_revision < previous.catalog_revision ||
    next.catalog_revision === previous.catalog_revision && next.sha256 !== previous.sha256) {
    throw Error("拒绝过期、替换或移除已接受的吊销修订");
  }
  for (const [rows, nextRows, key] of [
    [previous.revoked_releases, next.revoked_releases, releaseRevocationKey],
    [previous.revoked_publishers, next.revoked_publishers, publisherRevocationKey],
  ]) {
    const byId = new Map(nextRows.map(row => [key(row), row]));
    if (rows.some(row => row.severity === "critical" && !isDeepStrictEqual(row, byId.get(key(row))))) {
      throw Error("新吊销修订须完整保留已有 critical 记录");
    }
  }
}
