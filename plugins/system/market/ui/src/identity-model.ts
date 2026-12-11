import { formatVortexError, type VortexErrorOverrides } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketIssue, MarketReview, SupplyGuardDetail } from "./market-supply-contract.js";
import { pt } from "./i18n.js";

const RAW_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,}$/;
const CJK_PATTERN = /[\u4e00-\u9fff]/;

function paramString(params: MarketIssue["params"], key: string): string {
  const val = params?.[key];
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) return val.map((item) => String(item).trim()).filter(Boolean).join(", ");
  return "";
}

function formatRouteList(routes?: Array<{ gatewayId: string; model: string }>): string {
  if (!routes || routes.length === 0) return "";
  return routes.map((r) => `${r.gatewayId} → ${r.model}`).join(", ");
}

function domainErrorOverrides(): VortexErrorOverrides {
  return {
    IDENTITY_LOGIN_UNSUPPORTED: pt("path.err.IDENTITY_LOGIN_UNSUPPORTED"),
    LOGIN_REQUIRED: pt("path.err.LOGIN_REQUIRED"),
    GATEWAY_LOGIN_NOT_APPLICABLE: pt("path.err.GATEWAY_LOGIN_NOT_APPLICABLE"),
    IDENTITY_DESKTOP_UNSUPPORTED: pt("path.err.IDENTITY_DESKTOP_UNSUPPORTED"),
    IDENTITY_TAGS_LIMIT: pt("path.err.IDENTITY_TAGS_LIMIT"),
    ACCOUNT_NOT_FOUND: pt("path.err.ACCOUNT_NOT_FOUND"),
    ACCOUNT_TARGET_MISMATCH: pt("path.err.ACCOUNT_TARGET_MISMATCH"),
    PROVIDER_PRESET_LOCAL_OWNED: pt("path.err.PROVIDER_PRESET_LOCAL_OWNED"),
    SECRETARY_LOCAL_HARNESS_BOUND: pt("path.err.SECRETARY_LOCAL_HARNESS_BOUND"),
    ROUTE_PROTOCOL_MISMATCH: pt("path.err.ROUTE_PROTOCOL_MISMATCH"),
    GATEWAY_AUTH_REQUIRED: pt("path.err.GATEWAY_AUTH_REQUIRED"),
    MODEL_GROUP_VIRTUAL_MISMATCH: pt("path.supply.guard.MODEL_GROUP_VIRTUAL_MISMATCH"),
    MODEL_GROUP_ROUTE_PINNED_DIFF: pt("path.supply.guard.MODEL_GROUP_ROUTE_PINNED_DIFF"),
    MODEL_GROUP_ROUTE_PINNED_MISMATCH: pt("path.supply.guard.MODEL_GROUP_ROUTE_PINNED_MISMATCH"),
    MODEL_GROUP_MIXED_PINNED_ROUTES: pt("path.supply.guard.MODEL_GROUP_MIXED_PINNED_ROUTES"),
    MODEL_GROUP_NO_MODEL_ROUTE: pt("path.supply.guard.MODEL_GROUP_NO_MODEL_ROUTE"),
    FALLBACK_SELF_IDENTITY: pt("path.err.FALLBACK_SELF_IDENTITY"),
    PREVIEW_CHANGED: pt("path.err.PREVIEW_CHANGED"),
    LOCAL_RESOURCE_CHANGED: pt("path.err.LOCAL_RESOURCE_CHANGED"),
    CONFIRMATION_REQUIRED: pt("path.err.CONFIRMATION_REQUIRED"),
    SUPPLY_REQUIRED: pt("path.err.SUPPLY_REQUIRED"),
    COMBINATION_MISSING_LOCAL: pt("path.err.COMBINATION_MISSING_LOCAL"),
    DEPENDENCY_TARGET_CONFLICT: pt("path.err.DEPENDENCY_TARGET_CONFLICT_GENERIC"),
    DEPENDENCY_NOT_LOCKED: pt("path.err.DEPENDENCY_NOT_LOCKED_GENERIC"),
    DEPENDENCY_NOT_READY: pt("path.err.DEPENDENCY_NOT_READY_GENERIC"),
    INVALID_TEMPLATE_FIELD: pt("path.err.INVALID_TEMPLATE_FIELD_GENERIC"),
    INVALID_IDENTITY_FIELD: pt("path.err.INVALID_IDENTITY_FIELD_GENERIC"),
    TEMPLATE_STRUCTURE_INVALID: pt("path.err.TEMPLATE_STRUCTURE_INVALID"),
    TEMPLATE_CHOICE_REQUIRED: pt("path.err.TEMPLATE_CHOICE_REQUIRED"),
    IDENTITY_CHOICE_REQUIRED: pt("path.err.IDENTITY_CHOICE_REQUIRED"),
    SKILL_UNSUPPORTED: pt("path.err.SKILL_UNSUPPORTED"),
    MCP_UNSUPPORTED: pt("path.err.MCP_UNSUPPORTED"),
    LOCAL_RESOURCE_UNSAFE: pt("path.err.LOCAL_RESOURCE_UNSAFE"),
    IDENTITY_MERGE_REQUIRED: pt("path.err.IDENTITY_MERGE_REQUIRED"),
    SKILL_MERGE_REQUIRED: pt("path.err.SKILL_MERGE_REQUIRED"),
    MCP_MERGE_REQUIRED: pt("path.err.MCP_MERGE_REQUIRED"),
    LOCAL_ID_COLLISION: pt("path.err.LOCAL_ID_COLLISION"),
    PIN_MISMATCH: pt("path.err.PIN_MISMATCH"),
    SECRETARY_SESSION_CLEANUP_FAILED: pt("path.err.SECRETARY_SESSION_CLEANUP_FAILED"),
    ID_EXISTS: (err) => {
      const id = typeof err?.details?.id === "string" ? err.details.id.trim() : "";
      return id ? pt("path.err.ID_EXISTS", { id }) : pt("path.err.ID_EXISTS_GENERIC");
    },
  };
}

