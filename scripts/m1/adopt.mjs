import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareVersions } from "../catalog.mjs";

const MIN_CREATE_ONLY_GROUP_VERSION = "0.3.3";

export const agoraRoot = fileURLToPath(new URL("../../", import.meta.url));
const repository = name => new URL("../../../" + name + "/", import.meta.url);
const scrollSpec = new URL("packages/ai-scroll-spec/dist/index.js", repository("vortex-of-ai"));
const json = async file => JSON.parse(await readFile(file, "utf8"));
export const plugins = {
  identities: "shiko.path-of-ai",
  groups: "shiko.as-ai-has-written",
  tools: "shiko.hand-of-ai",
  gateway: "shiko.gate-of-ai",
};

const isExistsError = error => error?.code === "ALREADY_EXISTS" || error?.code === "CONFLICT";
const defined = value => value !== undefined && value !== null;
const cleanList = value => (Array.isArray(value) && value.length ? value : undefined);
const cleanText = value => (typeof value === "string" && value.trim() ? value.trim() : undefined);

export function localId(id) {
  return id.slice(id.lastIndexOf("/") + 1);
}

export async function packageAt(id, entry, root = agoraRoot) {
  if (!/^[a-z-]+\/[a-z0-9][a-z0-9-]*$/.test(id)) throw Error("Invalid market ID " + id);
  const base = path.join(root, id);
  const manifest = await json(path.join(base, "manifest.json"));
  const file = path.resolve(base, manifest.entrypoints[entry]);
  if (!file.startsWith(base + path.sep)) throw Error("Invalid package entry " + id + "/" + entry);
  return { manifest, file, ...(entry === "skill" ? {} : { document: await json(file) }) };
}

export const marketId = (category, id) => id.includes("/") ? id : category + "/" + id;

export function resolveGroup(document, ref, harness) {
  const tools = rows => rows?.map(tool => ({
    ...tool, id: ref(marketId(tool.kind === "skill" ? "skills" : "mcps", tool.id)),
  }));
  return {
    ...document,
    ...(document.sharedTools ? { sharedTools: tools(document.sharedTools) } : {}),
    members: document.members.map(member => ({
      ...member,
      ...(member.identity ? { identity: ref(marketId("identity-templates", member.identity)) } : { harness: harness(member.harness) }),
      ...(member.tools ? { tools: tools(member.tools) } : {}),
    })),
  };
}

function sameIdentity(existing, incoming) {
  const pick = doc => ({
    name: cleanText(doc.name),
    description: cleanText(doc.description),
    avatar: cleanText(doc.avatar),
    categories: cleanList(doc.categories),
    tags: cleanList(doc.tags),
    harness: doc.harness,
    model: cleanText(doc.model),
    reasoningEffort: cleanText(doc.reasoningEffort),
    systemPrompt: cleanText(doc.systemPrompt),
    gateway: cleanText(doc.gateway),
    login: doc.login ?? "harness",
    tools: cleanList(doc.tools),
  });
  return isDeepStrictEqual(pick(existing), pick(incoming));
}

function sameGroupTemplate(existing, incoming, description) {
  const normMember = m => ({
    id: m.id,
    name: m.name,
    role: m.role,
    ...(m.identity ? { identity: m.identity } : { harness: m.harness }),
    ...(defined(m.overrideName) ? { overrideName: m.overrideName } : {}),
    ...(defined(m.overrideAvatar) ? { overrideAvatar: m.overrideAvatar } : {}),
    ...(cleanText(m.instructions) ? { instructions: m.instructions } : {}),
    ...(cleanList(m.tools) ? { tools: m.tools } : {}),
  });
  const pick = (g, desc) => ({
    name: g.name,
    description: cleanText(desc),
    leadMemberId: g.leadMemberId,
    rules: g.rules,
    sharedTools: cleanList(g.sharedTools),
    patrol: g.patrol ? { ...g.patrol } : undefined,
    members: g.members.filter(m => m.disabled !== true).map(normMember),
  });
  return isDeepStrictEqual(pick(existing, existing.description), pick(incoming, description));
}

