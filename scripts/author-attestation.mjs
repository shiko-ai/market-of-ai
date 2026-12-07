import { createPublicKey, verify } from "node:crypto";
import { packageFilesHash, validVersion } from "./catalog.mjs";

const fields = ["schema", "item_id", "version", "owner_github", "owner_github_id", "package_files_hash", "upstream_commit", "nonce", "issued_at"];
const token = /^[A-Za-z0-9_-]{1,128}$/;

export function attestationMessage(payload) {
  return Buffer.from(JSON.stringify(Object.fromEntries(fields.map(field => [field, payload[field]]))), "utf8");
}

export function attestationsFromBody(body) {
  return [...(body || "").matchAll(/<!--\s+shiko-author-attestation\s+([A-Za-z0-9_-]+)\s+-->/g)].flatMap(([, encoded]) => {
    try { return [JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))]; } catch { return []; }
  });
}

export function validAuthorAttestation(envelopes, keys, manifest, files) {
  const { id, version, owner_github, owner_github_id, upstream } = manifest;
  if (owner_github.toLowerCase() === "official" || typeof owner_github_id !== "string" || !/^[1-9][0-9]{0,19}$/.test(owner_github_id)) return false;
  const filesHash = packageFilesHash(files);
  return envelopes.some(envelope => {
    const { key_id, payload, signature } = envelope ?? {};
    if (typeof key_id !== "string" || !token.test(key_id) || !Object.hasOwn(keys, key_id) || !payload ||
      Object.keys(payload).length !== fields.length || !fields.every(field => typeof payload[field] === "string") ||
      payload.schema !== "shiko-author-attestation-v1" || payload.item_id !== id || payload.version !== version || !validVersion(version) ||
      payload.owner_github !== owner_github || payload.owner_github_id !== owner_github_id || payload.package_files_hash !== filesHash ||
      payload.upstream_commit !== (upstream?.commit ?? "") || !token.test(payload.nonce) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(payload.issued_at) || !Number.isFinite(Date.parse(payload.issued_at)) ||
      typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
    try {
      const key = createPublicKey(keys[key_id]);
      const bytes = Buffer.from(signature, "base64");
      return key.asymmetricKeyType === "ed25519" && bytes.toString("base64") === signature && verify(null, attestationMessage(payload), key, bytes);
    } catch { return false; }
  });
}
