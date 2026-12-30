// Reads the Markdown models write into blocks; components/markdown.tsx draws them.

export type Align = "left" | "right" | "center";
export type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "table"; align: Align[]; head: string[]; rows: string[][] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "code"; lang: string; text: string }
  | { kind: "rule" };

const BULLET = /^(\s*)([-*•+])(\s+)(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)](\s+)(.*)$/;
const FENCE = /^(\s*)(```+|~~~+)\s*([\w+#.-]*)/;
const HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const indent = (line: string) => /^\s*/.exec(line)![0].length;

/** The cells of a table row. `\|` and pipes inside `code` belong to the cell. */
export function cells(line: string): string[] {
  const s = line.trim().replace(/^\|/, "");
  const out = [""];
  let code = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      out[out.length - 1] += "|";
      i++;
    } else if (s[i] === "|" && !code) out.push("");
    else {
      if (s[i] === "`") code = !code && s.includes("`", i + 1);
      out[out.length - 1] += s[i];
    }
  }
  if (out.length > 1 && !out.at(-1)!.trim()) out.pop();
  return out.map((c) => c.trim());
}

const isTable = (line: string, next: string | undefined) => line.includes("|") && next !== undefined && next.includes("-") && DIVIDER.test(next) && cells(line).length === cells(next).length;

/** `writing`: the end is still missing, so the beginning of a table waits until it is one. */
export function parseMarkdown(src: string, writing = false): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const [, lead, mark, lang] = fence;
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(mark) && !lines[i].trim().replace(/[`~]/g, ""))) body.push(lines[i++]);
      i++;
      blocks.push({ kind: "code", lang, text: body.map((l) => l.slice(Math.min(lead.length, indent(l)))).join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }
    if (isTable(line, lines[i + 1])) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c): Align => (/^:-*:$/.test(c) ? "center" : c.endsWith(":") ? "right" : "left"));
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const row = cells(lines[i++]);
        rows.push(head.map((_, n) => row[n] ?? ""));
      }
      blocks.push({ kind: "table", align, head, rows });
      continue;
    }
    if (writing && line.trim().startsWith("|") && i >= lines.length - 2 && (lines[i + 1] === undefined || /^[\s|:-]*$/.test(lines[i + 1]))) break;
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push({ kind: "quote", blocks: parseMarkdown(body.join("\n"), writing && i >= lines.length) });
      continue;
    }
    const first = BULLET.exec(line) ?? NUMBERED.exec(line);
    if (first) {
      const ordered = !BULLET.test(line);
      const re = ordered ? NUMBERED : BULLET;
      const at = first[1].length;
      const items: string[][] = [];
      while (i < lines.length) {
        const m = re.exec(lines[i]);
        if (m && m[1].length <= at + 1 && !RULE.test(lines[i])) {
          items.push([m[4]]);
          i++;
          continue;
        }
        if (!lines[i].trim()) {
          // An empty line ends the list unless it goes on below.
          const next = lines.slice(i).find((l) => l.trim());
          const again = next === undefined ? null : re.exec(next);
          if (next === undefined || !(indent(next) > at + 1 || (again && again[1].length <= at + 1))) break;
        } else if (indent(lines[i]) <= at) break;
        // What is indented further belongs to the item above it: more text, a list or a code block.
        items.at(-1)!.push(lines[i++]);
      }
      blocks.push({ kind: "list", ordered, start: ordered ? Number(first[2]) : 1, items: items.map((l) => parseMarkdown(dedent(l), writing && i >= lines.length)) });
      continue;
    }
    const body = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !/^\s*>/.test(lines[i]) && !BULLET.test(lines[i]) && !NUMBERED.test(lines[i]) && !isTable(lines[i], lines[i + 1])) {
      if (writing && lines[i].trim().startsWith("|") && i >= lines.length - 2) break;
      body.push(lines[i++]);
    }
    blocks.push({ kind: "paragraph", text: body.map((l) => l.trim()).join("\n") });
  }
  return blocks;
}

/** An item's further lines without the indentation they all share. */
function dedent([first, ...rest]: string[]): string {
  const by = Math.min(...rest.filter((l) => l.trim()).map(indent));
  return [first, ...rest.map((l) => l.slice(Number.isFinite(by) ? by : 0))].join("\n");
}
