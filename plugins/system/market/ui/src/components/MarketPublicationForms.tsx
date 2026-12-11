import { useId, type ComponentProps, type FormEvent, type ReactNode } from "react";
import { AvatarBadge, Button, Field, Select, TokenListInput } from "@vortex-of-ai/ai-weaver-ui/react";
import type { IdentityPublicationDraft, IdentityPublicationForm, IdentityPublicationSource } from "../../../src/market-identity-publication.js";
import type { PublicationTaxonomy } from "../../../src/market-publication.js";
import type { SkillPublicationDraft, SkillPublicationForm } from "../../../src/market-skill-publication.js";
import type { SkillContributionDraft } from "../../../src/market-skill-contribution.js";

import type { MarketPin } from "@shiko-ai/system-shared/browser";
import { templatePurpose } from "@shiko-ai/system-shared/browser";
import { MarketPurposeField, type PurposeFieldContext } from "./MarketPurposeField.js";

type Metadata = Pick<SkillPublicationForm, "slug" | "name" | "summary" | "license" | "categories">;

export function TextField({ label, value, onChange, placeholder, required = false, maxLength, hint }: {
  label: string; value: string; onChange: (value: string) => void; placeholder?: string; required?: boolean; maxLength?: number; hint?: string;
}) {
  return <label className="sp-field"><span className="sp-field-label">{label}</span>
    <input className="sp-input" required={required} maxLength={maxLength} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)}/>
    {hint && <span className="sp-field-hint">{hint}</span>}
  </label>;
}

export function SelectField({ label, required, ...select }: Omit<ComponentProps<typeof Select>, "ariaLabel" | "id"> & {
  label: string; required?: boolean;
}) {
  const id = useId();
  return <Field label={label} htmlFor={id} required={required}>
    <Select {...select} id={id} ariaLabel={label}/>
  </Field>;
}

export const FILESYSTEM_OPTIONS = [
  { value: "none", label: "无" },
  { value: "workspace", label: "工作区" },
  { value: "full", label: "不限" },
];

export function PublicationMetadata({ value, taxonomy, onChange, slugHint, disabled, purpose, extraRow, slugConflict }: {
  value: Metadata; taxonomy?: PublicationTaxonomy; onChange: (patch: Partial<Metadata>) => void; slugHint?: string; disabled: boolean;
  purpose?: PurposeFieldContext; extraRow?: ReactNode; slugConflict?: boolean;
}) {
  const categories = [...new Set([...(taxonomy?.officialCategories ?? []), ...value.categories])];
  const catId = useId();
  const slugMissing = !value.slug.trim();
  const expandSlug = slugMissing || Boolean(slugConflict);
  return <>
    <div className="market-pub-grid">
      <TextField label="名称" value={value.name} required onChange={name => onChange({ name })}/>
      {extraRow}
    </div>
    {purpose ? <MarketPurposeField key={purpose.draftKey} {...purpose} value={value.summary} onChange={summary => onChange({ summary })}/>
      : <TextField label="摘要" value={value.summary} required onChange={summary => onChange({ summary })}/>}
    <Field label="市场分类" required htmlFor={catId} hint="仅用于市场分类浏览（至少选 1 项），不影响本机「我的标签」。">
      <TokenListInput
        id={catId}
        values={value.categories}
        options={categories}
        presets={categories}
        maxQuickPresets={Math.max(16, categories.length)}
        allowCustom={false}
        onChange={next => onChange({ categories: next })}
        placeholder="点选下方货架分类（至少 1 项）…"
        ariaLabel="市场分类"
        maxItems={16}
        disabled={disabled}
        tone="category"
      />
    </Field>
    <details className="market-meta-disclosure" open={expandSlug || undefined}>
      <summary>{slugConflict ? `请更换公开资源 ID（当前：${value.slug}）` : slugMissing ? "设置公开资源 ID（必填）" : `高级：资源 ID · ${value.slug}（点击修改）`}</summary>
      <div style={{ marginTop: 8 }}>
        <TextField label="资源 ID（全局唯一，仅小写字母、数字和连字符）" value={value.slug} required placeholder={slugHint || "例如 my-architect-lead"} onChange={slug => onChange({ slug })}/>
        {slugConflict && <p className="market-field-note">当前资源 ID 已被占用；改成一个新的唯一 ID 即可作为全新模板直接发布。</p>}
      </div>
    </details>
  </>;
}

