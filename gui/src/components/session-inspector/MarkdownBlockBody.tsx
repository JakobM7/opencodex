import { useMemo, type ReactNode } from "react";
import type { PromptSectionHeading } from "./api";

interface MarkdownBlockBodyProps {
  text: string;
  headings?: PromptSectionHeading[];
}

type Segment =
  | { kind: "heading"; level: 1 | 2 | 3; text: string; anchorId?: string }
  | { kind: "xml-tag"; text: string; anchorId?: string }
  | { kind: "code"; lang?: string; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

function parseMarkdownSegments(text: string, headings: PromptSectionHeading[] = []): Segment[] {
  const lines = text.split(/\r?\n/);
  const headingByOffset = new Map<number, string>();
  for (const h of headings) headingByOffset.set(h.charOffset, h.id);

  const segments: Segment[] = [];
  let offset = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      const fence = trimmed.slice(0, 3);
      const lang = trimmed.slice(3).trim() || undefined;
      const codeLines: string[] = [];
      offset += line.length + 1;
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence)) {
        codeLines.push(lines[i]!);
        offset += lines[i]!.length + 1;
        i++;
      }
      if (i < lines.length) {
        offset += lines[i]!.length + 1;
        i++;
      }
      segments.push({ kind: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    const mdHeading = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (mdHeading) {
      const level = mdHeading[1]!.length as 1 | 2 | 3;
      segments.push({
        kind: "heading",
        level,
        text: mdHeading[2]!.trim(),
        anchorId: headingByOffset.get(offset),
      });
      offset += line.length + 1;
      i++;
      continue;
    }

    if (headingByOffset.has(offset) && /^<[^>]+>$/.test(trimmed)) {
      segments.push({
        kind: "xml-tag",
        text: trimmed,
        anchorId: headingByOffset.get(offset),
      });
      offset += line.length + 1;
      i++;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ""));
        offset += lines[i]!.length + 1;
        i++;
      }
      segments.push({ kind: "list", items });
      continue;
    }

    if (trimmed === "") {
      offset += line.length + 1;
      i++;
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (
        curTrim === ""
        || curTrim.startsWith("```")
        || curTrim.startsWith("~~~")
        || /^(#{1,3})\s+/.test(curTrim)
        || /^[-*+]\s+/.test(curTrim)
        || (headingByOffset.has(offset) && /^<[^>]+>$/.test(curTrim))
      ) {
        break;
      }
      paraLines.push(cur);
      offset += cur.length + 1;
      i++;
    }
    if (paraLines.length > 0) {
      segments.push({ kind: "paragraph", text: paraLines.join("\n") });
    }
  }

  return segments;
}

/** Render inline `code` and **bold** spans safely without dangerouslySetInnerHTML. */
function renderInline(text: string): ReactNode {
  if (!text.includes("`") && !text.includes("**")) return text;
  const tokens = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
  return tokens.map((tok, idx) => {
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return (
        <code key={idx} className="si-inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return <strong key={idx}>{tok.slice(2, -2)}</strong>;
    }
    return tok;
  });
}

export function MarkdownBlockBody({ text, headings }: MarkdownBlockBodyProps) {
  const segments = useMemo(() => parseMarkdownSegments(text, headings), [text, headings]);

  return (
    <div className="si-md">
      {segments.map((seg, idx) => {
        if (seg.kind === "heading") {
          const Tag = seg.level === 1 ? "h4" : seg.level === 2 ? "h5" : "h6";
          return (
            <Tag
              key={idx}
              id={seg.anchorId}
              data-si-anchor={seg.anchorId}
              className={`si-md-h si-md-h${seg.level}`}
            >
              {renderInline(seg.text)}
            </Tag>
          );
        }
        if (seg.kind === "xml-tag") {
          return (
            <div
              key={idx}
              id={seg.anchorId}
              data-si-anchor={seg.anchorId}
              className="si-md-xml-tag"
            >
              <code>{seg.text}</code>
            </div>
          );
        }
        if (seg.kind === "code") {
          return (
            <pre key={idx} className="si-md-pre">
              {seg.lang && <span className="si-md-lang">{seg.lang}</span>}
              <code>{seg.text}</code>
            </pre>
          );
        }
        if (seg.kind === "list") {
          return (
            <ul key={idx} className="si-md-list">
              {seg.items.map((item, j) => (
                <li key={j}>{renderInline(item)}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} className="si-md-p">
            {renderInline(seg.text)}
          </p>
        );
      })}
    </div>
  );
}
