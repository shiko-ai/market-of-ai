import { Button } from "@vortex-of-ai/ai-weaver-ui/react";
import type { IdentityPublicationSource } from "../../../src/market-identity-publication.js";
import type { PublicationTaxonomy } from "../../../src/market-publication.js";
import type { TemplatePublicationDraft, TemplatePublicationForm as TemplateForm } from "../../../src/market-template-publication.js";
import { providerCapabilities, providerProtocols } from "@shiko-ai/system-shared/browser";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type { PublicPurposeTemplate } from "../../../src/market-purpose-prompt.js";
import { templatePurpose } from "@shiko-ai/system-shared/browser";
import { PublicationMetadata, PublicationSource, PublicationTextArea, PublishAvatarField, PublicTagsField, SelectField, SubmitForm, TextField } from "./MarketPublicationForms.js";

type Group = Extract<TemplateForm, { type: "group_template" }>["fields"];
type Secretary = Extract<TemplateForm, { type: "secretary_template" }>["fields"];
type Provider = Extract<TemplateForm, { type: "provider_preset" }>["fields"];
const capabilityLabels = { listModels: "支持自动拉取模型列表", queryQuota: "支持查询额度", classifyError: "支持错误归类" };
const protocolLabels: Record<(typeof providerProtocols)[number], string> = {
  "openai-chat": "OpenAI 通用接口 (openai-chat)",
  "openai-responses": "OpenAI Responses (openai-responses)",
  "anthropic-messages": "Anthropic 接口 (anthropic-messages)",
};
const blankMember = () => ({ id: "", name: "", role: "", identity: "", instructions: "" });
const slugOf = (identity?: string) => identity?.split("/").at(-1) ?? "";

function IdentityField({ value, options, onChange, disabled }: {
  value: string; options: string[]; onChange: (value: string) => void; disabled: boolean;
}) {
  const slug = slugOf(value);
  return <SelectField label="绑定身份（市场已上架身份）" required disabled={disabled} value={slug} onChange={onChange}
    options={[{ value: "", label: "选择市场已上架的身份模板" },
      ...(slug && !options.some(id => slugOf(id) === slug) ? [{ value: slug, label: slug + " · 尚未上架到市场", disabled: true }] : []),
      ...options.map(id => ({ value: slugOf(id), label: slugOf(id) }))]}/>;
}

function GroupFields({ value, identities, onChange, disabled }: { value: Group; identities: string[]; onChange: (value: Group) => void; disabled: boolean }) {
  return <>
    {value.members.map((member, index) => {
      const update = (patch: Partial<typeof member>) => onChange({ ...value,
        leadMemberId: member.id && member.id === value.leadMemberId ? patch.id ?? member.id : value.leadMemberId,
        members: value.members.map((row, i) => i === index ? { ...row, ...patch } : row),
      });
      return <fieldset className="market-pub-subcard" key={index}><legend>成员岗位 {index + 1}</legend>
        <div className="market-pub-grid">
          <TextField label="岗位名称" value={member.name} required onChange={name => update({ name })}/>
          <TextField label="岗位 ID（英文/数字/连字符）" value={member.id} required onChange={id => update({ id })}/>
        </div>
        <PublicationTextArea label="岗位职责" value={member.role} required onChange={role => update({ role })}/>
        <PublicationTextArea label="岗位手册 / 指令（选填）" value={member.instructions ?? ""} onChange={instructions => update({ instructions })}/>
        <IdentityField value={member.identity ?? ""} options={identities} disabled={disabled} onChange={identity => update({ identity })}/>
        {value.members.length > 1 && <div><Button size="small" variant="quiet" onClick={() => onChange({ ...value,
          leadMemberId: member.id === value.leadMemberId ? "" : value.leadMemberId,
          members: value.members.filter((_, i) => index !== i),
        })}>移除岗位</Button></div>}
      </fieldset>;
    })}
    <div><Button size="small" onClick={() => onChange({ ...value, members: [...value.members, blankMember()] })}>添加成员岗位</Button></div>
    <SelectField label="默认负责人" required disabled={disabled} value={value.leadMemberId}
      onChange={leadMemberId => onChange({ ...value, leadMemberId })}
      options={[{ value: "", label: "选择默认负责人" },
        ...value.members.filter(member => member.id).map(member => ({ value: member.id, label: member.name || member.id }))]}/>
    <PublicationTextArea label="默认组规矩" value={value.rules} onChange={rules => onChange({ ...value, rules })}/>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
      <label className="market-check">
        <input type="checkbox" disabled={disabled} checked={value.leadDispatchOnly === true}
          onChange={e => onChange({ ...value, leadDispatchOnly: e.target.checked || undefined })}/>
        <span>负责人只调度不写代码</span>
      </label>
      <label className="market-check">
        <input type="checkbox" disabled={disabled} checked={value.allowNonLeadSecretaryContact === true}
          onChange={e => onChange({ ...value, allowNonLeadSecretaryContact: e.target.checked || undefined })}/>
        <span>允许非负责人联系秘书</span>
      </label>
    </div>
    {Boolean(value.sharedTools?.length) && (
      <div className="sp-field">
        <span className="sp-field-label">共享公开工具依赖</span>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {value.sharedTools!.map((tool, i) => (
            <span key={`${tool.kind}:${tool.id}`} className="sp-tag" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span>{tool.kind === "mcp" ? "MCP" : "Skill"} · {tool.id}</span>
              <button type="button" disabled={disabled} style={{ border: "none", background: "transparent", cursor: "pointer", padding: 0 }}
                onClick={() => onChange({ ...value, sharedTools: value.sharedTools!.filter((_, idx) => idx !== i) })}>×</button>
            </span>
          ))}
        </div>
      </div>
    )}
  </>;
}

