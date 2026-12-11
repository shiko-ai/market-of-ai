import { useCallback, useEffect, useRef, useState } from "react";
import {
  normalizeScenarioRef,
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
  type ScenarioRef,
  type UiBridge,
} from "@vortex-of-ai/ai-law-contracts";
import { Button, Notice, PaperSegmented, useUiBridge, useUiEvent } from "@vortex-of-ai/ai-weaver-ui/react";
import type { IdentityPublicationDraft, IdentityPublicationForm as IdentityForm, IdentityPublicationSource, IdentityRevisionDraft } from "../../../src/market-identity-publication.js";
import type { PublicationAccount, PublicationDraft, PublicationDraftView, PublicationReview, PublicationTaxonomy } from "../../../src/market-publication.js";
import { publicationResultLink } from "../../../src/market-publication-links.js";
import type { PublicationDownloadBinding, PublicationDownloadReceipt } from "../../../src/market-publication-download.js";
import type { PublicationDiskOutcome } from "../../../src/market-publication-worker.js";
import type { AuthorRevisionDraft } from "../../../src/market-author-revision.js";
import type { FieldContributionDraft } from "../../../src/market-field-contribution.js";
import type { McpPublicationDraft, McpPublicationForm as McpForm, McpPublicationInspection } from "../../../src/market-mcp-publication.js";
import type { SkillPublicationDraft, SkillPublicationForm as SkillForm } from "../../../src/market-skill-publication.js";
import type { SkillContributionDraft } from "../../../src/market-skill-contribution.js";
import type { TelegramPublicationDraft } from "../../../src/market-telegram-publication.js";
import type { TemplatePublicationDraft, TemplatePublicationForm as TemplateForm } from "../../../src/market-template-publication.js";
import { templateLabels } from "@shiko-ai/system-shared/browser";
import type { MarketAdoptedCopy, MarketCatalogItem, MarketPin } from "@shiko-ai/system-shared/browser";
import { PURPOSE_LABEL, templatePurpose, type PurposeTemplateType } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketFieldLifecycle, type FieldAction } from "./MarketFieldLifecycle.js";
import { MarketSkillLifecycle } from "./MarketSkillLifecycle.js";
import { McpPublicationForm } from "./MarketMcpPublicationForm.js";
import { IdentityPublicationForm, SelectField, SkillContributionForm, SkillPublicationForm, TextField } from "./MarketPublicationForms.js";
import { TemplatePublicationForm } from "./MarketTemplatePublicationForm.js";

type Draft = PublicationDraftView<PublicationDraft | SkillPublicationDraft | IdentityPublicationDraft | McpPublicationDraft | TemplatePublicationDraft |
  IdentityRevisionDraft | AuthorRevisionDraft | FieldContributionDraft | SkillContributionDraft | TelegramPublicationDraft>;
type Problem = { path: string; message: string };
type HostRollback = Pick<PublicationDiskOutcome, "reason" | "verifiedZero"> & { retained: string[]; directory?: undefined };

export function publicationDiskIssues(outcome: PublicationDiskOutcome | HostRollback | undefined): Problem[] {
  if (!outcome || !Array.isArray(outcome.retained)) return [];
  return [
    { path: outcome.directory ?? "宿主缓存", message: outcome.reason },
    ...outcome.retained.map(item => {
      if (typeof item === "string") {
        return { path: item, message: outcome.verifiedZero ? "宿主已验零，文件保留。" : "宿主未确认文件数据状态。" };
      }
      const location = item.state === "retained" ? "保留。" : "原记录位置，当前路径未确认。";
      const data = item.kind === "directory" ? "目录"
        : item.verifiedZero ? "原文件已验零。"
        : item.truncated ? "已截断，长度未确认。" : "数据状态未确认。";
      return { path: item.path, message: data + location };
    }),
  ];
}
const prefix = "market.publish.";
const modes = { skill: "Skill", mcp: "MCP", identity: "身份模板", ...templateLabels, telegram: "Telegram 渠道包" };
type PublicationType = keyof typeof modes;
export type MarketPublicationMode =
  | PublicationType
  | `${Exclude<PublicationType, "skill" | "telegram">}Revision`
  | `${Exclude<PublicationType, "telegram">}Contribution`
  | "skillById";
const isRevision = (mode: MarketPublicationMode) => mode.endsWith("Revision");
const isContribution = (mode: MarketPublicationMode) => mode.endsWith("Contribution");
const publicationType = (mode: MarketPublicationMode) => mode === "skillById"
  ? "skill" : mode.replace(/(?:Revision|Contribution)$/, "") as PublicationType;
const loginActions = {
  "logged-in": { method: "signOut", label: "退出市场账号" },
  "logging-in": { method: "cancelSignIn", label: "取消登录" },
  "logged-out": { method: "signIn", label: "使用 GitHub 登录" },
  expired: { method: "signIn", label: "重新登录" },
};

const fileChanges = { added: "新增", modified: "修改", removed: "删除", unchanged: "无改动" };
const writeAuthorizationText = {
  required: "请为本次回传单独授权 GitHub 仓库写入。",
  pending: "请在系统浏览器完成 GitHub 写授权，再返回此草稿。",
  ready: "GitHub 写授权已就绪。请核对后确认。",
  denied: "GitHub 写授权未完成，可以重新授权。",
  failed: "GitHub 写授权失败，请核对授权账号后重试。",
  expired: "GitHub 写授权已过期，请重新授权。",
};
type ReviewFile = PublicationReview["files"][number];

function ReviewContent({ title, content }: { title: string; content: Pick<ReviewFile, "bytes" | "text" | "truncated" | "sha256"> }) {
  return <section><h4>{title}</h4>
    {content.bytes === 0 ? <pre>（空文件）</pre> : content.text === undefined
      ? <span title={content.sha256}>二进制文件 · {content.bytes.toLocaleString()} B</span>
      : <pre>{content.text}{content.truncated ? "\n…" : ""}</pre>}
  </section>;
}

function ReviewFiles({ review }: { review: PublicationReview }) {
  const files = review.base
    ? review.files.filter(({ change, unchanged }) => change ? change !== "unchanged" : !unchanged)
    : review.files;
  return <ul className="market-packages">{files.map(file => {
    const change = file.change ?? (file.unchanged ? "unchanged" : file.before ? "modified" : undefined);
    const removed = change === "removed";
    const before = change === "modified" || removed ? file.before : undefined;
    const bytes = removed ? file.before?.bytes ?? 0 : file.bytes;
    return <li key={file.path}>
      <details><summary>
        <code>{file.path}</code> <small>{change && fileChanges[change] + " · "}{bytes.toLocaleString()} B</small>
      </summary>
        {file.oldMode && file.mode && file.oldMode !== file.mode && <p>文件权限 <code>{file.oldMode} → {file.mode}</code></p>}
        <div className="market-skill-diff">
          {before && <ReviewContent title="封存基线" content={before}/>}
          {!removed && <ReviewContent title="送审内容" content={file}/>}
        </div>
      </details>
    </li>;
  })}</ul>;
}

const sanitizeNoticeByType: Record<PublicationType, readonly string[]> = {
  identity: [
    "本机「我的标签」与本地安装追踪记录",
    "本机模型网关绑定、账号凭据与独立浏览器资料目录",
    "本机执行权限（避免下载者在不知情时被动开启高权限）；头像可按需勾选公开",
  ],
  secretary_template: [
    "本机「我的标签」与本地安装追踪记录",
    "本机运行时记忆、实际聊天历史、外部渠道会话与自主审批权限",
    "本机账号凭据与绝对文件路径；头像可按需勾选公开",
  ],
  group_template: [
    "本机「我的标签」与本地安装追踪记录",
    "实际项目组聊天记录、工作区目录路径与凭据",
  ],
  provider_preset: [
    "本机 API 密钥 / 令牌等凭据明文（绝不上传）",
    "本机「我的标签」、私有请求头与代理配置",
  ],
  mcp: [
    "本机密钥明文（仅保留变量名占位引用）",
    "本机「我的标签」与绝对工作目录路径",
  ],
  skill: [
    ".env 等本机配置文件、疑似密钥明文与本机绝对路径（自动扫描拦截）",
    "本机「我的标签」与本地追踪记录",
  ],
  telegram: [
    "仅上传选中的试签归档与校验信息，不读取本机个人聊天与密钥",
  ],
};