export function PublicTagsField({ values, userTags = [], onChange, disabled }: {
  values: string[];
  userTags?: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const cleanUserTags = [...new Set(userTags.map(t => t.trim()).filter(Boolean))];
  const availableUserTags = cleanUserTags.filter(t => !values.includes(t));
  return (
    <Field
      label="公开检索关键词（选填）"
      htmlFor={id}
      hint="仅供他人搜索；默认不自动带入本机「我的标签」以防泄露私密信息，如需公开可一键点选。"
    >
      <TokenListInput
        id={id}
        values={values}
        options={cleanUserTags}
        presets={availableUserTags}
        maxQuickPresets={12}
        allowCustom
        onChange={onChange}
        placeholder="输入公开关键词或点选下方我的标签…"
        ariaLabel="公开检索关键词"
        maxItems={16}
        disabled={disabled}
        tone="category"
      />
    </Field>
  );
}

export function SubmitForm({ children, busy, ready, signedIn = true, onPreview }: {
  children: ReactNode; busy: boolean; ready: boolean; signedIn?: boolean; onPreview: () => void;
}) {
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!busy && ready) onPreview();
  }
  return <form onSubmit={submit} className="market-pub-form">
    {children}
    <div className="market-pub-footer">
      <p className="market-pub-license-note">
        {!signedIn
          ? "请先在上方完成 GitHub 登录，登录后即可预览脱敏送审文件并提交审核。"
          : "公开发布将提交至市场公开仓库，默认采用 MIT 开源协议（保留署名，允许他人自由使用与修改）。"}
      </p>
      <Button type="submit" variant="primary" busy={busy} disabled={busy || !ready}>预览脱敏送审内容</Button>
    </div>
  </form>;
}