function SecretaryFields({ value, name, identities, onChange, disabled }: { value: Secretary; name?: string; identities: string[]; onChange: (value: Secretary) => void; disabled: boolean }) {
  const gov = value.recommendedGovernance ?? {};
  const perms = gov.permissions ?? {};
  const patchGov = (next: NonNullable<Secretary["recommendedGovernance"]>) => {
    const cleanPerms = next.permissions && Object.values(next.permissions).some(v => v !== undefined) ? next.permissions : undefined;
    const merged = { ...(next.approvalMode ? { approvalMode: next.approvalMode } : {}), ...(cleanPerms ? { permissions: cleanPerms } : {}) };
    onChange({ ...value, recommendedGovernance: Object.keys(merged).length ? merged : undefined });
  };
  return <>
    <IdentityField value={value.identity} options={identities} disabled={disabled} onChange={identity => onChange({ ...value, identity })}/>
    <PublishAvatarField avatar={value.avatar} includeAvatar={value.includeAvatar} name={name} disabled={disabled}
      onToggle={includeAvatar => onChange({ ...value, includeAvatar })}/>
    <PublicationTextArea label="一句话人设简介" value={value.bio} onChange={bio => onChange({ ...value, bio })}/>
    <PublicationTextArea label="风格与边界" value={value.soul} onChange={soul => onChange({ ...value, soul })}/>
    <PublicationTextArea label="初始记忆" value={value.memory} onChange={memory => onChange({ ...value, memory })}/>
    <div className="market-pub-grid">
      <label className="market-check" style={{ alignSelf: "end", paddingBottom: 8 }}>
        <input type="checkbox" disabled={disabled} checked={value.dispatchOnly === true}
          onChange={e => onChange({ ...value, dispatchOnly: e.target.checked || undefined })}/>
        <span>只调度不写代码</span>
      </label>
      <TextField label="默认巡检间隔（分钟，0 为关闭）" value={value.patrolIntervalMinutes !== undefined ? String(value.patrolIntervalMinutes) : ""} placeholder="例如 10"
        onChange={raw => {
          const t = raw.trim();
          if (!t) { onChange({ ...value, patrolIntervalMinutes: undefined }); return; }
          const n = Number(t);
          if (Number.isInteger(n) && n >= 0 && n <= 1440) onChange({ ...value, patrolIntervalMinutes: n });
        }}/>
    </div>
    <fieldset className="market-pub-subcard"><legend>建议审批与管控权限（选填，高权限安装时需下载者勾选确认）</legend>
      <SelectField label="建议审批模式" disabled={disabled} value={gov.approvalMode ?? ""}
        onChange={mode => patchGov({ ...gov, approvalMode: (mode || undefined) as NonNullable<Secretary["recommendedGovernance"]>["approvalMode"] })}
        options={[
          { value: "", label: "不声明（跟随下载者默认）" },
          { value: "manual", label: "手动逐条确认" },
          { value: "auto-routine", label: "常规操作自动放行（需安装确认）" },
          { value: "auto-all", label: "全部自动放行（需安装确认）" },
        ]}/>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 8 }}>
        <label className="market-check"><input type="checkbox" disabled={disabled} checked={perms.groupOperations === true}
          onChange={e => patchGov({ ...gov, permissions: { ...perms, groupOperations: e.target.checked || undefined } })}/><span>管理项目组</span></label>
        <label className="market-check"><input type="checkbox" disabled={disabled} checked={perms.workspaceAndRepos === true}
          onChange={e => patchGov({ ...gov, permissions: { ...perms, workspaceAndRepos: e.target.checked || undefined } })}/><span>操作工作区与仓库</span></label>
        <label className="market-check"><input type="checkbox" disabled={disabled} checked={perms.channelsAndPlugins === true}
          onChange={e => patchGov({ ...gov, permissions: { ...perms, channelsAndPlugins: e.target.checked || undefined } })}/><span>管理渠道与插件</span></label>
      </div>
    </fieldset>
  </>;
}