export function errorText(error: unknown): string {
  return formatVortexError(error, domainErrorOverrides());
}

export function formatSupplyGuardDetail(
  detail: SupplyGuardDetail | string | undefined,
  en = false,
): string | undefined {
  if (!detail) return undefined;
  if (typeof detail === "string") {
    const trimmed = detail.trim();
    if (!trimmed) return undefined;
    if (en && CJK_PATTERN.test(trimmed)) return undefined;
    return trimmed;
  }
  const { code, params } = detail;
  const model = params?.model?.trim() ?? "";
  const upstream = params?.upstreamModel?.trim() ?? "";
  const routes = formatRouteList(params?.routes);
  const protocol = params?.protocol?.trim() ?? "";
  const effort = params?.reasoningEffort?.trim() ?? "";

  switch (code) {
    case "MODEL_GROUP_VIRTUAL_MISMATCH":
      return model
        ? pt("path.supply.detail.MODEL_GROUP_VIRTUAL_MISMATCH", { model })
        : pt("path.supply.detail.MODEL_GROUP_VIRTUAL_MISMATCH_GENERIC");
    case "MODEL_GROUP_ROUTE_PINNED_DIFF":
      if (model && routes) return pt("path.supply.detail.MODEL_GROUP_ROUTE_PINNED_DIFF", { model, routes });
      if (routes) return pt("path.supply.detail.MODEL_GROUP_ROUTE_PINNED_DIFF_GENERIC", { routes });
      return pt("path.supply.guard.MODEL_GROUP_ROUTE_PINNED_DIFF");
    case "MODEL_GROUP_ROUTE_PINNED_MISMATCH":
      return routes
        ? pt("path.supply.detail.MODEL_GROUP_ROUTE_PINNED_MISMATCH", { routes })
        : pt("path.supply.guard.MODEL_GROUP_ROUTE_PINNED_MISMATCH");
    case "MODEL_GROUP_MIXED_PINNED_ROUTES":
      return routes
        ? pt("path.supply.detail.MODEL_GROUP_MIXED_PINNED_ROUTES", { routes })
        : pt("path.supply.guard.MODEL_GROUP_MIXED_PINNED_ROUTES");
    case "MODEL_GROUP_NO_MODEL_ROUTE":
      return model
        ? pt("path.supply.detail.MODEL_GROUP_NO_MODEL_ROUTE", { model })
        : pt("path.supply.detail.MODEL_GROUP_NO_MODEL_ROUTE_GENERIC");
    case "MODEL_GROUP_MODEL_ALIAS":
      if (routes) {
        return pt("path.supply.detail.MODEL_GROUP_MODEL_ALIAS_ROUTES", {
          model: model || upstream || "?",
          upstream: upstream || model || "?",
          routes,
        });
      }
      return pt("path.supply.detail.MODEL_GROUP_MODEL_ALIAS", {
        model: model || upstream || "?",
        upstream: upstream || model || "?",
      });
    case "MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS":
      return pt("path.supply.detail.MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS", {
        routes: routes || upstream || model || "?",
      });
    case "MODEL_GROUP_NO_READY_ROUTE":
      return pt("path.supply.detail.MODEL_GROUP_NO_READY_ROUTE");
    case "SUPPLY_LOGIN_UNVERIFIED":
      return pt("path.supply.detail.SUPPLY_LOGIN_UNVERIFIED");
    case "SUPPLY_REASONING_UNSUPPORTED":
      return effort
        ? pt("path.supply.detail.SUPPLY_REASONING_UNSUPPORTED", { effort })
        : pt("path.supply.detail.SUPPLY_REASONING_UNSUPPORTED_GENERIC");
    case "SUPPLY_ENGINE_UNAVAILABLE":
      return pt("path.supply.detail.SUPPLY_ENGINE_UNAVAILABLE");
    case "SUPPLY_GATEWAY_REQUIRED":
      return protocol
        ? pt("path.supply.detail.SUPPLY_GATEWAY_REQUIRED", { protocol })
        : pt("path.supply.detail.SUPPLY_GATEWAY_REQUIRED_GENERIC");
    case "SUPPLY_PROTOCOL_MISMATCH":
      return protocol
        ? pt("path.supply.detail.SUPPLY_PROTOCOL_MISMATCH", { protocol })
        : pt("path.supply.detail.SUPPLY_PROTOCOL_MISMATCH_GENERIC");
    case "SUPPLY_GATEWAY_NOT_READY":
      return pt("path.supply.detail.SUPPLY_GATEWAY_NOT_READY");
    default:
      return undefined;
  }
}