export function SkillContributionForm({ draft, busy, signedIn, edit }: {
  draft: SkillContributionDraft; busy: boolean; signedIn: boolean;
  edit?: { onVersion: (version: string) => void; onPreview: () => void };
}) {
  const selected = draft.selection;
  if (!selected) return <p>从市场详情的本机 Skill 副本选取贡献改动，再点「在 Shiko 回传所选改动」。</p>;
  const selection = <fieldset className="market-pub-card" disabled={busy}>
    <legend>所选贡献</legend>
    <p className="market-pin">本机副本 <code>{selected.local_id}</code> · 封存基线 v{selected.base.version}</p>
    <p className="market-pin">目标 <code>{selected.target.repository}{selected.target.path && "/" + selected.target.path}</code></p>
    <ul>{selected.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    {selected.requiresVersion && (edit
      ? <TextField label="建议的新版本" required value={draft.version ?? ""} onChange={edit.onVersion} placeholder={"高于 " + selected.base.version}/>
      : <p className="market-pin">建议的新版本 <code>{draft.version}</code></p>)}
  </fieldset>;
  return edit
    ? <SubmitForm busy={busy} ready={signedIn && (!selected.requiresVersion || !!draft.version?.trim())} onPreview={edit.onPreview}>{selection}</SubmitForm>
    : selection;
}

export function PublicationSource({ label, localId, sources, onSelect, disabled, placeholder = "选择本机内容" }: {
  label: string; localId?: string; sources: IdentityPublicationSource[]; onSelect: (id: string) => void;
  disabled: boolean; placeholder?: string;
}) {
  if (!sources.length) return null;
  return <SelectField label={label} disabled={disabled} value={localId ?? ""} onChange={onSelect}
    options={[{ value: "", label: placeholder, disabled: true },
      ...sources.map(row => ({ value: row.id, label: row.name + " · " + row.id }))]}/>;
}

export function PublicationTextArea({ label, value, onChange, required }: {
  label: string; value: string; onChange: (value: string) => void; required?: boolean;
}) {
  return <label className="sp-field"><span className="sp-field-label">{label}</span>
    <textarea className="sp-input" rows={3} value={value} required={required} onChange={event => onChange(event.target.value)}/>
  </label>;
}

export function SkillPublicationForm({ draft, sources = [], taxonomy, busy, signedIn, slugConflict, draftKey, onSelectLocal, onSelect, onChange, onPreview }: {
  draft: SkillPublicationDraft; sources?: IdentityPublicationSource[]; taxonomy?: PublicationTaxonomy; busy: boolean; signedIn: boolean; slugConflict?: boolean;
  draftKey: string; onSelectLocal?: (localId: string) => void; onSelect?: () => void; onChange: (form: SkillPublicationForm) => void; onPreview: () => void;
}) {
  const { form } = draft;
  const edit = (patch: Partial<SkillPublicationForm>) => onChange({ ...form, ...patch });
  const editPermission = (patch: Partial<SkillPublicationForm["permissions"]>) => edit({ permissions: { ...form.permissions, ...patch } });
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  const purpose: PurposeFieldContext = {
    draftKey,
    formVersion: form,
    strictLength: false,
    label: "摘要（你可以交给它什么）",
    publicTemplate: {
      type: "skill",
      name: form.name,
      categories: form.categories,
      tags: [],
      summary: form.summary,
      files: draft.selected?.files.map(f => f.path).slice(0, 64) ?? [],
    },
  };
  return <SubmitForm busy={busy} signedIn={signedIn} ready={!!draft.selected && signedIn && hasLicense && form.categories.length > 0 && !!form.summary.trim()} onPreview={onPreview}>
    <fieldset className="market-pub-card" disabled={busy}>
      <legend>发布内容</legend>
      {onSelectLocal && (
        <PublicationSource label="从本机 Skill 预填" disabled={busy} localId={draft.localId} sources={sources} onSelect={onSelectLocal} placeholder="选择本机已安装 Skill…"/>
      )}
      <div className="market-actions">
        <Button size="small" disabled={!onSelect} onClick={onSelect}>{sources.length ? "或选择其他 Skill 目录" : "选择 Skill 目录"}</Button>
        {draft.selected && <span className="market-field-note">{draft.selected.directory} · {draft.selected.files.length} 个文件</span>}
      </div>
      {draft.selected && <ul className="market-packages">{draft.selected.files.map(file => {
        const sizeLabel = file.bytes >= 1024 * 1024
          ? `${(file.bytes / (1024 * 1024)).toFixed(1)} MB`
          : file.bytes >= 1024
            ? `${(file.bytes / 1024).toFixed(1)} KB`
            : `${file.bytes} B`;
        return <li key={file.path}>
          <code>{file.path}</code> <small>{sizeLabel}</small>
        </li>;
      })}</ul>}
      <PublicationMetadata value={form} taxonomy={taxonomy} onChange={edit} disabled={busy} slugConflict={slugConflict} slugHint="与 SKILL.md 的 name 一致"
        purpose={purpose}
        extraRow={<TextField label="版本" required value={form.version} onChange={version => edit({ version })}/>}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}>
      <legend>公开权限声明</legend>
      <div className="market-pub-grid">
        <div>
          {(["shell", "network"] as const).map(field => <label className="market-check" key={field}>
            <input type="checkbox" checked={form.permissions[field]} onChange={event => editPermission({ [field]: event.target.checked })}/>
            <span>{field === "shell" ? "执行 Shell 命令" : "访问网络"}</span>
          </label>)}
        </div>
        <SelectField label="文件系统权限" disabled={busy} value={form.permissions.filesystem} options={FILESYSTEM_OPTIONS}
          onChange={filesystem => editPermission({ filesystem: filesystem as SkillPublicationForm["permissions"]["filesystem"] })}/>
      </div>
      <TextField label="所需环境变量名（选填，空格分隔）" value={form.permissions.env.join(" ")} onChange={value =>
        editPermission({ env: value ? value.split(/[\s,，]+/) : [] })}/>
    </fieldset>
  </SubmitForm>;
}

export function PublishAvatarField({ avatar, includeAvatar, name, disabled, onToggle }: {
  avatar?: string; includeAvatar?: boolean; name?: string; disabled?: boolean; onToggle: (include: boolean) => void;
}) {
  if (!avatar) return null;
  const checked = includeAvatar !== false;
  return (
    <div className="sp-field" style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 10px", border: "1px solid var(--sp-line)", borderRadius: 8, background: "var(--sp-paper-raised)" }}>
      <AvatarBadge src={checked ? avatar : undefined} name={name || "模板"} size="m" tone="gold" />
      <label className="market-check" style={{ margin: 0 }}>
        <input type="checkbox" disabled={disabled} checked={checked} onChange={e => onToggle(e.target.checked)} />
        <span>公开附带此头像（送审时将上传为平台托管链接，不公开则自动移除）</span>
      </label>
    </div>
  );
}

