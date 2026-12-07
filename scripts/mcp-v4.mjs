import { isIP } from "node:net";
import { validVersion } from "./catalog.mjs";

const string = value => typeof value === "string" && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const check = (ok, message) => { if (!ok) throw Error(message); };
const origins = new Set(["npm", "pypi", "github", "mcp-registry", "remote"]);
const packageTypes = new Set(["npm", "pypi", "oci"]);
const repoWithCommit = /^([a-z0-9-]+\/[a-z0-9_.-]+)@([0-9a-f]{40})$/i;
const sensitive = /^(?:auth|bearer|jwt)$|(?:authorization|api[_-]?key|access[_-]?key|private[_-]?key|password|passwd|credentials?|token|secret|cookies?)(?:[_-]?value)?$/i;
const privateValue = /(?:^|[\s"'=(])(?:~(?:[/\\]|$)|[a-z]:[/\\]|\\\\|\/(?:users|home)\/|\/(?:private\/)?(?:tmp|var\/folders)\/|file:\/\/|\$\{?home(?:\}|[/\\]))|\b(?:Bearer|Basic)[ \t]+[^<>\s]+|\b(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{20,}/i;
const workspace = "${WORKSPACE_DIR}";
export const v4Mcp = manifest => manifest.type === "mcp" && manifest.upstream?.origin !== undefined;

function packagePin(value, kind) {
  if (!string(value)) return;
  if (kind === "npm") {
    const match = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(.+)$/.exec(value);
    if (match && validVersion(match[2])) return { identifier: match[1], version: match[2] };
  } else {
    const match = /^([a-z0-9][a-z0-9._-]*)(?:==|@)((?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:(?:a|b|rc|alpha|beta|pre|preview)[._-]?[0-9]*)?(?:(?:\.?(?:post|rev|r)|-)[0-9]+)?(?:[._-]?dev[._-]?[0-9]+)?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?)$/i.exec(value);
    if (match) return { identifier: match[1], version: match[2] };
  }
}

function gitPin(value, kind) {
  if (typeof value !== "string") return;
  const match = kind === "npm"
    ? /^(?:github:|git\+https:\/\/github\.com\/)([a-z0-9-]+\/[a-z0-9_.-]+)#([0-9a-f]{40})$/i.exec(value)
    : /^git\+https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)@([0-9a-f]{40})$/i.exec(value);
  if (match) return { identifier: match[1].replace(/\.git$/i, "").toLowerCase(), version: match[2].toLowerCase(), kind: "github" };
}

function imagePin(value) {
  if (typeof value !== "string") return;
  const match = /^(.*?)(?::([vV]?[0-9][A-Za-z0-9_.-]{0,126})|@(sha256:[a-f0-9]{64}))$/.exec(value);
  if (!match) return;
  const [, identifier, tag, digest] = match;
  const name = digest ? identifier.replace(/:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, "") : identifier;
  const parts = name.split("/");
  const [host, port] = parts[0].split(":");
  if (port !== undefined) {
    if (parts.length < 2 || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535 || parts[0] !== host + ":" + port) return;
    parts[0] = host;
  }
  if (parts.every(part => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))) {
    return { identifier, version: tag ?? digest, kind: "oci" };
  }
}

export function mcpRuntimePackage(doc) {
  if (!Array.isArray(doc.args)) return;
  const { command, args } = doc;
  if (command === "npx" || command === "bunx" || (command === "pnpm" && args[0] === "dlx")) {
    const index = command === "pnpm" || command === "npx" && ["--yes", "-y"].includes(args[0]) ? 1 : 0;
    const candidate = packagePin(args[index], "npm");
    return candidate ? { ...candidate, kind: "npm" } : gitPin(args[index], "npm");
  }
  if (command === "uvx" || (command === "uv" && args[0] === "tool" && args[1] === "run")) {
    const offset = command === "uv" ? 2 : 0;
    const arg = args[offset];
    const from = arg === "--from" ? 2 : typeof arg === "string" && arg.startsWith("--from=") ? 1 : 0;
    if (from && (typeof args[from + offset] !== "string" || !/^[a-z0-9][a-z0-9._-]*$/i.test(args[from + offset]))) return;
    const spec = from === 2 ? args[offset + 1] : from === 1 ? arg.slice(7) : arg;
    const candidate = typeof spec === "string" && (from ? spec.includes("==") : !spec.includes("==")) && packagePin(spec, "pypi");
    return candidate ? { ...candidate, kind: "pypi" } : from ? gitPin(spec, "pypi") : undefined;
  }
  if ((command === "docker" || command === "podman") && args[0] === "run") {
    const spec = args.slice(1).find(value => !["--rm", "-i", "-t", "-it", "-ti"].includes(value));
    return imagePin(spec);
  }
}