export function formatMarketIssueText(
  issue: Pick<MarketIssue, "code" | "message" | "params" | "packageId" | "field">,
  en = false,
): string {
  const params = issue.params;
  switch (issue.code) {
    case "DEPENDENCY_TARGET_CONFLICT": {
      const localId = paramString(params, "localId");
      const packages =
        paramString(params, "packages") ||
        [paramString(params, "marketId"), paramString(params, "otherMarketId")].filter(Boolean).join(", ");
      if (localId && packages) {
        return pt("path.err.DEPENDENCY_TARGET_CONFLICT", { localId, packages });
      }
      return pt("path.err.DEPENDENCY_TARGET_CONFLICT_GENERIC");
    }
    case "COMBINATION_MISSING_LOCAL": {
      const id = paramString(params, "id") || paramString(params, "localId");
      return id
        ? pt("path.err.COMBINATION_MISSING_LOCAL_ID", { id })
        : pt("path.err.COMBINATION_MISSING_LOCAL");
    }
    case "DEPENDENCY_NOT_LOCKED": {
      const marketId = paramString(params, "marketId") || paramString(params, "id") || issue.packageId || "";
      return marketId
        ? pt("path.err.DEPENDENCY_NOT_LOCKED", { marketId })
        : pt("path.err.DEPENDENCY_NOT_LOCKED_GENERIC");
    }
    case "DEPENDENCY_NOT_READY": {
      const marketId = paramString(params, "marketId") || paramString(params, "id") || issue.packageId || "";
      return marketId
        ? pt("path.err.DEPENDENCY_NOT_READY", { marketId })
        : pt("path.err.DEPENDENCY_NOT_READY_GENERIC");
    }
    case "INVALID_TEMPLATE_FIELD": {
      const field = paramString(params, "field") || issue.field || "";
      return field
        ? pt("path.err.INVALID_TEMPLATE_FIELD", { field })
        : pt("path.err.INVALID_TEMPLATE_FIELD_GENERIC");
    }
    case "INVALID_IDENTITY_FIELD": {
      const field = paramString(params, "field") || issue.field || "";
      return field
        ? pt("path.err.INVALID_IDENTITY_FIELD", { field })
        : pt("path.err.INVALID_IDENTITY_FIELD_GENERIC");
    }
    case "TOOL_NOT_FOUND": {
      const id = paramString(params, "id");
      const combination = paramString(params, "combination");
      const kind = paramString(params, "kind") || "tool";
      if (id && combination) return pt("path.err.TOOL_NOT_FOUND_COMBO", { id, combination });
      if (id) return pt("path.err.TOOL_NOT_FOUND_PARAM", { kind, id });
      return pt("path.issue.TOOL_NOT_FOUND.title");
    }
    case "TOOL_VERSION_UNSUPPORTED": {
      const id = paramString(params, "id");
      const combination = paramString(params, "combination");
      const kind = paramString(params, "kind") || "tool";
      const version = paramString(params, "version");
      if (id && version) return pt("path.err.TOOL_VERSION_UNSUPPORTED_PARAM", { kind, id, version });
      if (id && combination) return pt("path.err.TOOL_VERSION_UNSUPPORTED_COMBO", { id, combination });
      return pt("path.issue.TOOL_VERSION_UNSUPPORTED.title");
    }
    case "TOOL_CONFLICT": {
      const id = paramString(params, "id");
      const combination = paramString(params, "combination");
      const target = paramString(params, "target") || paramString(params, "key") || id;
      if (id && combination) return pt("path.err.TOOL_CONFLICT_COMBO", { id, combination });
      if (target) return pt("path.err.TOOL_CONFLICT_PARAM", { target });
      return pt("path.issue.TOOL_CONFLICT.title");
    }
    default:
      break;
  }

  const overrides = domainErrorOverrides();
  const mapped = overrides[issue.code];
  const mappedText = typeof mapped === "string" ? mapped : undefined;
  const rawMessage = issue.message?.trim() ?? "";
  if (mappedText) {
    if (!rawMessage || RAW_CODE_PATTERN.test(rawMessage) || (en && CJK_PATTERN.test(rawMessage))) {
      return mappedText;
    }
    return rawMessage;
  }
  if (rawMessage && !RAW_CODE_PATTERN.test(rawMessage) && (!en || !CJK_PATTERN.test(rawMessage))) {
    return rawMessage;
  }
  return formatVortexError({ code: issue.code, message: !en && rawMessage ? rawMessage : undefined }, overrides);
}