export function IdentityPublicationForm({ draft, sources, taxonomy, busy, signedIn, slugConflict, onSelect, onChange, onPreview, draftKey, publishedPin }: {
  draft: IdentityPublicationDraft; sources: IdentityPublicationSource[]; taxonomy?: PublicationTaxonomy; busy: boolean; signedIn: boolean; slugConflict?: boolean;
  draftKey: string; publishedPin?: MarketPin;
  onSelect: (localId: string) => void; onChange: (form: IdentityPublicationForm) => void; onPreview: () => void;
}) {
  const { form } = draft;
  const edit = (patch: Partial<IdentityPublicationForm>) => onChange({ ...form, ...patch });
  const targets = taxonomy?.identity_targets ?? [];
  const harnessReady = targets.includes(form.harness);
  const selectedSource = sources.find(s => s.id === draft.localId);
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  return <SubmitForm busy={busy} signedIn={signedIn} ready={signedIn && harnessReady && templatePurpose(form.summary).valid
    && hasLicense && form.categories.length > 0} onPreview={onPreview}>
    <fieldset className="market-pub-card" disabled={busy}>
      <legend>公开信息</legend>
      <PublicationSource label="从本机身份预填" disabled={busy} placeholder="选择身份"
        localId={draft.localId} sources={sources} onSelect={onSelect}/>
      <PublicationMetadata value={form} taxonomy={taxonomy} onChange={edit} disabled={busy} slugConflict={slugConflict}
        extraRow={
          <SelectField label="兼容的本机 AI 引擎" required disabled={busy} value={form.harness} onChange={harness => edit({ harness })}
            options={[{ value: "", label: "选择兼容的本机 AI 引擎" },
              ...(form.harness && !harnessReady ? [{ value: form.harness, label: form.harness, disabled: true }] : []),
              ...targets.map(target => ({ value: target, label: target }))]}/>
        }
        purpose={{ draftKey, formVersion: form, publishedPin, publicTemplate: { type: "identity_template", name: form.name,
          categories: form.categories, tags: form.tags, systemPrompt: form.systemPrompt, description: form.summary, tools: [] } }}/>
      {taxonomy && !targets.length && <p role="status">市场的引擎目录尚未就绪。</p>}
      <PublishAvatarField avatar={form.avatar} includeAvatar={form.includeAvatar} name={form.name || form.slug} disabled={busy}
        onToggle={includeAvatar => edit({ includeAvatar })}/>
      <div className="market-pub-grid">
        <TextField label="推荐模型（选填）" value={form.model ?? ""} placeholder="例如 gpt-6.2-astra / claude-sonnet-4-6"
          onChange={model => edit({ model })}/>
        <SelectField label="推荐推理强度（选填）" disabled={busy} value={form.reasoningEffort ?? ""}
          onChange={reasoningEffort => edit({ reasoningEffort: reasoningEffort || undefined })}
          options={[
            { value: "", label: "跟随引擎默认" },
            { value: "low", label: "low（轻量）" },
            { value: "medium", label: "medium（均衡）" },
            { value: "high", label: "high（深度）" },
            { value: "max", label: "max（最高）" },
          ]}/>
      </div>
      <SelectField label="建议执行权限（选填）" disabled={busy} value={form.recommendedPermissionMode ?? ""}
        onChange={val => edit({ recommendedPermissionMode: (val || undefined) as IdentityPublicationForm["recommendedPermissionMode"] })}
        options={[
          { value: "", label: "不声明（跟随下载者本机默认）" },
          { value: "read-only", label: "只读（更安全，安装时自动启用）" },
          { value: "edits", label: "允许编辑文件（安装时需下载者显式勾选确认）" },
          { value: "full-access", label: "全权限执行（安装时需下载者显式勾选确认）" },
        ]}/>
      {Boolean(form.tools?.length) && (
        <div className="sp-field">
          <span className="sp-field-label">附带的公开工具依赖（仅保留市场已上架的 Skill / MCP）</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {form.tools!.map((tool, i) => (
              <span key={`${tool.kind}:${tool.id}`} className="sp-tag" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span>{tool.kind === "mcp" ? "MCP" : "Skill"} · {tool.id}</span>
                <button type="button" disabled={busy} style={{ border: "none", background: "transparent", cursor: "pointer", padding: 0 }}
                  onClick={() => edit({ tools: form.tools!.filter((_, idx) => idx !== i) })}>×</button>
              </span>
            ))}
          </div>
        </div>
      )}
      <label className="sp-field"><span className="sp-field-label">系统提示词</span>
        <textarea className="sp-input market-skill-editor" value={form.systemPrompt}
          onChange={event => edit({ systemPrompt: event.target.value })}/>
      </label>
      <PublicTagsField values={form.tags} userTags={selectedSource?.userTags} disabled={busy} onChange={tags => edit({ tags })}/>
    </fieldset>
  </SubmitForm>;
}
