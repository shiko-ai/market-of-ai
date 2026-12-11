function renderInlineReadmeMarkdown(text: string) {
  const parts: Array<string | { kind: "bold" | "code"; value: string }> = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  for (const match of text.matchAll(regex)) {
    const idx = match.index ?? 0;
    if (idx > last) parts.push(text.slice(last, idx));
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push({ kind: "bold", value: token.slice(2, -2) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push({ kind: "code", value: token.slice(1, -1) });
    }
    last = idx + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.map((part, idx) => {
    if (typeof part === "string") return part;
    if (part.kind === "bold") return <strong key={idx}>{part.value}</strong>;
    return <code key={idx}>{part.value}</code>;
  });
}

export function ScenarioReadmePreview({ markdown }: { markdown: string }) {
  const rawLines = markdown.split(/\r?\n/);
  const lines = rawLines.filter((line, idx) => !(idx === 0 && /^#\s+/.test(line.trim())));
  type Block =
    | { kind: "heading"; text: string }
    | { kind: "list"; items: string[] }
    | { kind: "para"; text: string };
  const blocks: Block[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = line.match(/^#{2,4}\s+(.+)$/);
    if (headingMatch) {
      blocks.push({ kind: "heading", text: headingMatch[1] });
      continue;
    }
    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === "list") {
        prev.items.push(bulletMatch[1]);
      } else {
        blocks.push({ kind: "list", items: [bulletMatch[1]] });
      }
      continue;
    }
    blocks.push({ kind: "para", text: line });
  }
  return (
    <div style={{ display: "grid", gap: 6, fontSize: 12.5, lineHeight: 1.65, marginTop: 6 }}>
      {blocks.map((block, idx) => {
        if (block.kind === "heading") {
          return <h4 key={idx} style={{ margin: "4px 0 0", fontSize: 13, fontWeight: 600 }}>{block.text}</h4>;
        }
        if (block.kind === "list") {
          return (
            <ul key={idx} style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
              {block.items.map((item, j) => (
                <li key={j}>{renderInlineReadmeMarkdown(item)}</li>
              ))}
            </ul>
          );
        }
        return <p key={idx} style={{ margin: 0 }}>{renderInlineReadmeMarkdown(block.text)}</p>;
      })}
    </div>
  );
}