const adoptedTypeForPublication: Record<Exclude<PublicationType, "telegram">, MarketAdoptedCopy["type"]> = {
  skill: "skill",
  mcp: "mcp",
  identity: "identity_template",
  group_template: "group_template",
  secretary_template: "secretary_template",
  provider_preset: "provider_preset",
};

const dirForPublication: Record<Exclude<PublicationType, "telegram">, string> = {
  skill: "skills",
  mcp: "mcps",
  identity: "identity-templates",
  group_template: "group-templates",
  secretary_template: "secretary-templates",
  provider_preset: "provider-presets",
};

function sanitizeSlugSegment(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

function suggestUniqueSlug(baseSlug: string, dirPrefix: string, takenIds: ReadonlySet<string>, login?: string): string {
  const cleanBase = sanitizeSlugSegment(baseSlug) || "template";
  const isValid = (s: string) => /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(s);
  const fit = (base: string, suffix: string) => {
    const cleanSuffix = sanitizeSlugSegment(suffix);
    if (!cleanSuffix) return base.slice(0, 64).replace(/-+$/, "");
    const maxBase = Math.max(2, 63 - cleanSuffix.length);
    return `${base.slice(0, maxBase).replace(/-+$/, "")}-${cleanSuffix}`;
  };
  const candidates: string[] = [];
  if (login) candidates.push(fit(cleanBase, login));
  candidates.push(fit(cleanBase, "custom"));
  for (let n = 2; n <= 99; n += 1) candidates.push(fit(cleanBase, String(n)));
  for (const candidate of candidates) {
    if (isValid(candidate) && !takenIds.has(`${dirPrefix}/${candidate}`)) return candidate;
  }
  return fit(cleanBase, "custom");
}

type PublishedPin = (type: PurposeTemplateType, slug: string) => MarketPin | undefined;

export function MarketPublicationPanel({
  onClose,
  initialMode = "skill",
  initialLocalId,
  initialSkillDir,
  allowedTypes,
  returnLabel,
  companionScenarioRef,
  onOfflineExport,
  publishedPin,
}: {
  onClose: () => void;
  initialMode?: MarketPublicationMode;
  initialLocalId?: string;
  initialSkillDir?: string;
  allowedTypes?: readonly PublicationType[];
  returnLabel?: string;
  companionScenarioRef?: ScenarioRef;
  onOfflineExport?: () => void;
  publishedPin?: PublishedPin;
}) {
  const bridge = useUiBridge();
  const [requestedMode, setMode] = useState(initialMode);
  const [preferredLocalId, setPreferredLocalId] = useState(initialLocalId);
  const [adoptedCopies, setAdoptedCopies] = useState<MarketAdoptedCopy[]>([]);
  const [catalogItems, setCatalogItems] = useState<MarketCatalogItem[]>([]);
  const [telegramAllowed, setTelegramAllowed] = useState(false);
  const eligibilityRequest = useRef(0);
  const contextRequest = useRef(0);
  const autoRoutedRef = useRef(false);
  const refreshContext = useCallback(() => {
    if (!bridge) return;
    const seq = ++contextRequest.current;
    void bridge.invoke<{ copies?: MarketAdoptedCopy[] }>("market.adopted.list", { refresh: false }).then(
      (res) => { if (seq === contextRequest.current) setAdoptedCopies(res?.copies ?? []); },
      () => { if (seq === contextRequest.current) setAdoptedCopies([]); },
    );
    void bridge.invoke<{ items?: MarketCatalogItem[] }>("market.list", { refresh: false }).then(
      (res) => { if (seq === contextRequest.current) setCatalogItems(res?.items ?? []); },
      () => { if (seq === contextRequest.current) setCatalogItems([]); },
    );
  }, [bridge]);
  useEffect(() => {
    setMode(initialMode);
    setPreferredLocalId(initialLocalId);
    autoRoutedRef.current = false;
    refreshContext();
  }, [initialMode, initialLocalId, refreshContext]);
  useEffect(() => {
    return () => { contextRequest.current++; };
  }, []);
  const [account, setAccount] = useState<PublicationAccount>();
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountError, setAccountError] = useState("");
  const accountSeq = useRef(0);
  const refreshTopAccount = useCallback(async () => {
    if (!bridge) return;
    const seq = ++accountSeq.current;
    try {
      const next = await bridge.invoke<PublicationAccount>(prefix + "account");
      if (seq === accountSeq.current) setAccount(next);
    } catch {
      // Handled inside body too.
    }
  }, [bridge]);
  useEffect(() => {
    void refreshTopAccount();
  }, [refreshTopAccount]);
  useUiEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, () => {
    void refreshTopAccount();
    refreshContext();
  });
  const refreshTelegramAccess = useCallback(() => {
    setTelegramAllowed(false);
    const id = ++eligibilityRequest.current;
    void bridge?.invoke<{ can_submit: boolean }>(prefix + "telegram.access").then(result => {
      if (id === eligibilityRequest.current) setTelegramAllowed(result?.can_submit === true);
    }, () => undefined);
  }, [bridge]);
  useEffect(() => {
    refreshTelegramAccess();
    return () => { eligibilityRequest.current++; };
  }, [refreshTelegramAccess]);
  useUiEvent(PLATFORM_ACCOUNT_CHANGED_EVENT, refreshTelegramAccess);
  const mode = requestedMode === "telegram" && !telegramAllowed ? "skill" : requestedMode;
  const type = publicationType(mode);
  const revision = isRevision(mode);
  const contributionMode = isContribution(mode);
  const stripItems = sanitizeNoticeByType[type];
  const visibleModes = (Object.keys(modes) as PublicationType[])
    .filter(tab => tab !== "telegram" || telegramAllowed)
    .filter(tab => !allowedTypes?.length || allowedTypes.includes(tab));
  const singleTypeScoped = visibleModes.length === 1;
  const pageTitle = singleTypeScoped ? `发布${modes[type]}到市场` : "发布到市场";
  const typeAdoptedCopies = type === "telegram"
    ? []
    : adoptedCopies.filter(copy => copy.type === adoptedTypeForPublication[type]);
  const myLogin = account?.state === "logged-in" ? account.user?.github_login?.toLowerCase() : undefined;
  const catalogById = new Map(catalogItems.map(item => [item.id, item]));
  const myOwnedAdoptedCopies = typeAdoptedCopies.filter(copy => {
    const item = catalogById.get(copy.base.id);
    return Boolean(item && myLogin && item.owner_github && item.owner_github.toLowerCase() === myLogin);
  });
  const thirdPartyAdoptedCopies = typeAdoptedCopies.filter(copy => {
    const item = catalogById.get(copy.base.id);
    return !item || !myLogin || !item.owner_github || item.owner_github.toLowerCase() !== myLogin;
  });
  const activeAdoptedCopy = preferredLocalId
    ? typeAdoptedCopies.find(copy => copy.localId === preferredLocalId)
    : undefined;
  const activeCatalogItem = activeAdoptedCopy ? catalogById.get(activeAdoptedCopy.base.id) : undefined;
  const activeOwnedByMe = Boolean(
    activeCatalogItem && myLogin && activeCatalogItem.owner_github && activeCatalogItem.owner_github.toLowerCase() === myLogin,
  );
  const activeIsThirdParty = Boolean(activeAdoptedCopy && !activeOwnedByMe);
  const activeAuthorLabel = activeCatalogItem?.source === "official"
    ? "官方"
    : activeCatalogItem?.owner_github
      ? `@${activeCatalogItem.owner_github}`
      : "原作者";
  useEffect(() => {
    if (autoRoutedRef.current || !catalogItems.length || type === "telegram" || mode === "skillById") return;
    if (revision && preferredLocalId && myLogin) {
      const targetCopy = typeAdoptedCopies.find(copy => copy.localId === preferredLocalId);
      const targetItem = targetCopy ? catalogById.get(targetCopy.base.id) : undefined;
      const owned = Boolean(targetItem && targetItem.owner_github && targetItem.owner_github.toLowerCase() === myLogin);
      if (targetCopy && !owned) {
        autoRoutedRef.current = true;
        setMode(`${type}Contribution` as MarketPublicationMode);
        return;
      }
    }
    if (!initialLocalId || !myLogin || revision || contributionMode) return;
    const ownedCopy = myOwnedAdoptedCopies.find(copy => copy.localId === initialLocalId);
    autoRoutedRef.current = true;
    if (ownedCopy) {
      setMode(type === "skill" ? "skillContribution" : `${type}Revision`);
    }
  }, [catalogItems.length, contributionMode, initialLocalId, mode, myLogin, myOwnedAdoptedCopies, preferredLocalId, revision, type, typeAdoptedCopies]);
  const switchToUpdate = useCallback((localId?: string) => {
    if (localId) setPreferredLocalId(localId);
    if (type === "skill") setMode("skillContribution");
    else if (type !== "telegram") setMode(`${type}Revision`);
  }, [type]);
  const switchToContribution = useCallback((localId?: string) => {
    if (localId) setPreferredLocalId(localId);
    if (type !== "telegram") setMode(`${type}Contribution` as MarketPublicationMode);
  }, [type]);
  const switchToNew = useCallback(() => {
    if (type !== "telegram") setMode(type);
  }, [type]);
  const topLoginAction = account && loginActions[account.state];
  const inUpdateMode = revision || contributionMode;
  const scopedToLocalObject = Boolean(preferredLocalId);
  const showIntentCards = type !== "telegram" && mode !== "skillById" && (activeIsThirdParty || contributionMode);
  const showGenericCopySwitches = !scopedToLocalObject && (myOwnedAdoptedCopies.length > 0 || thirdPartyAdoptedCopies.length > 0);
  const showToolbar = !singleTypeScoped || (!showIntentCards && (inUpdateMode || showGenericCopySwitches));
  return <div className="paper-scroll-body sp-market-market"><div className="sp-instrument">
    <section className="market-inspector" aria-label="市场投稿">
      <div className="market-pub-shell">
        <header className="market-pub-header">
          <div className="market-pub-header-left">
            <Button size="small" variant="quiet" onClick={onClose}>{returnLabel || "返回市场"}</Button>
            <h2>{pageTitle}</h2>
          </div>
          <div className="market-pub-header-right">
            {onOfflineExport && (
              <Button size="small" variant="quiet" onClick={onOfflineExport}>导出私有分享包（不上 GitHub）</Button>
            )}
          </div>
        </header>
        {account && topLoginAction && <div className="market-pub-account-bar">
          <span className="market-pub-account-meta">
            {account.state === "logging-in"
              ? <span role="status">请在系统浏览器完成 GitHub 登录…</span>
              : account.state === "logged-in" && account.user
                ? <>GitHub 发布账号 <strong>{account.user.github_login ? "@" + account.user.github_login : account.user.display_name ?? "已登录"}</strong></>
                : "请先登录 GitHub，再预览脱敏送审文件并一键提交审核"}
          </span>
          <Button size="small" disabled={accountBusy} busy={accountBusy} variant={topLoginAction.method === "signIn" ? "primary" : "quiet"}
            onClick={() => {
              setAccountBusy(true);
              setAccountError("");
              void bridge?.invoke(prefix + topLoginAction.method)
                .then(() => refreshTopAccount())
                .catch((err) => setAccountError(formatPublicationError(err)))
                .finally(() => setAccountBusy(false));
            }}>{topLoginAction.label}</Button>
        </div>}
        {accountError && <div className="market-issue" role="alert">{accountError}</div>}
        <Notice tone="info" title="公开发布前将自动脱敏，以下本机私密信息绝不会上传">
          <ul className="sp-publish-strip-list">
            {stripItems.map((item) => <li key={item}>{item}</li>)}
          </ul>
        </Notice>
        {showToolbar && (
          <div className="market-pub-toolbar">
            {!singleTypeScoped && (
              <PaperSegmented
                ariaLabel="投稿类型"
                value={type}
                options={visibleModes.map(tab => ({ value: tab, label: modes[tab] }))}
                onChange={next => setMode(next as PublicationType)}
              />
            )}
            {type !== "telegram" && !showIntentCards && (
              inUpdateMode ? (
                <Button size="small" variant="quiet" onClick={switchToNew}>
                  改为发布全新{modes[type]}
                </Button>
              ) : showGenericCopySwitches ? (
                <div className="market-actions" style={{ marginTop: 0 }}>
                  {myOwnedAdoptedCopies.length > 0 && (
                    <Button size="small" variant="quiet" onClick={() => switchToUpdate(myOwnedAdoptedCopies[0]?.localId)}>
                      更新我已发布的{modes[type]}（{myOwnedAdoptedCopies.length}）
                    </Button>
                  )}
                  {thirdPartyAdoptedCopies.length > 0 && (
                    <Button size="small" variant="quiet" onClick={() => switchToContribution(thirdPartyAdoptedCopies[0]?.localId)}>
                      向原作者提改进建议（{thirdPartyAdoptedCopies.length}）
                    </Button>
                  )}
                </div>
              ) : null
            )}
          </div>
        )}
        {showIntentCards && (
          <div className="market-intent-cards" role="group" aria-label="选择提交方式">
            <button
              type="button"
              className={`market-intent-card${contributionMode ? " is-active" : ""}`}
              aria-pressed={contributionMode}
              onClick={() => switchToContribution(activeAdoptedCopy?.localId ?? thirdPartyAdoptedCopies[0]?.localId)}
            >
              <strong>向{activeAdoptedCopy ? `${activeAuthorLabel}` : "原作者"}提改进建议（不新增市场条目）</strong>
              <span>
                {activeAdoptedCopy
                  ? `把你对「${activeCatalogItem?.name || activeAdoptedCopy.name || activeAdoptedCopy.base.id}」的改动以 PR 发给${activeAuthorLabel}，合并后原条目升级版本，不会在市场多出一条记录。`
                  : "把你对已有市场条目的改动以 PR 发给原作者，合并后原条目升级版本，不会在市场多出一条重复记录。"}
              </span>
            </button>
            <button
              type="button"
              className={`market-intent-card${!contributionMode && !revision ? " is-active" : ""}`}
              aria-pressed={!contributionMode && !revision}
              onClick={switchToNew}
            >
              <strong>发布为我的独立新模板（使用新 ID）</strong>
              <span>
                基于当前配置发布为你自己维护的全新条目，系统会自动分配不冲突的资源 ID，不会覆盖原作者。
              </span>
            </button>
          </div>
        )}
        <PublicationBody
          key={mode + ":" + (type === publicationType(initialMode) ? (initialLocalId ?? initialSkillDir ?? "") : "")}
          mode={mode}
          initialLocalId={type === publicationType(initialMode) ? preferredLocalId : undefined}
          initialSkillDir={mode === initialMode ? initialSkillDir : undefined}
          adoptedCopies={typeAdoptedCopies}
          catalogItems={catalogItems}
          onSwitchToUpdate={switchToUpdate}
          onLocalIdChange={setPreferredLocalId}
          onFinishAndClose={onClose}
          returnLabel={returnLabel}
          companionScenarioRef={companionScenarioRef}
          publishedPin={publishedPin}
        />
      </div>
    </section>
  </div></div>;
}

