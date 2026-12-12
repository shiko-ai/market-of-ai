import { useEffect, useState } from "react";
import { Button } from "@vortex-of-ai/ai-weaver-ui/react";
import { errorText } from "../identity-model.js";

export function MarketContributionOutput({ localId, output }: { localId: string; output: string }) {
  const [download, setDownload] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setCopied(false); setError("");
    const url = URL.createObjectURL(new Blob([output], { type: "application/json" }));
    setDownload(url);
    return () => URL.revokeObjectURL(url);
  }, [output]);

  return <section className="market-skill-hunk">
    <h3>导出内容</h3>
    <textarea className="sp-input market-skill-editor" aria-label="选中改动的 JSON" readOnly value={output}/>
    {error && <p className="market-issue" role="alert">{error}</p>}
    <div className="market-actions">
      {download && <a href={download} download={localId + "-market-contribution.json"}>下载 JSON</a>}
      {navigator.clipboard && <Button size="small" onClick={() => void navigator.clipboard.writeText(output)
        .then(() => setCopied(true)).catch(failure => setError(errorText(failure)))}>{copied ? "已复制" : "复制 JSON"}</Button>}
    </div>
  </section>;
}