function ProviderFields({ value, onChange, disabled }: { value: Provider; onChange: (value: Provider) => void; disabled: boolean }) {
  return <>
    <fieldset className="market-pub-subcard"><legend>支持协议</legend>
      <div className="market-actions" style={{ marginTop: 0 }}>
        {providerProtocols.map(protocol => <label className="market-check" key={protocol}>
          <input type="checkbox" checked={value.supportedProtocols.includes(protocol)} onChange={event => onChange({ ...value,
            supportedProtocols: event.target.checked ? [...value.supportedProtocols, protocol]
              : value.supportedProtocols.filter(item => item !== protocol),
          })}/>{protocolLabels[protocol]}
        </label>)}
      </div>
    </fieldset>
    <div className="market-pub-grid">
      <SelectField label="默认认证方式" disabled={disabled} value={value.defaultAuthMode}
        options={[{ value: "api-key", label: "API 密钥" }, { value: "subscription", label: "账号订阅登录" }, { value: "none", label: "无需认证" }]}
        onChange={defaultAuthMode => onChange({ ...value, defaultAuthMode: defaultAuthMode as Provider["defaultAuthMode"] })}/>
      <TextField label="默认接口地址" value={value.defaultUpstreamUrl ?? ""} placeholder="https://api.example.com/v1"
        onChange={defaultUpstreamUrl => onChange({ ...value, defaultUpstreamUrl })}/>
    </div>
    <TextField label="默认推荐模型（选填）" value={value.defaultModel ?? ""} placeholder="例如 gpt-5 / deepseek-chat / claude-sonnet-4-6"
      onChange={defaultModel => onChange({ ...value, defaultModel })}/>
    <PublicationTextArea label="公开模型清单（每行一个模型 ID，选填）"
      value={(value.models ?? []).map(m => typeof m === "string" ? m : m.id).join("\n")}
      onChange={raw => {
        const list = [...new Set(raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
        onChange({ ...value, models: list.length ? list : undefined });
      }}/>
    <div className="market-pub-grid">
      {providerCapabilities.map(key => <SelectField key={key} label={capabilityLabels[key]} disabled={disabled}
        value={String(value.capabilities[key] ?? "")}
        options={[{ value: "", label: "未声明" }, { value: "true", label: "支持" }, { value: "false", label: "不支持" }]}
        onChange={selected => {
          const next = { ...value.capabilities };
          if (selected) next[key] = selected === "true";
          else delete next[key];
          onChange({ ...value, capabilities: next });
        }}/>)}
    </div>
  </>;
}

export function TemplatePublicationForm({ draft, sources, identities, taxonomy, signedIn, busy, slugConflict, onSelect, onChange, onPreview, onReload, draftKey, publishedPin }: {
  draft: TemplatePublicationDraft; sources: IdentityPublicationSource[]; identities: string[]; taxonomy?: PublicationTaxonomy;
  signedIn: boolean; busy: boolean; slugConflict?: boolean; onSelect: (localId: string) => void; onChange: (form: TemplateForm) => void; onPreview: () => void;
  onReload: () => void; draftKey: string; publishedPin?: MarketPin;
}) {
  const { form } = draft;
  const { type, fields } = form;
  const ready = type === "provider_preset" ? fields.supportedProtocols.length > 0
    : identities.length > 0 && (type === "group_template"
      ? fields.members.some(member => member.id && member.id === fields.leadMemberId)
        && fields.members.every(member => slugOf(member.identity))
      : !!slugOf(fields.identity));
  const common = { name: form.name, categories: form.categories, tags: form.fields.tags };
  let publicTemplate: PublicPurposeTemplate | undefined;
  if (form.type === "secretary_template") {
    const { identity, bio, soul, memory } = form.fields;
    const memoryHeadings = memory.split(/\r?\n/).flatMap(line => /^\s{0,3}#{1,6}\s+(.+)$/.exec(line)?.[1] ?? []);
    publicTemplate = { ...common, type: form.type, identity, bio, soul, memoryHeadings };
  } else if (form.type === "group_template") {
    const { leadMemberId, rules, members } = form.fields;
    publicTemplate = { ...common, type: form.type, leadMemberId, rules, members: members.map(({ id, name, role }) => ({ id, name, role })) };
  } else if (form.type === "provider_preset") {
    publicTemplate = {
      ...common,
      type: "provider_preset",
      protocols: form.fields.supportedProtocols,
      authMode: form.fields.defaultAuthMode,
      summary: form.summary,
    };
  }
  const selectedSource = sources.find(s => s.id === draft.localId);
  const strictPurpose = form.type !== "provider_preset";
  const purpose = publicTemplate
    ? {
        draftKey,
        formVersion: form,
        publicTemplate,
        publishedPin,
        strictLength: strictPurpose,
        ...(strictPurpose ? {} : { label: "摘要（适用场景与接入说明）" }),
      }
    : undefined;
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  return <SubmitForm busy={busy} signedIn={signedIn} ready={signedIn && hasLicense
    && form.categories.length > 0 && ready && (strictPurpose ? templatePurpose(form.summary).valid : !!form.summary.trim())} onPreview={onPreview}>
    <fieldset className="market-pub-card" disabled={busy}><legend>发布内容</legend>
      <PublicationSource label="从本机副本填入公开字段" disabled={busy} localId={draft.localId} sources={sources} onSelect={onSelect}/>
      <PublicationMetadata value={form} taxonomy={taxonomy} disabled={busy} slugConflict={slugConflict} purpose={purpose} onChange={patch => onChange({ ...form, ...patch })}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>模板公开配置</legend>
      {signedIn && form.type !== "provider_preset" && identities.length === 0 && <div className="market-actions">
        <span>投稿需要已审身份模板。</span><Button size="small" onClick={onReload}>刷新已审身份</Button>
      </div>}
      {form.type === "group_template" && <GroupFields value={form.fields} identities={identities} disabled={busy} onChange={fields => onChange({ ...form, fields })}/>}
      {form.type === "secretary_template" && <SecretaryFields value={form.fields} name={form.name || form.slug} identities={identities} disabled={busy} onChange={fields => onChange({ ...form, fields })}/>}
      {form.type === "provider_preset" && <ProviderFields value={form.fields} disabled={busy} onChange={fields => onChange({ ...form, fields })}/>}
      <PublicTagsField values={form.fields.tags} userTags={selectedSource?.userTags} disabled={busy}
        onChange={tags => onChange({ ...form, fields: { ...form.fields, tags } } as TemplateForm)}/>
    </fieldset>
  </SubmitForm>;
}