function sameSecretary(existing, incoming) {
  return existing.config.name === incoming.name
    && existing.config.identity === incoming.identity
    && (existing.config.bio ?? "") === (incoming.bio ?? "")
    && existing.soul.trim() === incoming.soul.trim()
    && existing.memory.trim() === incoming.memory.trim()
    && isDeepStrictEqual(cleanList(existing.config.tags), cleanList(incoming.tags));
}

export async function connectDesktop(home) {
  const { ThroneClient } = await import(new URL("packages/ai-throne-runtime/dist/client.js", repository("vortex-of-ai")));
  const client = await ThroneClient.connect({ home, role: "shell", autoSpawn: false });
  const versions = new Map();
  async function versionOf(plugin) {
    if (!versions.has(plugin)) {
      const manifest = await client.getPluginManifest(plugin);
      if (!manifest) throw Error("Plugin is unavailable: " + plugin);
      versions.set(plugin, manifest.version);
    }
    return versions.get(plugin);
  }
  async function invoke(plugin, method, params = {}) {
    const version = await versionOf(plugin);
    return client.call(plugin, method, params, {
      callerKind: "ui", callerId: plugin, expectedPluginVersion: version,
    });
  }
  invoke.versionOf = versionOf;
  return { client, invoke, versionOf };
}