function remoteMcpUrl(value) {
  check(string(value) && value.length <= 4096 && !/[\s\\#]/.test(value) && value.startsWith("https://") && URL.canParse(value), "MCP 远程地址无效");
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const family = isIP(host);
  const [first, second, third] = host.split(".").map(Number);
  const private4 = [0, 10, 127].includes(first) || first >= 224 || (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && (second === 168 || second === 0 && [0, 2].includes(third))) ||
    (first === 198 && ([18, 19].includes(second) || second === 51 && third === 100)) ||
    (first === 203 && second === 0 && third === 113);
  const allowed = family === 4 ? !private4 : family === 6 ? /^[23][0-9a-f]{3}:/.test(host) && !/^(?:2001:db8|2002):/.test(host)
    : host.includes(".") && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/\.(?:localhost|local|localdomain|internal|lan|home(?:\.arpa)?|onion)$/.test(host);
  check(url.protocol === "https:" && !url.username && !url.password && !url.hash && allowed &&
    !privateValue.test(url.pathname) && ![...url.searchParams].some(([key, parameter]) =>
      /(?:^key$|token|secret|password|authorization|api[_-]?key|signature|credential)/i.test(key) || privateValue.test(parameter)),
  "MCP 远程地址须为无凭据的非私网 HTTPS");
  return value;
}

const samePackage = (a, b, kind) => kind === "pypi"
  ? a.replace(/[-_.]+/g, "-").toLowerCase() === b.replace(/[-_.]+/g, "-").toLowerCase() : a === b;

function registryPackageMatches(source, runtime) {
  if (!registryRecord(source.reference) || !string(source.package_identifier) ||
      (source.package_type !== undefined && (!packageTypes.has(source.package_type) || source.package_type !== runtime.kind)) ||
      source.remote_url !== undefined || source.remote_type !== undefined || !packageTypes.has(runtime.kind)) return false;
  const image = runtime.kind === "oci" && imagePin(source.package_identifier);
  const version = image ? image.version : source.package_version;
  return samePackage(image ? image.identifier : source.package_identifier, runtime.identifier, runtime.kind) && runtime.version === version &&
    (source.package_version === undefined || source.package_version === version);
}

export function validateMcpRelease(manifest, doc) {
  if (!v4Mcp(manifest)) return;
  const source = manifest.upstream;
  check(origins.has(source.origin) && string(source.reference), "MCP upstream 来源或引用无效");
  const keys = ["origin", "reference", "author", "repository", "package_author", "package_scope"];
  if (source.origin === "mcp-registry") keys.push("package_identifier", "package_version", "package_type", "remote_url", "remote_type");
  check(Object.keys(source).every(key => keys.includes(key)), "MCP upstream 含未知或不适用的字段");
  for (const key of ["author", "package_scope", "package_author"]) {
    check(source[key] === undefined || string(source[key]), "MCP upstream." + key + " 无效");
  }
  check(source.repository === undefined || (typeof source.repository === "string" && /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+\/?$/i.test(source.repository)),
    "MCP upstream.repository 必须为 GitHub 仓库 URL");
  const permissions = manifest.permissions;
  const slug = manifest.id.split("/")[1];
  check(permissions?.network === true && Array.isArray(permissions.env), "MCP 配方必须明确声明网络与环境变量权限");
  for (const field of ["env", "headers"]) {
    const seen = new Set();
    for (const [key, binding] of Object.entries(doc[field] ?? {})) {
      if (field === "env") {
        check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && permissions.env.includes(key) &&
          !/^(?:PATH$|NODE_PATH$|NODE_OPTIONS$|LD_PRELOAD$|DYLD_INSERT_LIBRARIES$|PYTHONPATH$|NPM_CONFIG_|UV_(?:INDEX|DEFAULT_INDEX$|EXTRA_INDEX_URL$|CONFIG_FILE$|FIND_LINKS$|NO_INDEX$)|PIP_(?:INDEX_URL|EXTRA_INDEX_URL)$)/i.test(key),
        "MCP env 须已声明且不得覆盖启动器与包来源");
      } else {
        check(/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/.test(key) && !seen.has(key.toLowerCase()), "HTTP Header 名称无效或大小写重复");
        seen.add(key.toLowerCase());
      }
      const secret = binding && typeof binding === "object" && Object.keys(binding).length === 1 && binding.$secret === "mcp/" + slug + "/" + key;
      check(secret || (typeof binding === "string" && !sensitive.test(key) && !/[\x00-\x1f\x7f]/.test(binding) && !privateValue.test(binding)),
        "MCP " + field + "." + key + " 须使用已审命名空间的 $secret 或公开字符串");
    }
  }
  if (doc.type === "stdio") {
    check(source.origin !== "remote", "裸远程来源不能发布 stdio 配方");
    check(permissions.shell === true && doc.url === undefined && doc.headers === undefined, "stdio 配方须声明 shell 并仅提供本地启动字段");
    for (const arg of [...(doc.args ?? []), ...(doc.cwd === undefined ? [] : [doc.cwd])]) {
      const flag = typeof arg === "string" && /^--?([^=]+)(?:=|$)/.exec(arg);
      const value = flag ? arg.slice(flag[0].length) : typeof arg === "string" ? arg : "";
      const segments = value.split("/");
      check(typeof arg === "string" && !/[\x00-\x1f\x7f]/.test(arg) && !privateValue.test(arg) && !(flag && sensitive.test(flag[1])) &&
        !/^[~/]|\\/.test(value) && !segments.some(part => /^\.(?:ssh|aws|gnupg|netrc|shiko)$/i.test(part)) &&
        (!value.includes(workspace) || permissions.filesystem !== "none" && !segments.includes("..")) &&
        (!value.startsWith(".") || !segments.includes("..")), "MCP 启动参数须可移植且不得含本机路径或凭据");
    }
    const runtime = mcpRuntimePackage(doc);
    check(runtime, "MCP stdio 必须锁定实际运行的软件包版本");
    if (source.origin === "npm" || source.origin === "pypi") {
      const reference = packagePin(source.reference, source.origin);
      check(reference && runtime.kind === source.origin && samePackage(reference.identifier, runtime.identifier, runtime.kind) && reference.version === runtime.version,
        "MCP upstream.reference 与实际运行包版本不一致");
      const scope = runtime.kind === "npm" && runtime.identifier.startsWith("@") ? runtime.identifier.split("/")[0] : undefined;
      check(scope === source.package_scope, "MCP package_scope 与运行包不一致");
    } else if (source.origin === "mcp-registry") {
      check(registryPackageMatches(source, runtime), "MCP Registry 所选包、生态或版本与实际运行包不一致");
    } else {
      const reference = repoWithCommit.exec(source.reference);
      const repository = source.repository?.replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, "").toLowerCase();
      check(reference && runtime.kind === "github" && runtime.identifier === reference[1].toLowerCase() && runtime.version === reference[2].toLowerCase() &&
        repository === runtime.identifier, "MCP GitHub 来源须匹配实际运行仓库和完整提交");
    }
    return;
  }
  const url = remoteMcpUrl(doc.url);
  check(doc.type === "http" || doc.type === "sse", "MCP 远程传输方式无效");
  check(permissions.shell === false && permissions.filesystem === "none" && permissions.env.length === 0 &&
    ["command", "args", "cwd", "env"].every(key => doc[key] === undefined), "远程配方仅包含网络连接与请求头");
  if (source.origin === "remote") {
    check(remoteMcpUrl(source.reference) === url && Object.keys(source).every(key => ["origin", "reference"].includes(key)),
      "裸远程来源仅声明与配方一致的 URL");
  } else if (source.origin === "mcp-registry") {
    check(registryRecord(source.reference) && remoteMcpUrl(source.remote_url) === url &&
      (source.remote_type === "streamable-http" && doc.type === "http" || source.remote_type === "sse" && doc.type === "sse") &&
      source.package_identifier === undefined && source.package_version === undefined && source.package_type === undefined, "MCP Registry 所选远程载体与配方不一致");
  } else check(false, "远程 MCP 需使用裸 URL 或 Registry 所选远程载体");
}

function registryRecord(value) {
  const at = value.lastIndexOf("@");
  return at > 0 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/-]*$/i.test(value.slice(0, at)) &&
    /^[a-z0-9][a-z0-9._+-]{0,127}$/i.test(value.slice(at + 1)) && !/^latest$/i.test(value.slice(at + 1));
}
