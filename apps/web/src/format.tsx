import type { ReactNode } from "react";

/**
 * The bit of Markdown coaches write: **bold**, *italic* / _italic_, `code`, "- " and "1. " lists and
 * "#" headings. Built as React elements (never HTML strings), so a reply can't inject markup.
 */
export function Rich({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: ReactNode[] = [];
  lines.forEach((raw, k) => {
    const heading = raw.match(/^\s{0,3}#{1,6}\s+(.*)$/);
    const bullet = raw.match(/^(\s*)[-*•]\s+(.*)$/);
    const numbered = raw.match(/^(\s*)(\d{1,3})[.)]\s+(.*)$/);
    let line: ReactNode;
    if (heading) line = <strong className="rich-h">{inline(heading[1]!)}</strong>;
    else if (bullet) line = <span className="rich-li" style={{ paddingLeft: `${1.1 + Math.min(bullet[1]!.length, 6) * 0.25}em` }}><span className="rich-mark">•</span>{inline(bullet[2]!)}</span>;
    else if (numbered) line = <span className="rich-li" style={{ paddingLeft: `${1.4 + Math.min(numbered[1]!.length, 6) * 0.25}em` }}><span className="rich-mark">{numbered[2]}.</span>{inline(numbered[3]!)}</span>;
    else line = inline(raw);
    out.push(<span key={k}>{line}{k < lines.length - 1 && !bullet && !numbered && !heading ? "\n" : null}</span>);
  });
  return <>{out}</>;
}

/** **bold**, *italic*, _italic_ and `code` inside one line. Unmatched markers stay as they are. */
function inline(s: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /\*\*(.+?)\*\*|__(.+?)__|(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])|(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])|`([^`]+)`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) parts.push(s.slice(last, m.index));
    const k = parts.length;
    if (m[1] ?? m[2]) parts.push(<strong key={k}>{inline(m[1] ?? m[2]!)}</strong>);
    else if (m[3] ?? m[4]) parts.push(<em key={k}>{inline(m[3] ?? m[4]!)}</em>);
    else parts.push(<code key={k}>{m[5]}</code>);
    last = re.lastIndex;
  }
  if (last < s.length) parts.push(s.slice(last));
  return parts;
}