export function PublicationDownloadButton({ bridge, method, binding, busy, run, onSaved }: {
  bridge: UiBridge | null; method: string; binding: PublicationDownloadBinding; busy: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  onSaved: (receipt: PublicationDownloadReceipt) => void;
}) {
  if (!bridge?.chooseDirectoryTarget) return null;
  return <Button variant="quiet" disabled={busy} onClick={() => {
    const clickedDraft = { ...binding };
    return run(async () => {
      const target = await bridge.chooseDirectoryTarget?.({ title: "选择保存草稿原件的空目录", createDirectory: true });
      if (target) {
        const { path: directory, dev, ino, parentDev, parentIno } = target;
        onSaved(await bridge.invoke<PublicationDownloadReceipt>(method, { directory, dev, ino, parentDev, parentIno, ...clickedDraft }));
      }
    });
  }}>下载草稿原件</Button>;
}

export function downloadForReview(download: PublicationDownloadReceipt | undefined, remote: Draft["remote"]) {
  if (download && remote && download.origin === remote.origin && download.accountId === remote.accountId &&
      download.draftId === remote.review.id && download.itemId === remote.review.item_id && download.version === remote.review.version) {
    return download;
  }
}

function formatPublicationError(error: unknown): string {
  const rawMessage = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown } | null)?.message === "string"
      ? String((error as { message: string }).message)
      : "";
  const clean = rawMessage.trim();
  if (clean && /[\u4e00-\u9fff]/.test(clean) && !/^(Error|VortexError):/i.test(clean)) {
    return clean;
  }
  return errorText(error);
}