export function createAdopter(invoke, root = agoraRoot, { pluginVersion = invoke.versionOf } = {}) {
  const installed = new Map();
  const read = (id, entry) => packageAt(id, entry, root);
  const catalog = () => invoke(plugins.identities, "identities.list");

  function hostHas(snapshot, depId, candidate) {
    if (depId.startsWith("identity-templates/")) {
      return snapshot.identities.some(item => !item.default && item.ref?.identity === candidate);
    }
    if (depId.startsWith("skills/")) {
      return snapshot.tools.some(tool => tool.kind === "skill" && tool.id === candidate);
    }
    if (depId.startsWith("mcps/")) {
      return snapshot.tools.some(tool => tool.kind === "mcp" && tool.id === candidate);
    }
    return false;
  }

  function resolver(snapshot, aliases = {}) {
    return depId => {
      const explicit = aliases[depId] ?? aliases[localId(depId)];
      if (explicit !== undefined) {
        if (!hostHas(snapshot, depId, explicit)) throw Error("Install dependency first: " + depId);
        return explicit;
      }
      if (installed.has(depId)) {
        const remembered = installed.get(depId);
        if (hostHas(snapshot, depId, remembered)) return remembered;
      }
      const fallback = localId(depId);
      if (hostHas(snapshot, depId, fallback)) return fallback;
      throw Error("Install dependency first: " + depId);
    };
  }

  function selectHarness(harnesses, target, selected) {
    const matching = harnesses.filter(h => h.targetId === target);
    const harness = selected ? matching.find(h => h.id === selected) : matching.length === 1 ? matching[0] : undefined;
    if (!harness) throw Error("Select a registered Harness for " + target);
    return harness.id;
  }

  async function adoptSupplierPreset(id, document, {
    local = localId(id),
    name = document.name,
    protocol,
    upstreamUrl,
    authMode = document.defaultAuthMode,
    subscriptionTarget,
    defaultModel,
    apiKey,
  } = {}) {
    let resolvedProtocol = protocol ?? document.supportedProtocols[0];
    let resolvedUrl = upstreamUrl ?? document.protocolUpstreamUrls?.[resolvedProtocol] ?? document.defaultUpstreamUrl;
    if (authMode === "subscription") {
      if (!subscriptionTarget || typeof subscriptionTarget !== "string") {
        throw Error("Provide subscriptionTarget for subscription authMode on " + id);
      }
      const { subscriptionTargets = [] } = await invoke(plugins.gateway, "gateways.adapters");
      const target = subscriptionTargets.find(row => row.targetId === subscriptionTarget);
      if (target) {
        if (upstreamUrl === undefined) resolvedUrl = target.baseUrl;
        if (protocol === undefined) {
          resolvedProtocol = target.protocols.find(p => document.supportedProtocols.includes(p)) ?? target.protocols[0];
        }
      }
    }
    if (!document.supportedProtocols.includes(resolvedProtocol)) {
      throw Error(`Unsupported protocol ${resolvedProtocol} for ${id}; expected one of ${document.supportedProtocols.join(", ")}`);
    }
    if (!resolvedUrl || !/^https?:\/\//.test(resolvedUrl)) {
      throw Error("Provide a valid upstreamUrl for " + id);
    }
    const endpoints = authMode !== "subscription" && protocol === undefined && upstreamUrl === undefined
      ? (document.defaultEnabledProtocols ?? []).flatMap(selected => {
        const url = document.protocolUpstreamUrls?.[selected];
        return selected !== resolvedProtocol && document.supportedProtocols.includes(selected) && url
          ? [[selected, { upstreamUrl: url }]] : [];
      }) : [];
    const usePresetAuth = authMode === "api-key" && document.defaultAuthHeader &&
      (document.sharedAuthHeader || document.defaultAuthHeader.toLowerCase() !== "authorization" ||
        (resolvedProtocol !== "anthropic-messages" && !endpoints.some(([selected]) => selected === "anthropic-messages")));
    const gatewayDoc = {
      specVersion: document.specVersion,
      name,
      protocol: resolvedProtocol,
      upstreamUrl: resolvedUrl,
      authMode,
      ...(authMode === "subscription" ? {} : { adapter: document.id }),
      ...(subscriptionTarget !== undefined ? { subscriptionTarget } : {}),
      ...(endpoints.length ? { endpoints: Object.fromEntries(endpoints) } : {}),
      ...(usePresetAuth ? { authHeader: document.defaultAuthHeader } : {}),
      ...(document.defaultAuthPrefix !== undefined && usePresetAuth
        ? { authPrefix: document.defaultAuthPrefix } : {}),
      ...(defaultModel ? { defaultModel } : {}),
    };
    try {
      const saved = await invoke(plugins.gateway, "gateways.save", {
        id: local, create: true, document: gatewayDoc, ...(apiKey !== undefined ? { apiKey } : {}),
      });
      return { id: local, protocol: resolvedProtocol, gateway: saved };
    } catch (error) {
      if (!isExistsError(error)) throw error;
      const existing = await invoke(plugins.gateway, "gateways.get", { id: local });
      // Earlier releases saved the supplier ID here even for subscription gateways.
      const adapter = existing.document.adapter;
      const sameDoc = Object.entries(gatewayDoc).every(([key, value]) => isDeepStrictEqual(existing.document[key], value))
        && (authMode !== "subscription" || adapter === undefined || adapter === document.id);
      if (!sameDoc) throw error;
      if (authMode === "api-key" && apiKey?.trim()) {
        const { gatewayDestinationDigest, validateGateway } = await import(scrollSpec);
        if (gatewayDestinationDigest(validateGateway(local, gatewayDoc)) !== existing.diskDigest) throw error;
        const updated = await invoke(plugins.gateway, "gateways.ensureApiKey", { id: local, expectedDocument: existing.document, apiKey });
        return { id: local, protocol: resolvedProtocol, gateway: updated };
      }
      return { id: local, protocol: resolvedProtocol, gateway: existing };
    }
  }

  async function adoptPreset(id, options = {}) {
    const { document } = await read(id, "preset");
    if (document.tiers === undefined) {
      return adoptSupplierPreset(id, document, options);
    }
    const { bindings = {} } = options;
    const { gateways } = await invoke(plugins.gateway, "gateways.list");
    const byId = new Map(gateways.map(gateway => [gateway.id, gateway]));
    const tiers = [];
    for (const tier of document.tiers) {
      const seen = new Set();
      const routes = tier.routes.map(route => {
        const gatewayId = bindings[tier.id]?.[route.provider];
        const gateway = byId.get(gatewayId);
        let issue;
        if (!gateway) issue = gatewayId ? "ROUTE_TARGET_NOT_FOUND:" + gatewayId : "ROUTE_TARGET_REQUIRED";
        else if (gateway.entryKind === "group") issue = "ROUTE_NESTED_GROUP:" + gatewayId;
        else if (gateway.protocol !== tier.protocol) issue = "ROUTE_PROTOCOL_MISMATCH:" + gatewayId;
        else if (seen.has(gatewayId)) issue = "ROUTE_DUPLICATE_GATEWAY:" + gatewayId;
        else if (gateway.authMode === "subscription" && !gateway.subscriptionAuthorized) issue = "GATEWAY_SUBSCRIPTION_REQUIRED";
        else if ((gateway.authMode ?? "api-key") === "api-key" && !gateway.apiKeyConfigured) issue = "GATEWAY_KEY_MISSING";
        seen.add(gatewayId);
        return { ...route, gatewayId, ...(issue ? { issue } : {}) };
      });
      const valid = routes.filter(route => !route.issue);
      const body = {
        specVersion: document.specVersion, name: `${document.name} · ${tier.name}`,
        entryKind: tier.entryKind, protocol: tier.protocol, strategy: tier.strategy,
        defaultModel: routes[0].model, routes: valid.map(({ gatewayId, model }) => ({ gatewayId, model })),
      };
      if (valid.length) {
        const result = await invoke(plugins.gateway, "gateways.test", { id: tier.id, document: body, requireChatCompletion: true });
        for (const [i, route] of valid.entries()) {
          const probe = result.groupResults[i];
          if (!probe.ok) {
            route.issue = probe.errorCode ?? "ROUTE_PROBE_FAILED";
            if (probe.error) route.detail = probe.error;
          }
        }
      }
      const existing = byId.get(tier.id);
      const status = routes.some(route => route.issue) ? "待配置" : "已配置";
      if (status === "已配置") {
        if (!existing) await invoke(plugins.gateway, "gateways.save", { id: tier.id, document: body, create: true });
        else if (!Object.entries(body).every(([key, value]) => isDeepStrictEqual(existing.document[key], value))) {
          throw Error("Gateway already exists with different settings: " + tier.id);
        }
      }
      tiers.push({ id: tier.id, name: tier.name, status, routes });
    }
    return { defaultTier: document.default_tier, tiers };
  }

  return {
    async identity(id, { local = localId(id), harnessId, gatewayId, aliases } = {}) {
      const { manifest, document } = await read(id, "identity");
      const snapshot = await catalog();
      const ref = resolver(snapshot, aliases);
      const harness = selectHarness(snapshot.harnesses, manifest.compat.target_id, harnessId);
      const gateway = gatewayId ?? document.gateway;
      const protocol = manifest.gateway_requirements?.protocol;
      if (protocol) {
        const existing = snapshot.gateways.find(g => g.id === gateway);
        if (existing && existing.protocol !== protocol) throw Error("ROUTE_PROTOCOL_MISMATCH:" + gateway);
      }
      const tools = document.tools?.map(tool => ({
        ...tool, id: ref(marketId(tool.kind === "skill" ? "skills" : "mcps", tool.id)),
      })) ?? [];
      const nextDoc = { ...document, id: local, harness, gateway, tools };
      try {
        const result = await invoke(plugins.identities, "identities.save", { id: local, create: true, document: nextDoc });
        installed.set(id, local);
        return result;
      } catch (error) {
        if (!isExistsError(error)) throw error;
        const existing = await invoke(plugins.identities, "identities.get", { identity: local });
        if (sameIdentity(existing.document, nextDoc)) {
          installed.set(id, local);
          return existing;
        }
        throw error;
      }
    },
    async group(id, { local = localId(id), harnessIds = {}, aliases } = {}) {
      const version = await pluginVersion?.(plugins.groups);
      if (!version || compareVersions(version, MIN_CREATE_ONLY_GROUP_VERSION) < 0) {
        throw Error(`Cannot verify atomic create-only templates.save on ${plugins.groups}@${version ?? "unknown"} (requires >= ${MIN_CREATE_ONLY_GROUP_VERSION}).`);
      }
      const { document } = await read(id, "group");
      const snapshot = await catalog();
      const ref = resolver(snapshot, aliases);
      const group = resolveGroup(document, ref, target => selectHarness(snapshot.harnesses, target, harnessIds[target]));
      try {
        return await invoke(plugins.groups, "templates.save", { id: local, description: document.description, group, create: true });
      } catch (error) {
        if (!isExistsError(error)) throw error;
        const { templates } = await invoke(plugins.groups, "templates.list");
        const existing = templates.find(template => template.id === local);
        if (existing && sameGroupTemplate(existing, group, document.description)) {
          return { id: local, template: existing };
        }
        throw error;
      }
    },
    async secretary(id, { local = localId(id), aliases } = {}) {
      const { document } = await read(id, "secretary");
      const snapshot = await catalog();
      const ref = resolver(snapshot, aliases);
      const payload = {
        id: local, name: document.name, identity: ref(marketId("identity-templates", document.identity)),
        bio: document.bio, soul: document.soul, memory: document.memory, tags: document.tags,
      };
      try {
        return await invoke(plugins.groups, "secretary.create", payload);
      } catch (error) {
        if (!isExistsError(error)) throw error;
        const existing = await invoke(plugins.groups, "secretary.get", { secretaryId: local });
        if (sameSecretary(existing, payload)) return existing;
        throw error;
      }
    },
    async mcp(id, { local = localId(id), workspace } = {}) {
      const { document } = await read(id, "mcp");
      for (const field of ["env", "headers"]) {
        for (const [key, value] of Object.entries(document[field] ?? {})) {
          if (typeof value === "object" && value.$secret) document[field][key] = { $secret: `mcp/${local}/${key}` };
        }
      }
      const marker = "${WORKSPACE_DIR}";
      if (document.args?.some(arg => arg.includes(marker))) {
        if (!workspace || !path.isAbsolute(workspace)) throw Error("Choose an absolute workspace path for " + id);
        const folder = await realpath(workspace);
        if (!(await stat(folder)).isDirectory()) throw Error("Choose a workspace directory for " + id);
        document.args = document.args.map(arg => arg.replaceAll(marker, folder));
      }
      const nextDoc = { ...document, id: local };
      try {
        const adopted = await invoke(plugins.tools, "ui.mcp.save", { id: local, document: nextDoc });
        installed.set(id, adopted.id);
        return adopted;
      } catch (error) {
        if (!isExistsError(error)) throw error;
        const existing = await invoke(plugins.tools, "ui.mcp.get", { id: local });
        const { parseJson } = await import(scrollSpec);
        const expected = parseJson("mcp", local, nextDoc);
        if (existing.name === expected.name && existing.targetId === expected.targetId && existing.digest === expected.digest) {
          installed.set(id, local);
          return { id: local };
        }
        throw error;
      }
    },
    async skill(id, { local = localId(id) } = {}) {
      const { file } = await read(id, "skill");
      try {
        const adopted = await invoke(plugins.tools, "ui.skills.import", { id: local, source: "directory", path: path.dirname(file) });
        installed.set(id, adopted.id);
        return adopted;
      } catch (error) {
        if (!isExistsError(error)) throw error;
        const [existing, expected] = await Promise.all([
          invoke(plugins.tools, "ui.skills.get", { id: local }),
          readFile(file, "utf8"),
        ]);
        if (existing.content === expected) {
          installed.set(id, local);
          return { id: local };
        }
        throw error;
      }
    },
    providerPreset: adoptPreset,
    modelPreset: adoptPreset,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw Error("Usage: node scripts/m1/adopt.mjs operations.json");
  const config = await json(path.resolve(process.argv[2]));
  const desktop = await connectDesktop(config.home);
  try {
    const adopter = createAdopter(desktop.invoke);
    for (const { kind, id, ...options } of config.operations) {
      if (!Object.hasOwn(adopter, kind)) throw Error("Unsupported adoption kind " + kind);
      const result = await adopter[kind](id, options);
      console.log(JSON.stringify({ id, result }));
    }
  } catch (error) {
    if (error.code === "NOT_FOUND" && error.message === "Unavailable plugin method gateways.ensureApiKey") {
      throw new Error("为已有网关补填或重复提交 API key，需要支持 gateways.ensureApiKey 的 Gate of AI（0.2.10 起）。", { cause: error });
    }
    throw error;
  } finally {
    desktop.client.close();
  }
}
