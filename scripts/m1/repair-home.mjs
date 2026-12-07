import path from "node:path";
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { readCatalog, parseJson } from "../../../vortex-of-ai/packages/ai-scroll-spec/dist/index.js";
import { writeJsonAtomic } from "../../../vortex-of-ai/packages/ai-tide-core/dist/index.js";
import { Identities } from "../../../path-of-ai/dist/identities.js";
import { GroupTemplates } from "../../../as-ai-has-written/dist/templates.js";
import { agoraRoot, localId, packageAt, resolveGroup } from "./adopt.mjs";

const primary = new Set(["astra", "sol", "neon", "deepseek-flash"]);

async function existing(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw Error("Expected regular file " + file);
    const bytes = await readFile(file, "utf8");
    return { bytes, document: JSON.parse(bytes), mode: info.mode & 0o777 };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export async function planHomeRepair(home, { deepseekGateway } = {}) {
  const identities = new Identities(home);
  const before = await identities.list();
  if (before.issues.length) throw Error("Local catalog issues: " + JSON.stringify(before.issues));
  const { templates, issues } = await new GroupTemplates(home).list();
  if (issues.length) throw Error("Local template issues: " + JSON.stringify(issues));
  const { items } = JSON.parse(await readFile(path.join(agoraRoot, "manifest.json"), "utf8"));
  const official = items.filter(row => row.upstream?.repo === "shiko-ai/market-of-ai");
  const changes = [], identityPlan = [], groupPlan = [];

  function selectHarness(target, current) {
    const matching = before.harnesses.filter(row => row.targetId === target);
    const harness = matching.find(row => row.id === current)
      ?? (matching.length === 1 ? matching[0] : undefined);
    if (!harness) throw Error("Select a registered Harness for " + target);
    return harness.id;
  }

  for (const item of official.filter(row => row.type === "identity_template")) {
    const id = localId(item.id);
    const { document } = await packageAt(item.id, "identity");
    const file = path.join("identities", id + ".json");
    const old = await existing(path.join(home, file));
    const current = old?.document ?? document;
    const next = { ...current, harness: selectHarness(item.compat.target_id, current.harness) };
    if (id === "deepseek-flash") {
      if (deepseekGateway !== undefined) next.gateway = deepseekGateway;
      const gateway = before.gateways.find(row => row.id === next.gateway);
      if (gateway && (gateway.protocol !== "anthropic-messages" || gateway.entryKind === "group")) {
        throw Error("DeepSeek requires a provider with anthropic-messages: " + next.gateway);
      }
      if (deepseekGateway && !gateway) throw Error("DeepSeek gateway not found: " + deepseekGateway);
    }
    parseJson("identity", id, next);
    const changed = !old || !isDeepStrictEqual(old.document, next);
    const previousIssues = before.identities.find(row => row.ref.identity === id)?.issues.map(issue => issue.code) ?? [];
    if (changed) changes.push({ file, old, next });
    identityPlan.push({ id, harness: next.harness, action: !old ? "create" : changed ? "repair" : "keep", previousIssues });
  }

  const ids = new Set([...before.identities.flatMap(row => row.ref.identity ?? []), ...identityPlan.map(row => row.id)]);
  const { resources: tools } = await readCatalog(home, ["skill", "mcp", "combination"]);
  const toolIds = new Set(tools.map(row => row.kind + ":" + row.id));
  for (const item of official.filter(row => row.type === "group_template")) {
    const id = localId(item.id);
    const { document } = await packageAt(item.id, "group");
    const source = resolveGroup(document, localId, target => selectHarness(target));
    const file = path.join("templates", "groups", id + ".json");
    const old = await existing(path.join(home, file));
    const group = old?.document ?? source;
    const patrolTargetExists = !source.patrol?.memberId
      || group.members.some(member => member.id === source.patrol.memberId && member.disabled !== true);
    const next = group.patrol === undefined && source.patrol?.enabled && patrolTargetExists
      ? { ...group, patrol: source.patrol }
      : group;
    for (const member of next.members) {
      if (member.identity && !ids.has(member.identity)) throw Error("Unknown local identity in " + id + ": " + member.identity);
      if (member.harness && !before.harnesses.some(row => row.id === member.harness)) {
        throw Error("Unknown local Harness in " + id + ": " + member.harness);
      }
    }
    for (const tool of [...(next.sharedTools ?? []), ...next.members.flatMap(m => m.tools ?? [])]) {
      if (!toolIds.has(tool.kind + ":" + tool.id)) throw Error("Unknown local tool in " + id + ": " + tool.id);
    }
    const changed = !old || !isDeepStrictEqual(old.document, next);
    if (changed) changes.push({ file, old, next });
    groupPlan.push({
      id, action: !old ? "create" : changed ? "repair" : "keep",
      differsFromSource: Boolean(old && !isDeepStrictEqual(old.document, source)), seats: group.members.length,
      lead: group.leadMemberId, patrol: next.patrol,
    });
  }
  return { changes, identityPlan, groupPlan, existingTemplates: templates.length };
}

export async function checkHomeRepair(home) {
  const { identities, gateways, issues } = await new Identities(home).list();
  const { templates, issues: templateIssues } = await new GroupTemplates(home).list();
  return {
    identities: identities.filter(row => primary.has(row.ref.identity)).map(row => ({
      id: row.ref.identity, harness: row.document.harness, issues: row.issues.map(issue => issue.code),
    })),
    issues, templateIssues, templates: templates.length, gatewayCount: gateways.length,
  };
}

export async function applyHomeRepair(home, plan, backupParent) {
  if (!plan.changes.length) return;
  // Preflight changed files before any write, then keep a recoverable copy outside the runtime.
  for (const { file, old } of plan.changes) {
    if ((await existing(path.join(home, file)))?.bytes !== old?.bytes) throw Error("File changed during repair: " + file);
  }
  const backup = await mkdtemp(path.join(backupParent, "agora-m1-"));
  for (const { file, old } of plan.changes.filter(change => change.old)) {
    const saved = path.join(backup, file);
    await mkdir(path.dirname(saved), { mode: 0o700, recursive: true });
    await writeFile(saved, old.bytes, { flag: "wx", mode: 0o600 });
  }
  for (const { file, old, next } of plan.changes) {
    const target = path.join(home, file);
    if (old) await writeJsonAtomic(target, next, { mode: old.mode });
    else {
      await mkdir(path.dirname(target), { mode: 0o700, recursive: true });
      await writeFile(target, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
  }
  return backup;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    home: { type: "string" }, "backup-parent": { type: "string" }, "deepseek-gateway": { type: "string" }, apply: { type: "boolean" },
  } });
  if (!values.home || !path.isAbsolute(values.home)) throw Error("Pass an absolute --home path");
  const home = values.home;
  const plan = await planHomeRepair(home, { deepseekGateway: values["deepseek-gateway"] });
  console.log(JSON.stringify({ identities: plan.identityPlan, templates: plan.groupPlan }, null, 2));
  if (values.apply) {
    if (!values["backup-parent"]) throw Error("--apply requires an existing --backup-parent directory");
    const backup = await applyHomeRepair(home, plan, path.resolve(values["backup-parent"]));
    const verified = await checkHomeRepair(home);
    console.log(JSON.stringify({ backup, verified }, null, 2));
    if (verified.issues.length || verified.templateIssues.length ||
      verified.identities.length !== primary.size || verified.identities.some(row => row.issues.includes("HARNESS_NOT_FOUND"))) {
      process.exitCode = 1;
    }
  }
}