function PublicationBody({ mode, initialLocalId, initialSkillDir, adoptedCopies, catalogItems, onSwitchToUpdate, onLocalIdChange, onFinishAndClose, returnLabel, companionScenarioRef, publishedPin }: {
  mode: MarketPublicationMode;
  initialLocalId?: string;
  initialSkillDir?: string;
  adoptedCopies: MarketAdoptedCopy[];
  catalogItems: MarketCatalogItem[];
  onSwitchToUpdate: (localId?: string) => void;
  onLocalIdChange?: (localId: string | undefined) => void;
  onFinishAndClose: () => void;
  returnLabel?: string;
  companionScenarioRef?: ScenarioRef;
  publishedPin?: PublishedPin;
}) {
  const bridge = useUiBridge();
  const base = prefix + mode + ".";
  const contribution = isContribution(mode);
  const skillContributionMode = mode === "skillContribution";
  const byId = mode === "skillById";
  const [draftNumber, setDraftNumber] = useState("");
  const telegram = mode === "telegram";
  const reviewOnly = byId || telegram;
  const [draft, setDraft] = useState<Draft>();
  const [account, setAccount] = useState<PublicationAccount>();
  const [taxonomy, setTaxonomy] = useState<PublicationTaxonomy>();
  const [sources, setSources] = useState<IdentityPublicationSource[]>([]);
  const [identities, setIdentities] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [copiedLink, setCopiedLink] = useState<string>();
  const [download, setDownload] = useState<PublicationDownloadReceipt>();
  const [failure, setFailure] = useState<{ message: string; issues?: Problem[] }>();
  const [pickedRevisionCopy, setPickedRevisionCopy] = useState<string>(() => initialLocalId ?? "");
  const [repickingDiff, setRepickingDiff] = useState(false);
  const [changeNote, setChangeNote] = useState("");
  const [autoRenamedFrom, setAutoRenamedFrom] = useState<{ origName: string; origOwner: string; nextSlug: string } | null>(null);
  const opaqueScenarioRef = normalizeScenarioRef(companionScenarioRef);
  const refreshed = useRef<string | undefined>(undefined);
  const autoSelectedKeyRef = useRef("");
  const autoDefaultsAppliedRef = useRef("");
  const autoSlugFixedRef = useRef("");
  const justSubmittedRef = useRef(false);
  const autoClearedReceiptRef = useRef(false);
  const accountRequest = useRef(0);
  const editQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const enqueueEdit = useCallback((method: "edit" | "editVersion", payload: object, onErr?: (error: unknown) => void) => {
    if (!bridge) return;
    const task = editQueueRef.current
      .catch(() => undefined)
      .then(() => bridge.invoke(base + method, payload as Record<string, unknown>))
      .catch((error) => { onErr?.(error); });
    editQueueRef.current = task;
  }, [base, bridge]);

  useEffect(() => {
    if (pickedRevisionCopy && adoptedCopies.some(c => c.localId === pickedRevisionCopy)) return;
    if (initialLocalId && adoptedCopies.some(c => c.localId === initialLocalId)) {
      setPickedRevisionCopy(initialLocalId);
    } else if (adoptedCopies.length === 1) {
      setPickedRevisionCopy(adoptedCopies[0].localId);
    }
  }, [adoptedCopies, initialLocalId, pickedRevisionCopy]);
  const showError = useCallback((error: unknown) => {
    const details = (error as { details?: {
      code?: string; issues?: Problem[]; rollback?: PublicationDiskOutcome | HostRollback; cache?: PublicationDiskOutcome;
    } } | null)?.details;
    setFailure({ message: formatPublicationError(error), issues: [
      ...(details?.issues ?? []), ...publicationDiskIssues(details?.rollback), ...publicationDiskIssues(details?.cache),
    ] });
    if (details?.code === "WRITE_AUTH_REQUIRED") setDraft(current => current?.remote ? {
      ...current, remote: { ...current.remote, review: { ...current.remote.review, write_authorization: undefined } },
    } : current);
  }, []);
  const refreshAccount = useCallback(async () => {
    if (!bridge) return;
    const request = ++accountRequest.current;
    const [connection, draft] = await Promise.all([
      bridge.invoke<PublicationAccount>(prefix + "account").then(connection => {
        if (reviewOnly && request === accountRequest.current) setAccount(connection);
        return connection;
      }),
      bridge.invoke<Draft>(base + "load").catch(error => {
        if (reviewOnly && request === accountRequest.current) setDraft(undefined);
        throw error;
      }),
    ]);
    if (request === accountRequest.current) {
      setAccount(connection);
      setDraft(draft);
    }
  }, [base, bridge, reviewOnly]);
  const load = useCallback(async () => {
    if (!bridge) return;
    setFailure(undefined);
    try {
      await refreshAccount();
      if (!reviewOnly && !contribution && !isRevision(mode)) setSources(await bridge.invoke<IdentityPublicationSource[]>(base + "sources"));
    } catch (error) { showError(error); }
  }, [bridge, refreshAccount, showError, base, mode, reviewOnly, contribution]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (autoClearedReceiptRef.current || justSubmittedRef.current || !bridge || !draft || reviewOnly) return;
    if (draft.remote?.review.result?.status !== "PR_CREATED") return;
    const prevLocalId = "localId" in draft ? draft.localId : undefined;
    if (initialLocalId && prevLocalId && prevLocalId === initialLocalId) return;
    autoClearedReceiptRef.current = true;
    void action("new");
  }, [bridge, draft, initialLocalId, reviewOnly]);

  useEffect(() => {
    if (!bridge || !draft || draft.remote || reviewOnly || contribution || isRevision(mode)) return;
    const targetKey = `${account?.state ?? ""}:${account?.user?.id ?? "prelogin"}:${mode}:${initialSkillDir ?? initialLocalId ?? ""}`;
    if (autoSelectedKeyRef.current === targetKey) return;
    if (mode === "skill" && (initialSkillDir || initialLocalId)) {
      autoSelectedKeyRef.current = targetKey;
      void run(async () => {
        const params = initialSkillDir ? { directory: initialSkillDir } : { localId: initialLocalId! };
        setDraft(await bridge.invoke<SkillPublicationDraft>(base + "select", params));
      });
      return;
    }
    if (mode !== "skill" && initialLocalId && ("localId" in draft ? draft.localId !== initialLocalId : true)) {
      autoSelectedKeyRef.current = targetKey;
      void run(async () => {
        setDraft(await bridge.invoke<Draft>(base + "select", { localId: initialLocalId }));
      });
    }
  }, [account?.state, account?.user?.id, base, bridge, contribution, draft, initialLocalId, initialSkillDir, mode, reviewOnly]);

  useEffect(() => {
    if (!bridge || !draft || draft.remote || !("form" in draft)) return;
    const form = draft.form;
    const patch: Record<string, unknown> = {};
    const draftLocalId = "localId" in draft ? draft.localId ?? "" : "";

    if (taxonomy) {
      const defaultsKey = `${mode}:${draftLocalId}:${taxonomy.allowedLicenses.join(",")}`;
      if (autoDefaultsAppliedRef.current !== defaultsKey) {
        if (!form.license && taxonomy.allowedLicenses.length > 0) {
          patch.license = taxonomy.allowedLicenses.includes("MIT") ? "MIT" : taxonomy.allowedLicenses[0];
        }
        if (form.categories.length === 0 && draftLocalId) {
          const matchedSource = sources.find(s => s.id === draftLocalId);
          const matchedCats = (matchedSource?.userTags ?? []).filter(t => taxonomy.officialCategories.includes(t));
          if (matchedCats.length > 0) patch.categories = matchedCats;
        }
        autoDefaultsAppliedRef.current = defaultsKey;
      }
    }

    if (!reviewOnly && !contribution && !isRevision(mode) && catalogItems.length > 0) {
      const pubType = publicationType(mode);
      const slug = form.slug.trim();
      if (pubType !== "telegram" && slug) {
        const dirPrefix = dirForPublication[pubType];
        const existing = catalogItems.find(item => item.id === `${dirPrefix}/${slug}`);
        const login = account?.state === "logged-in" ? account.user?.github_login?.toLowerCase() : undefined;
        const ownedByMe = Boolean(login && existing?.owner_github && existing.owner_github.toLowerCase() === login);
        if (existing && !ownedByMe) {
          const dedupKey = `${mode}:${draftLocalId}:${slug}`;
          if (autoSlugFixedRef.current !== dedupKey) {
            autoSlugFixedRef.current = dedupKey;
            const takenIds = new Set(catalogItems.map(item => item.id));
            const nextSlug = suggestUniqueSlug(slug, dirPrefix, takenIds, login);
            patch.slug = nextSlug;
            setAutoRenamedFrom({
              origName: existing.name || slug,
              origOwner: existing.source === "official" ? "官方" : existing.owner_github ? `@${existing.owner_github}` : "其他维护者",
              nextSlug,
            });
          }
        }
      }
    }

    if (Object.keys(patch).length > 0) {
      const nextForm = { ...form, ...patch } as SkillForm | IdentityForm | McpForm | TemplateForm;
      setDraft({ ...draft, form: nextForm } as Draft);
      enqueueEdit("edit", nextForm);
    }
  }, [account, bridge, catalogItems, contribution, draft, enqueueEdit, mode, reviewOnly, sources, taxonomy]);

  useUiEvent<{ reason?: string }>(PLATFORM_ACCOUNT_CHANGED_EVENT, event => {
    if (event?.reason === "LOGIN_FAILED" || event?.reason === "LOGIN_TIMEOUT") setFailure({ message: "登录未完成，请重新登录。" });
    if (event?.reason === "SESSION_EXPIRED") setFailure({ message: "市场登录已过期，请重新登录。" });
    void refreshAccount().catch(showError);
  });

  useEffect(() => {
    if (reviewOnly || isRevision(mode) || contribution || account?.state !== "logged-in" || !bridge) { setTaxonomy(undefined); setIdentities([]); return; }
    let active = true;
    void Promise.all([
      bridge.invoke<PublicationTaxonomy>(prefix + "taxonomy", { identityTargets: mode === "identity" }),
      mode === "group_template" || mode === "secretary_template" ? bridge.invoke<string[]>(base + "identities") : [],
    ])
      .then(([next, options]) => { if (active) { setTaxonomy(next); setIdentities(options); } }, error => { if (active) showError(error); });
    return () => { active = false; };
  }, [account, base, bridge, mode, reviewOnly, contribution, showError]);

  const remote = draft?.remote;
  const privateReview = draft?.privateReview;
  const owner = remote ?? privateReview;
  const sameAccount = account?.state === "logged-in" && !!account.user &&
    (!owner || (account.origin === owner.origin && account.user.id === owner.accountId));
  const review = remote?.review;
  const reviewId = review?.id ?? privateReview?.draftId;
  const savedFiles = downloadForReview(download, remote);
  const authorization = contribution ? review?.write_authorization?.status ?? "required" : undefined;
  const refreshReview = useCallback(() => void bridge?.invoke<Draft>(base + "review").then(setDraft, error => {
    if (reviewOnly) setDraft(undefined);
    showError(error);
  }), [bridge, base, reviewOnly, showError]);
  useEffect(() => {
    if (!sameAccount) { refreshed.current = undefined; return; }
    if (!bridge || !reviewId || (privateReview?.state !== "needs-review" && refreshed.current === reviewId)) return;
    refreshed.current = reviewId;
    refreshReview();
  }, [bridge, reviewId, privateReview, sameAccount, refreshReview]);

  useEffect(() => {
    if (authorization !== "pending" || !sameAccount) return;
    window.addEventListener("focus", refreshReview);
    return () => window.removeEventListener("focus", refreshReview);
  }, [authorization, sameAccount, refreshReview]);
  useUiEvent<{ draftId: string; origin: string; userId: string; status: string }>(PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT, event => {
    if (contribution && sameAccount && remote && event?.draftId === review?.id && event.origin === remote.origin &&
        event.userId === remote.accountId && event.status !== "authorizing") refreshReview();
  });

  async function run<T>(action: () => Promise<T>) {
    setBusy(true);
    setFailure(undefined);
    try { return await action(); } catch (error) { showError(error); }
    finally { setBusy(false); }
  }

  function change(form: SkillForm | IdentityForm | McpForm | TemplateForm) {
    if (!bridge || !draft || !("form" in draft)) return;
    setDraft({ ...draft, form, canClaimPreloginDraft: undefined } as Draft);
    enqueueEdit("edit", form, showError);
  }

  const action = (method: string, value?: Record<string, unknown>) => run(async () => {
    if (!bridge) return;
    await editQueueRef.current.catch(() => undefined);

    const next = await bridge.invoke<Draft>(base + method, value).catch(error => {
      if (reviewOnly && method === "review") setDraft(undefined);
      throw error;
    });

    if (method === "confirm" && next.remote?.review.result?.status === "PR_CREATED") {
      justSubmittedRef.current = true;
      setChangeNote("");
    }
    if (method === "new") {
      justSubmittedRef.current = false;
      setChangeNote("");
    }
    refreshed.current = next.remote?.review.id ?? next.privateReview?.draftId;
    setDraft(next);
  });
  const finishAndExit = () => void run(async () => {
    if (bridge && !reviewOnly) {
      await bridge.invoke<Draft>(base + "new").catch(() => undefined);
    }
    onFinishAndClose();
  });
  const chooseSkill = bridge?.chooseDirectory && (() => void run(async () => {
    const directory = await bridge.chooseDirectory?.({ title: "选择含 SKILL.md 的目录", createDirectory: false });
    if (directory) setDraft(await bridge.invoke<SkillPublicationDraft>(base + "select", { directory }));
  }));
  const chooseTelegram = bridge?.chooseFile && account?.user && (() => {
    const owner = { origin: account.origin, accountId: account.user!.id };
    return void run(async () => {
      const picked = await bridge.chooseFile?.({ title: "选择 Telegram 试签归档", filters: [{ name: "压缩归档", extensions: ["gz"] }] });
      if (picked?.length === 1) setDraft(await bridge.invoke<TelegramPublicationDraft>(base + "select", { path: picked[0], ...owner }));
    });
  });
  const result = review?.result;
  const draftUrl = (mode === "skill" || byId) && review && remote
    ? new URL("/market/submit?draft=" + encodeURIComponent(review.id), remote.origin).href : undefined;
  const resultLink = result && review ? publicationResultLink(result, review.repository) : undefined;
  const created = result?.status === "PR_CREATED";
  const pendingPR = result && !created;
  const heading = result ? !resultLink ? "回执待核对" : created ? (contribution ? "已向原作者提交改进 PR" : "已提交审核") : "待创建 PR"
    : telegram ? "核对 Telegram 私稿" : contribution ? "核对选中的贡献" : "核对送审文件";
  const skill = mode === "skill" ? draft as SkillPublicationDraft | undefined : undefined;
  const skillContribution = skillContributionMode ? draft as SkillContributionDraft | undefined : undefined;
  const fieldContribution = contribution && !skillContributionMode ? draft as FieldContributionDraft | undefined : undefined;
  const identity = mode === "identity" ? draft as IdentityPublicationDraft | undefined : undefined;
  const mcp = mode === "mcp" ? draft as McpPublicationDraft | undefined : undefined;
  const telegramDraft = telegram ? draft as TelegramPublicationDraft | undefined : undefined;
  const template = mode in templateLabels ? draft as TemplatePublicationDraft | undefined : undefined;
  const revision = isRevision(mode) ? draft as IdentityRevisionDraft | AuthorRevisionDraft | undefined : undefined;
  const draftKey = (form: { slug: string }, localId?: string) =>
    JSON.stringify([mode, account?.origin, account?.user?.id, localId, form.slug]);
  const revisedPurpose = mode === "identityRevision" || mode === "group_templateRevision" || mode === "secretary_templateRevision"
    ? revision?.selection?.changes.find(change => change.path.length === 1 && change.path[0] === "description")?.after : undefined;
  const contributedPurpose = mode === "identityContribution" || mode === "group_templateContribution" || mode === "secretary_templateContribution"
    ? fieldContribution?.selection?.changes.find(change => change.path.length === 1 && change.path[0] === "description")?.after : undefined;
  const mcpRevision = mode === "mcpRevision" ? draft as PublicationDraftView<AuthorRevisionDraft> | undefined : undefined;
  const mcpRevisionVersion = mcpRevision ? mcpRevision.version ?? "" : undefined;
  const mcpContribution = mode === "mcpContribution" ? draft as PublicationDraftView<FieldContributionDraft> | undefined : undefined;
  const mcpContributionVersion = mcpContribution ? mcpContribution.version ?? "" : undefined;
  const currentNewLocalId = draft && "localId" in draft ? draft.localId : initialLocalId;
  useEffect(() => {
    if (!reviewOnly && !contribution && !isRevision(mode) && currentNewLocalId && currentNewLocalId !== initialLocalId) {
      onLocalIdChange?.(currentNewLocalId);
    }
  }, [contribution, currentNewLocalId, initialLocalId, mode, onLocalIdChange, reviewOnly]);
  const matchedAdoptedForNew = !reviewOnly && !contribution && !isRevision(mode) && currentNewLocalId
    ? adoptedCopies.find(copy => copy.localId === currentNewLocalId)
    : undefined;
  const myLogin = account?.state === "logged-in" ? account.user?.github_login?.toLowerCase() : undefined;
  const matchedCatalogItem = matchedAdoptedForNew
    ? catalogItems.find(item => item.id === matchedAdoptedForNew.base.id)
    : undefined;
  const matchedOwnedByMe = Boolean(
    matchedCatalogItem && myLogin && matchedCatalogItem.owner_github && matchedCatalogItem.owner_github.toLowerCase() === myLogin,
  );
  const revisionResource = isRevision(mode) ? publicationType(mode) as FieldAction["resource"] : undefined;
  const contributionResource = fieldContribution ? publicationType(mode) as FieldAction["resource"] : undefined;
  const slugConflict = Boolean(failure?.message && /市场 ID|同名|资源 ID/.test(failure.message));
  return <>
    {opaqueScenarioRef && !reviewOnly && !created && (
      <section className="market-pub-card" aria-label="前序试岗考题步骤回执">
        <h3 style={{ marginTop: 0 }}>
          前序试岗考题已处理：{opaqueScenarioRef.name ? `《${opaqueScenarioRef.name}》` : "本次试岗考题"}
          {opaqueScenarioRef.version ? <> <small>v{opaqueScenarioRef.version}</small></> : null}
        </h3>
        <p className="market-pin" role="status">
          {opaqueScenarioRef.privateScenarioId
            ? "✓ 已在评测侧封存至当前账号的云端私题库"
            : "✓ 已在评测侧完成本地试岗"}
          {opaqueScenarioRef.prNumber ? ` · 公开考题审核 PR #${opaqueScenarioRef.prNumber}` : ""}
          ；本页仅提交下方模板本体，不会向模板包写入考题关联。
        </p>
      </section>
    )}
    {autoRenamedFrom && !remote && !reviewOnly && !contribution && !isRevision(mode) && (
      <Notice
        tone="info"
        title={`将作为您的独立新模板发布（不覆盖原作者）`}
        text={`该内容基于市场「${autoRenamedFrom.origName}」（原作者：${autoRenamedFrom.origOwner}）修改，已自动分配新的资源 ID「${autoRenamedFrom.nextSlug}」，直接点下方即可预览并提交审核。`}
      />
    )}
    {matchedAdoptedForNew && matchedOwnedByMe && !remote && (
      <Notice
        tone="info"
        title={`这是您已发布的模板（v${matchedAdoptedForNew.base.version}）`}
        text="如果是在原基础上迭代升级，点下方按钮直接更新已发布版本（自动升版本号）；若要另起炉灶，可直接改一个新资源 ID 作为全新模板发布。"
      >
        <div className="market-actions" style={{ marginTop: 8 }}>
          <Button size="small" variant="primary" onClick={() => onSwitchToUpdate(matchedAdoptedForNew.localId)}>
            更新我已发布的版本
          </Button>
        </div>
      </Notice>
    )}
    {failure && <div className="market-issue" role="alert">
      {failure.message}
      {!!failure.issues?.length && <ul>{failure.issues.map((issue, index) => <li key={index}><code>{issue.path}</code> {issue.message}</li>)}</ul>}
    </div>}
    {owner && !sameAccount && <p role="status">请登录草稿所属的账号继续。</p>}
    {byId && sameAccount && account?.user && <form aria-label="按稿号打开 Skill 草稿" className="market-actions" onSubmit={event => {
      event.preventDefault();
      if (!busy && draftNumber.trim() && account.user) void action("open", { draftId: draftNumber.trim(), origin: account.origin, accountId: account.user.id });
    }}>
      <TextField label="草稿稿号" value={draftNumber} onChange={setDraftNumber}/>
      <Button type="submit" size="small" disabled={busy || !draftNumber.trim()}>打开草稿</Button>
    </form>}
    {draft?.canClaimPreloginDraft && sameAccount && <div className="market-actions">
      <Button size="small" disabled={busy} onClick={() => void action("claimPrelogin")}>认领登录前草稿</Button>
    </div>}
    {contribution && draft?.reviewExpired && <p role="status">原贡献草稿已过期，所选改动已保留。请重新预览并完成 GitHub 写授权。</p>}
    {privateReview && sameAccount && <section aria-label="原贡献草稿">
      {privateReview.state === "scope-denied"
        ? <p className="market-issue" role="alert">当前私仓验收范围不允许读取此草稿。已保留本机选稿。权限恢复后，可读回原稿。</p>
        : <p role="status">读回原稿后可查看当前预览和回执。</p>}
      <Button variant="quiet" disabled={busy} onClick={() => void action("review")}>读回草稿</Button>
    </section>}
    {review && sameAccount && <section className={`market-pub-card${created ? " market-pub-card--success" : ""}`} aria-label={result ? "提交结果" : "送审预览"}>
      <h3>{created && result?.pr_number ? `✓ ${heading}（PR #${result.pr_number}）` : heading}</h3>
      <p className="market-pin"><code>{review.item_id}</code> v{review.version} · {review.repository}</p>
      {draftUrl && <p className="market-pin">稿号 <code>{review.id}</code></p>}
      {contribution && review.path && <p className="market-pin">目标目录 <code>{review.path}</code></p>}
      {review.base && <p className="market-pin">封存基线 v{review.base.version} · <code title={review.base.content_sha256}>{review.base.commit}</code></p>}
      {created && (
        <p className="market-pub-success-note">
          {contribution
            ? "改进建议 PR 已提交给原作者。等待原作者审核并合入后，原市场条目会自动升级版本，不会在市场多出重复条目。"
            : "已为你提交市场审核 PR。审核通过并合入后才会正式上架出现在市场列表中，你可以点击下方按钮在 GitHub 查看审核进度。"}
        </p>
      )}
      {created && opaqueScenarioRef && (opaqueScenarioRef.privateScenarioId || opaqueScenarioRef.prNumber) && (
        <div className="market-pin" role="status" style={{ marginTop: 6 }}>
          {opaqueScenarioRef.privateScenarioId && (
            <div>
              ✓ 关联试岗考题已封存至云端私题库（ID: <code>{opaqueScenarioRef.privateScenarioId.slice(0, 8)}</code>）
            </div>
          )}
          {opaqueScenarioRef.prNumber && (
            <div>
              ✓ 关联公开考题审核 PR：<strong>PR #{opaqueScenarioRef.prNumber}</strong>{" "}
              {opaqueScenarioRef.prUrl && bridge?.openExternal && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => void bridge.openExternal?.(opaqueScenarioRef.prUrl!)}
                >
                  查看公开考题 PR
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {result ? <>
        {pendingPR && resultLink && <p className="market-pin">分支已推送至 <code>{result.forkRepo}</code> · <code>{result.branch}</code></p>}
        {!resultLink && <p className="market-issue" role="alert">服务端尚未返回可核对的 GitHub 链接，请读回草稿。</p>}
      </> : <>
        <ReviewFiles review={review}/>
        {!!review.issues?.length && <ul className="market-issue">{review.issues.map((issue, index) => <li key={index}>
          <code>{issue.path}</code> {issue.message}
        </li>)}</ul>}
      </>}
      {!created && authorization && <p role="status">{writeAuthorizationText[authorization]}</p>}
      {!reviewOnly && !result && (
        <TextField
          label="本次改动说明（选填，将写入 PR 描述与提交记录）"
          value={changeNote}
          maxLength={400}
          hint={`${changeNote.length} / 400`}
          onChange={(next) => setChangeNote(next.slice(0, 400))}
          placeholder={contribution || revision
            ? "用一句话说明这次改了什么、为什么改（不填则自动根据改动内容生成）"
            : "可补充给审稿人的备注（不填则自动使用上方的用途说明）"}
        />
      )}
      <div className="market-actions">
        {created && !reviewOnly && (
          <Button variant="primary" busy={busy} disabled={busy} onClick={finishAndExit}>
            完成并{returnLabel || "返回"}
          </Button>
        )}
        {result && resultLink && (
          <Button variant={pendingPR ? "primary" : undefined} disabled={busy || !bridge?.openExternal}
            onClick={() => void run(async () => { await bridge?.openExternal?.(resultLink); })}>
            {created ? `在 GitHub 查看 PR #${result.pr_number}` : "在 GitHub 比较并创建 PR"}
          </Button>
        )}
        {pendingPR && resultLink && navigator.clipboard && (
          <Button size="small" variant="quiet" disabled={busy} onClick={() => void run(async () => {
            await navigator.clipboard.writeText(resultLink);
            setCopiedLink(resultLink);
          })}>{copiedLink === resultLink ? "已复制比较链接" : "复制比较链接"}</Button>
        )}
        {!created && authorization && authorization !== "ready" && <Button variant="primary" busy={busy}
          disabled={busy || !!review.issues?.length} onClick={() => void action("authorize")}>
          {authorization === "required" ? "授权 GitHub 仓库写入" : "重新授权 GitHub 仓库写入"}
        </Button>}
        {!reviewOnly && (!result || contribution && pendingPR) && <Button variant="primary" busy={busy}
          disabled={busy || !!review.issues?.length || (contribution && authorization !== "ready")}
          onClick={() => void action("confirm", changeNote.trim() ? { changeNote: changeNote.trim() } : undefined)}>
          {pendingPR ? "确认并核对 PR" : contribution ? "确认提交改进 PR" : "确认并提交审核"}
        </Button>}
        {!created && <Button variant="quiet" disabled={busy} onClick={() => void action("review")}>读回草稿</Button>}
        {draftUrl && bridge?.openExternal && <Button variant="quiet" disabled={busy} onClick={() => void run(async () => {
          await bridge.openExternal?.(draftUrl);
        })}>在网页打开草稿</Button>}
        {!contribution && remote && review.kind === "submissions" && <PublicationDownloadButton
          bridge={bridge} method={base + "saveFiles"} busy={busy} run={run}
          binding={{ origin: remote.origin, accountId: remote.accountId, draftId: review.id }} onSaved={setDownload}/>}
        {!reviewOnly && <Button variant="quiet" disabled={busy} onClick={() => void action(result ? "new" : "editAgain")}>
          {result ? (contribution ? "继续提另一份改进" : revision ? "继续更新另一个" : "继续发布另一个") : "返回编辑"}
        </Button>}
      </div>
      {savedFiles && <p className="market-pin" role="status">
        已保存 {savedFiles.fileCount} 件草稿原件至 <code>{savedFiles.directory}</code>
      </p>}
    </section>}
    {telegramDraft && !remote && <section aria-label="Telegram 本人试签">
      <p>选择 .tar.gz 归档，并将试签文件放在归档同一目录。预览保存在当前账号的私稿中。</p>
      {telegramDraft.selected && <p className="market-pin">Telegram {telegramDraft.selected.version} · {telegramDraft.selected.target}</p>}
      <div className="market-actions">
        <Button disabled={busy || !sameAccount || !chooseTelegram} onClick={chooseTelegram}>选择 Telegram 试签归档</Button>
        <Button variant="primary" busy={busy} disabled={busy || !sameAccount || !telegramDraft.selected}
          onClick={() => void action("preview")}>预览私稿</Button>
      </div>
    </section>}
    {skill && !remote && <SkillPublicationForm draft={skill} sources={sources} taxonomy={taxonomy} busy={busy} signedIn={sameAccount} slugConflict={slugConflict}
      draftKey={draftKey(skill.form, skill.localId)}
      onSelectLocal={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }}
      onSelect={chooseSkill} onChange={change} onPreview={() => void action("preview", {
        ...skill.form,
        license: skill.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })}/>}
    {skillContribution && !remote && (!privateReview || sameAccount) && (
      skillContribution.selection && !repickingDiff ? (
        <div className="market-pub-form">
          <div className="market-actions" style={{ marginTop: 0 }}>
            <Button size="small" variant="quiet" disabled={busy} onClick={() => setRepickingDiff(true)}>
              重新选择本机 Skill 副本或改动
            </Button>
          </div>
          <SkillContributionForm draft={skillContribution} busy={busy} signedIn={sameAccount}
            edit={privateReview ? undefined : {
              onVersion: version => {
                setDraft({ ...skillContribution, version, canClaimPreloginDraft: undefined });
                enqueueEdit("editVersion", { version }, showError);
              },
              onPreview: () => void action("preview", skillContribution.version === undefined ? undefined : { version: skillContribution.version }),
            }}/>
        </div>
      ) : (
        <section className="market-pub-card" aria-label="选择要更新的 Skill 副本">
          <h3>选择本机已关联 Skill 并勾选改动</h3>
          {adoptedCopies.length === 0 ? (
            <p className="market-field-note">本机暂未找到已从市场安装的 Skill 副本。若你是作者要发新版，可以直接切回「首次发布」，使用相同资源 ID 并调高版本号提交。</p>
          ) : (
            <>
              <SelectField
                label="选择本机 Skill 副本"
                disabled={busy}
                value={pickedRevisionCopy}
                options={[
                  { value: "", label: "请选择要更新的 Skill 副本…", disabled: true },
                  ...adoptedCopies.map(copy => ({
                    value: copy.localId,
                    label: `${copy.name || copy.base.id} · ${copy.localId} (v${copy.base.version})`,
                  })),
                ]}
                onChange={setPickedRevisionCopy}
              />
              {pickedRevisionCopy && (
                <MarketSkillLifecycle
                  key={pickedRevisionCopy}
                  inline
                  action={{ mode: "contribution", localId: pickedRevisionCopy }}
                  onBusy={setBusy}
                  onContribution={() => {
                    setRepickingDiff(false);
                    void load();
                  }}
                />
              )}
            </>
          )}
        </section>
      )
    )}
    {identity && !remote && <IdentityPublicationForm draft={identity} sources={sources} taxonomy={taxonomy} busy={busy} signedIn={sameAccount} slugConflict={slugConflict}
      draftKey={draftKey(identity.form, identity.localId)} publishedPin={publishedPin?.("identity_template", identity.form.slug)}
      onSelect={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }} onChange={change} onPreview={() => void action("preview", {
        ...identity.form,
        license: identity.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })}/>}
    {mcp && !remote && <McpPublicationForm draft={mcp} sources={sources} taxonomy={taxonomy} busy={busy} signedIn={sameAccount} slugConflict={slugConflict}
      draftKey={draftKey(mcp.form, mcp.localId)}
      onSelect={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }} onChange={change} onPreview={() => void action("preview", {
        ...mcp.form,
        license: mcp.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })}
      onInspect={input => run(async () => bridge?.invoke<McpPublicationInspection>(base + "inspect", input))}/>}
    {template && !remote && <TemplatePublicationForm draft={template} sources={sources} identities={identities} taxonomy={taxonomy} slugConflict={slugConflict}
      draftKey={draftKey(template.form, template.localId)} publishedPin={template.form.type === "provider_preset"
        ? undefined : publishedPin?.(template.form.type, template.form.slug)}
      busy={busy} signedIn={sameAccount} onSelect={localId => { onLocalIdChange?.(localId); void action("select", { localId }); }} onChange={change}
      onPreview={() => void action("preview", {
        ...template.form,
        license: template.form.license || (taxonomy?.allowedLicenses.includes("MIT") ? "MIT" : taxonomy?.allowedLicenses[0] ?? "MIT"),
      })} onReload={() => void load()}/>}
    {fieldContribution && !remote && (fieldContribution.selection && !repickingDiff ? (
      <section className="market-pub-card" aria-label="待提交改进建议">
        <h3>已选定向原作者提交的改进内容</h3>
        <p className="market-pin"><code>{fieldContribution.selection.market_id}</code> · 本机副本 <code>{fieldContribution.selection.local_id}</code>
          {" · 基于 v" + fieldContribution.selection.base.version}</p>
        <ul>{fieldContribution.selection.changes.map(({ path }) => <li key={JSON.stringify(path)}><code>{path.join(".")}</code></li>)}</ul>
        {typeof contributedPurpose === "string" && <section className="market-purpose-preview" aria-label="贡献草稿预览（未发布）">
          <h3>{PURPOSE_LABEL}</h3><p className="market-purpose-text">{templatePurpose(contributedPurpose).text}</p>
        </section>}
        {mcpContribution && <TextField label="建议的新版本号（高于当前版本）" value={mcpContribution.version ?? ""} onChange={version => {
          setDraft({ ...mcpContribution, version, canClaimPreloginDraft: undefined });
          enqueueEdit("editVersion", { version }, showError);
        }}/>}
        <div className="market-pub-footer">
          <p className="market-pub-license-note">
            {!sameAccount
              ? "请先在上方完成 GitHub 登录，再预览脱敏改进内容。"
              : "预览后将引导你完成一次 GitHub 仓库写入授权，并以你的账号向原条目发起 PR（不会新增重复市场条目）。"}
          </p>
          <div className="market-actions" style={{ marginTop: 0 }}>
            <Button size="small" variant="quiet" disabled={busy} onClick={() => setRepickingDiff(true)}>重新选取改动</Button>
            <Button variant="primary" busy={busy} disabled={busy || !sameAccount || mcpContributionVersion === ""}
              onClick={() => void action("preview", mcpContributionVersion === undefined ? undefined : { version: mcpContributionVersion })}>预览脱敏改进内容</Button>
          </div>
        </div>
      </section>
    ) : (
      <section className="market-pub-card" aria-label="选择要改进的市场副本">
        <h3>选择已安装的市场副本并勾选改动</h3>
        {adoptedCopies.length === 0 ? (
          <p className="market-field-note">本机暂未找到已从市场安装的{modes[publicationType(mode)]}副本。你也可以切换上方卡片，直接发布为你的独立新模板。</p>
        ) : (
          <>
            <SelectField
              label={`选择要改进的${modes[publicationType(mode)]}副本`}
              disabled={busy}
              value={pickedRevisionCopy}
              options={[
                { value: "", label: `请选择要向原作者提改进的${modes[publicationType(mode)]}副本…`, disabled: true },
                ...adoptedCopies.map(copy => ({
                  value: copy.localId,
                  label: `${copy.name || copy.base.id} · ${copy.localId} (v${copy.base.version})`,
                })),
              ]}
              onChange={next => { setPickedRevisionCopy(next); onLocalIdChange?.(next); }}
            />
            {pickedRevisionCopy && contributionResource && (
              <MarketFieldLifecycle
                key={contributionResource + ":contribution:" + pickedRevisionCopy}
                inline
                stageMode="contribution"
                action={{ mode: "contribution", resource: contributionResource, localId: pickedRevisionCopy }}
                onBusy={setBusy}
                onAuthorRevision={() => {
                  setRepickingDiff(false);
                  void load();
                }}
              />
            )}
          </>
        )}
      </section>
    ))}
    {revision && !remote && (revision.selection && !repickingDiff ? (
      <section className="market-pub-card" aria-label="待送审更新">
        <h3>已选定更新内容</h3>
        <p className="market-pin"><code>{revision.selection.market_id}</code> · 本机副本 <code>{revision.selection.local_id}</code>
          {" · 基于 v" + revision.selection.base.version}</p>
        <ul>{revision.selection.changes.map(({ path }) => <li key={JSON.stringify(path)}><code>{path.join(".")}</code></li>)}</ul>
        {typeof revisedPurpose === "string" && <section className="market-purpose-preview" aria-label="作者草稿预览（未发布）">
          <h3>{PURPOSE_LABEL}</h3><p className="market-purpose-text">{templatePurpose(revisedPurpose).text}</p>
        </section>}
        {mcpRevision && <TextField label="新版本号（高于当前版本）" value={mcpRevision.version ?? ""} onChange={version => {
          setDraft({ ...mcpRevision, version, canClaimPreloginDraft: undefined });
          enqueueEdit("editVersion", { version }, showError);
        }}/>}
        <div className="market-pub-footer">
          <p className="market-pub-license-note">
            {!sameAccount ? "请先在上方完成 GitHub 登录，再预览脱敏更新内容。" : "服务端将自动基于原版本递增版本号并生成审核 PR。"}
          </p>
          <div className="market-actions" style={{ marginTop: 0 }}>
            <Button size="small" variant="quiet" disabled={busy} onClick={() => setRepickingDiff(true)}>重新选取改动</Button>
            <Button variant="primary" busy={busy} disabled={busy || !sameAccount || mcpRevisionVersion === ""}
              onClick={() => void action("preview", mcpRevisionVersion === undefined ? undefined : { version: mcpRevisionVersion })}>预览脱敏更新内容</Button>
          </div>
        </div>
      </section>
    ) : (
      <section className="market-pub-card" aria-label="选择要更新的本机副本">
        <h3>选择本机已发布副本并勾选改动</h3>
        {adoptedCopies.length === 0 ? (
          <p className="market-field-note">本机暂未找到已关联市场的{modes[publicationType(mode)]}副本。请先从市场安装对应版本，或在「首次发布」中作为全新资源发布。</p>
        ) : (
          <>
            <SelectField
              label={`选择本机${modes[publicationType(mode)]}副本`}
              disabled={busy}
              value={pickedRevisionCopy}
              options={[
                { value: "", label: `请选择要更新的${modes[publicationType(mode)]}副本…`, disabled: true },
                ...adoptedCopies.map(copy => ({
                  value: copy.localId,
                  label: `${copy.name || copy.base.id} · ${copy.localId} (v${copy.base.version})`,
                })),
              ]}
              onChange={setPickedRevisionCopy}
            />
            {pickedRevisionCopy && revisionResource && (
              <MarketFieldLifecycle
                key={revisionResource + ":" + pickedRevisionCopy}
                inline
                action={{ mode: "contribution", resource: revisionResource, localId: pickedRevisionCopy }}
                onBusy={setBusy}
                onAuthorRevision={() => {
                  setRepickingDiff(false);
                  void load();
                }}
              />
            )}
          </>
        )}
      </section>
    ))}
    {(!account || (reviewOnly || !contribution && !isRevision(mode) && account.state === "logged-in" && !taxonomy)) && failure &&
      <Button size="small" onClick={() => void load()}>重试连接</Button>}
  </>;
}