export function formatMarketReviewText(
  review: Pick<MarketReview, "kind" | "label" | "value" | "detail" | "packageId">,
  en = false,
): { label: string; value: string } {
  const detail = review.detail;
  const rawLabel = review.label?.trim() ?? "";
  const rawValue = review.value?.trim() ?? "";
  if (detail?.code === "SECRETARY_IDENTITY_REBIND") {
    const identityId = paramString(detail.params, "identityId") || rawValue.split("（")[0]?.trim() || "";
    return {
      label: pt("path.review.SECRETARY_IDENTITY_REBIND.label"),
      value: pt("path.review.SECRETARY_IDENTITY_REBIND.value", { identityId: identityId || review.packageId }),
    };
  }
  if (detail?.code === "TOOL_SCOPE_EXPANDED") {
    const tools = paramString(detail.params, "tools") || review.packageId;
    const seats = paramString(detail.params, "seats") || (en ? "shared group tools" : "全组共享");
    return {
      label: pt("path.review.TOOL_SCOPE_EXPANDED.label"),
      value: pt("path.review.TOOL_SCOPE_EXPANDED.value", { tools, seats }),
    };
  }
  if (detail?.code === "TOOL_KEEP_EXISTING") {
    return {
      label: pt("path.review.TOOL_KEEP_EXISTING.label"),
      value: rawValue || paramString(detail.params, "id") || paramString(detail.params, "package") || review.packageId,
    };
  }
  if (detail?.code === "TOOL_INSTALL_OR_REPLACE") {
    return {
      label: pt("path.review.TOOL_INSTALL_OR_REPLACE.label"),
      value: rawValue || paramString(detail.params, "id") || paramString(detail.params, "package") || review.packageId,
    };
  }
  if (detail?.code === "TOOL_COMBINATION_ATTACH") {
    return {
      label: pt("path.review.TOOL_COMBINATION_ATTACH.label"),
      value: rawValue || paramString(detail.params, "id") || review.packageId,
    };
  }
  if (detail?.code === "BROWSER_PROFILE_REUSE") {
    return {
      label: pt("path.review.BROWSER_PROFILE.label"),
      value: rawValue || paramString(detail.params, "id") || review.packageId,
    };
  }
  if (detail?.code === "SUPPLY_BINDING_CONFIRM") {
    return {
      label: pt("path.review.SUPPLY_BINDING.label"),
      value: rawValue || paramString(detail.params, "name") || review.packageId,
    };
  }

  if (!en) {
    return { label: rawLabel, value: rawValue };
  }

  const label = CJK_PATTERN.test(rawLabel)
    ? review.kind === "tools"
      ? pt("path.review.TOOL_MOUNT.label")
      : rawLabel.includes("秘书")
        ? pt("path.review.SECRETARY_IDENTITY_REBIND.label")
        : rawLabel.includes("浏览器")
          ? pt("path.review.BROWSER_PROFILE.label")
          : pt("path.review.SUPPLY_BINDING.label")
    : rawLabel;

  let value = rawValue;
  if (CJK_PATTERN.test(rawValue)) {
    if (rawValue.includes("活跃会话") || rawLabel.includes("秘书")) {
      const identityId = rawValue.split("（")[0]?.trim() || review.packageId;
      value = pt("path.review.SECRETARY_IDENTITY_REBIND.value", { identityId });
    } else {
      const stripped = rawValue.replace(/[\u4e00-\u9fff（）【】「」：，。、；！？·]+/g, " ").replace(/\s+/g, " ").trim();
      value = stripped || review.packageId;
    }
  }
  return { label, value };
}

export function formatUpgradeWarningText(warning: { code: string } | string | undefined): string | undefined {
  if (!warning) return undefined;
  const code = typeof warning === "string" ? warning.trim() : warning.code?.trim();
  if (!code) return undefined;
  if (code === "SECRETARY_SESSION_CLEANUP_FAILED") {
    return pt("path.err.SECRETARY_SESSION_CLEANUP_FAILED");
  }
  return errorText({ code });
}
