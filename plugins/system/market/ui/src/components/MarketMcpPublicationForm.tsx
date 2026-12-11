import { useState } from "react";
import { Button } from "@vortex-of-ai/ai-weaver-ui/react";
import type { IdentityPublicationSource } from "../../../src/market-identity-publication.js";
import type { McpPublicationDraft, McpPublicationForm as McpForm, McpPublicationInspection } from "../../../src/market-mcp-publication.js";
import type { PublicationTaxonomy } from "../../../src/market-publication.js";
import type { PurposeFieldContext } from "./MarketPurposeField.js";
import { FILESYSTEM_OPTIONS, PublicationMetadata, PublicationSource, PublicationTextArea, PublicTagsField, SelectField, SubmitForm, TextField } from "./MarketPublicationForms.js";

type Source = McpForm["source"];
type Carrier = NonNullable<Source["carrier"]>;
const originLabels = { remote: "公开 HTTPS", npm: "npm", pypi: "PyPI", github: "GitHub", "mcp-registry": "MCP Registry" };
const sourceHints = { remote: "https://mcp.example.com/v1/mcp", npm: "@scope/package@1.0.0", pypi: "package==1.0.0",
  github: "https://github.com/owner/repo", "mcp-registry": "服务器名或 name@version" };
const carrierName = (carrier: Carrier) => "remote_url" in carrier ? `${carrier.remote_type} · ${carrier.remote_url}`
  : `${carrier.package_type ?? "软件包"} · ${carrier.package_identifier}@${carrier.package_version}`;

function Bindings({ rows, stdio, onChange }: { rows: McpForm["bindings"]; stdio: boolean; onChange: (rows: McpForm["bindings"]) => void }) {
  return <fieldset className="market-pub-subcard"><legend>{stdio ? "环境变量" : "HTTP 请求头"}</legend>
    {rows.map((row, index) => {
      const update = (patch: Partial<typeof row>) => onChange(rows.map((value, i) => i === index ? { ...value, ...patch } : value));
      return <div className="market-pub-grid" key={index}>
        <TextField label={stdio ? "环境变量名" : "请求头名"} value={row.name} required onChange={name => update({ name })}/>
        {!row.secret && <TextField label="公开固定值" value={row.value} onChange={value => update({ value })}/>}
        <div className="market-actions" style={{ marginTop: 0, alignItems: "center" }}>
          <label className="market-check"><input type="checkbox" checked={row.secret} onChange={event => update({
            secret: event.target.checked, value: "",
          })}/>由本机加密密码箱注入（不公开值）</label>
          <Button size="small" variant="quiet" onClick={() => onChange(rows.filter((_, i) => index !== i))}>移除</Button>
        </div>
      </div>;
    })}
    <div><Button size="small" onClick={() => onChange([...rows, { name: "", value: "", secret: true }])}>{stdio ? "添加环境变量" : "添加请求头"}</Button></div>
  </fieldset>;
}

