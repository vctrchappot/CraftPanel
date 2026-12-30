"use client";

import * as React from "react";
import { cn } from "@craftpanel/ui";
import { parseMarkdown, type Block } from "@/lib/markdown";
import { CopyButton } from "./copy-button";

// Draws the Markdown of model answers: headings, paragraphs, nested lists, tables, quotes, code blocks, bold, italics,
// inline code and http(s) links. It builds React elements, never HTML, so nothing in an answer can inject markup.

const INLINE = /(`[^`\n]+`)|(\*\*[^\n]+?\*\*|__[^_\n]+?__)|(\*[^*\s][^*\n]*?\*|(?<![\w])_[^_\s][^_\n]*?_(?![\w]))|(\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))|(https?:\/\/[^\s<>()\[\]"`]*[^\s<>()\[\]"`.,;:!?*_])/g;

function inline(text: string, key = ""): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}${at}`;
    const [all, code, bold, italic, link, address] = m;
    if (code) out.push(<code key={k} className="rounded bg-muted px-1 py-px font-mono text-[0.92em]">{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={k} className="font-semibold">{inline(bold.slice(2, -2), k)}</strong>);
    else if (italic) out.push(<em key={k}>{inline(italic.slice(1, -1), k)}</em>);
    else if (link || address) {
      const [, label, href] = link?.match(/^\[([^\]]+)\]\(([^)]+)\)$/) ?? [null, address, address];
      out.push(
        <a key={k} href={href} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
          {label}
        </a>,
      );
    } else out.push(all);
    last = at + all.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Line breaks inside a paragraph or a cell stay line breaks, as models write them. */
const lines = (text: string, key: string) => text.split(/\n|<br\s*\/?>/i).flatMap((l, i) => (i ? [<br key={`${key}br${i}`} />, ...inline(l, `${key}l${i}`)] : inline(l, `${key}l${i}`)));

const ALIGN = { left: "text-left", right: "text-right tabular-nums", center: "text-center" } as const;

function draw(b: Block, k: string, first: boolean): React.ReactNode {
  switch (b.kind) {
    case "heading":
      return (
        <p key={k} role="heading" aria-level={Math.min(6, b.level + 2)} className={cn("font-semibold text-foreground", b.level < 3 && "text-[1.08em]", !first && "pt-1")}>
          {inline(b.text, k)}
        </p>
      );
    case "paragraph":
      return <p key={k}>{lines(b.text, k)}</p>;
    case "quote":
      return (
        <blockquote key={k} className="space-y-2 border-l-2 border-border pl-3 text-muted-foreground">
          {b.blocks.map((x, i) => draw(x, `${k}q${i}`, !i))}
        </blockquote>
      );
    case "code":
      return (
        <figure key={k} data-block className="overflow-hidden rounded-md border border-border bg-muted/60">
          <figcaption className="flex min-h-7 items-center justify-between border-b border-border pl-3 pr-1 text-[11px] text-muted-foreground">
            {b.lang || "text"}
            <CopyButton value={b.text} label="Copy" />
          </figcaption>
          <pre tabIndex={0} className="scrollbar-thin overflow-x-auto px-3 py-2 font-mono text-[12px] leading-relaxed">
            <code>{b.text}</code>
          </pre>
        </figure>
      );
    case "table":
      return (
        // Wider than the panel: the table is swiped, not the page.
        <div key={k} data-block tabIndex={0} role="group" aria-label="Table" className="scrollbar-thin overflow-x-auto rounded-md border border-border">
          <table className="w-full border-collapse text-[0.96em]">
            <thead className="bg-muted/60 text-muted-foreground">
              <tr>
                {b.head.map((c, i) => (
                  <th key={i} scope="col" className={cn("px-2.5 py-1.5 font-medium", ALIGN[b.align[i] ?? "left"])}>
                    {inline(c, `${k}h${i}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border border-t border-border">
              {b.rows.map((r, j) => (
                <tr key={j} className="align-top">
                  {r.map((c, i) => (
                    <td key={i} className={cn("min-w-20 px-2.5 py-1.5", ALIGN[b.align[i] ?? "left"])}>
                      {lines(c, `${k}r${j}c${i}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "rule":
      return <hr key={k} className="border-border" />;
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag key={k} start={b.ordered ? b.start : undefined} className={cn("space-y-1 pl-5", b.ordered ? "list-decimal" : "list-disc marker:text-muted-foreground")}>
          {b.items.map((item, j) => (
            <li key={j} className="space-y-1.5 pl-0.5">
              {item.map((x, i) => (i === 0 && x.kind === "paragraph" ? <React.Fragment key={i}>{lines(x.text, `${k}i${j}`)}</React.Fragment> : draw(x, `${k}i${j}b${i}`, !i)))}
            </li>
          ))}
        </Tag>
      );
    }
  }
}

export function Markdown({ text, writing = false, className }: { text: string; writing?: boolean; className?: string }) {
  const blocks = React.useMemo(() => parseMarkdown(text, writing), [text, writing]);
  return <div className={cn("space-y-2.5 break-words", writing && "cp-writing", className)}>{blocks.map((b, i) => draw(b, String(i), !i))}</div>;
}