export function McpPublicationForm({ draft, sources, taxonomy, signedIn, busy, slugConflict, draftKey, onSelect, onChange, onInspect, onPreview }: {
  draft: McpPublicationDraft; sources: IdentityPublicationSource[]; taxonomy?: PublicationTaxonomy; signedIn: boolean; busy: boolean; slugConflict?: boolean;
  draftKey: string; onSelect: (localId: string) => void; onChange: (form: McpForm) => void; onPreview: () => void;
  onInspect: (source: Omit<Source, "carrier">) => Promise<McpPublicationInspection | undefined>;
}) {
  const { form } = draft, { source } = form;
  const [checked, setChecked] = useState<McpPublicationInspection>();
  const edit = (patch: Partial<McpForm>) => onChange({ ...form, ...patch });
  const stdio = form.transport === "stdio";
  const carriers = checked?.source.reference === source.reference ? checked.carriers ?? [] : source.carrier ? [source.carrier] : [];
  const selectedCarrier = source.carrier && carrierName(source.carrier);
  const carrierIndex = carriers.findIndex(row => carrierName(row) === selectedCarrier);
  function useSource(next: Source) {
    const carrier = next.carrier;
    let { transport, url, bindings } = form;
    if (carrier && "remote_url" in carrier) {
      url = carrier.remote_url;
      transport = carrier.remote_type === "sse" ? "sse" : "http";
    } else if (next.origin === "remote") {
      url = next.reference;
      if (stdio) transport = "http";
    } else if (carrier || next.origin !== "mcp-registry") transport = "stdio";
    if (stdio !== (transport === "stdio")) bindings = [];
    edit({ source: next, transport, url, bindings });
  }
  async function inspect() {
    const result = await onInspect({ origin: source.origin, reference: source.reference });
    setChecked(result);
    if (result?.source.reference) useSource({ origin: source.origin, reference: result.source.reference });
  }
  const selectedSource = sources.find(s => s.id === draft.localId);
  const tagList = form.tags ? form.tags.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [];
  const hasLicense = Boolean(form.license || taxonomy?.allowedLicenses.length);
  const purpose: PurposeFieldContext = {
    draftKey,
    formVersion: form,
    strictLength: false,
    label: "摘要（你可以交给它什么）",
    publicTemplate: {
      type: "mcp",
      name: form.name,
      categories: form.categories,
      tags: tagList,
      transport: form.transport,
      reference: source.reference,
      summary: form.summary,
    },
  };
  const ready = signedIn && hasLicense && form.categories.length > 0 && !!form.summary.trim() && !!source.reference &&
    (source.origin !== "mcp-registry" || !!source.carrier);
  return <SubmitForm busy={busy} signedIn={signedIn} ready={ready} onPreview={onPreview}>
    <fieldset className="market-pub-card" disabled={busy}><legend>发布内容</legend>
      <PublicationSource label="选择本机 MCP" disabled={busy} localId={draft.localId} sources={sources} onSelect={localId => { setChecked(undefined); onSelect(localId); }}/>
      <PublicationMetadata value={form} taxonomy={taxonomy} onChange={edit} disabled={busy} slugConflict={slugConflict} purpose={purpose}
        extraRow={<TextField label="版本" required value={form.version} onChange={version => edit({ version })}/>}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>公开来源</legend>
      <div className="market-pub-grid">
        <SelectField label="来源类型" disabled={busy} value={source.origin}
          options={Object.entries(originLabels).map(([value, label]) => ({ value, label }))}
          onChange={origin => {
            setChecked(undefined);
            edit({ source: { origin: origin as Source["origin"], reference: "" } });
          }}/>
        <TextField label="包名或服务地址" required value={source.reference} placeholder={sourceHints[source.origin]} onChange={reference => {
          setChecked(undefined);
          edit({ source: { origin: source.origin, reference } });
        }}/>
      </div>
      <div className="market-actions" style={{ marginTop: 0 }}>
        <Button size="small" disabled={!signedIn || !source.reference.trim()} onClick={() => void inspect()}>检查来源</Button>
        {checked?.source.reference && <span className="market-field-note" role="status">已读取来源 · {checked.source.reference}</span>}
      </div>
      {checked?.records && <SelectField label="Registry 版本" disabled={busy} value=""
        options={[{ value: "", label: "选择版本后检查运行方式", disabled: true }, ...checked.records.map(row => {
          const value = `${row.name}@${row.version}`;
          return { value, label: row.title ? row.title + " · " + value : value };
        })]} onChange={reference => edit({ source: { origin: source.origin, reference } })}/>}
      {!!carriers.length && <SelectField label="运行方式" disabled={busy} value={carrierIndex < 0 ? "" : String(carrierIndex)}
        options={[{ value: "", label: "选择运行方式", disabled: true },
          ...carriers.map((carrier, index) => ({ value: String(index), label: carrierName(carrier) }))]}
        onChange={index => useSource({ ...source, carrier: carriers[Number(index)] })}/>}
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>连接配置</legend>
      <div className="market-pub-grid">
        <SelectField label="连接方式" disabled={busy} value={form.transport}
          options={[
            { value: "http", label: "远程服务（HTTP）" },
            { value: "sse", label: "远程推送流（SSE）" },
            { value: "stdio", label: "本机命令运行（stdio）" },
          ]}
          onChange={value => {
            const transport = value as McpForm["transport"];
            edit({ transport, bindings: stdio === (transport === "stdio") ? form.bindings : [] });
          }}/>
        {stdio ? (
          <TextField label="可执行命令" required value={form.command} placeholder="例如 npx" onChange={command => edit({ command })}/>
        ) : (
          <TextField label="服务地址 URL" required value={form.url} onChange={url => edit({ url })}/>
        )}
      </div>
      {stdio && <>
        <PublicationTextArea label="启动参数（每行一个）" value={form.args} onChange={args => edit({ args })}/>
        <TextField label="工作目录" value={form.cwd} placeholder="${WORKSPACE_DIR}" onChange={cwd => edit({ cwd })}/>
      </>}
      <Bindings rows={form.bindings} stdio={stdio} onChange={bindings => edit({ bindings })}/>
      <PublicTagsField values={tagList} userTags={selectedSource?.userTags} disabled={busy}
        onChange={next => edit({ tags: next.join(", ") })}/>
    </fieldset>
    <fieldset className="market-pub-card" disabled={busy}><legend>公开权限声明</legend>
      <p className="market-field-note">{stdio ? "此配方会执行启动命令并访问网络。" : "此配方会访问网络。"}</p>
      {stdio && <div className="market-pub-grid">
        <SelectField label="文件系统" disabled={busy} value={form.filesystem} options={FILESYSTEM_OPTIONS}
          onChange={filesystem => edit({ filesystem: filesystem as McpForm["filesystem"] })}/>
        {form.filesystem !== "none" && <SelectField label="文件访问" disabled={busy} value={form.filesystemAccess}
          options={[{ value: "read-only", label: "只读" }, { value: "read-write", label: "读写" }]}
          onChange={filesystemAccess => edit({ filesystemAccess: filesystemAccess as McpForm["filesystemAccess"] })}/>}
      </div>}
    </fieldset>
  </SubmitForm>;
}
