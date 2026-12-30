import { describe, expect, it } from "vitest";
import { cells, parseMarkdown } from "../src/lib/markdown";

describe("Markdown of model answers", () => {
  it("reads tables, alignment and pipes that belong to a cell", () => {
    expect(parseMarkdown("Values:\n| Name | Now |\n|:--|--:|\n| `a|b` | 1 |\n| c \\| d |\n\nDone.")).toEqual([
      { kind: "paragraph", text: "Values:" },
      { kind: "table", align: ["left", "right"], head: ["Name", "Now"], rows: [["`a|b`", "1"], ["c | d", ""]] },
      { kind: "paragraph", text: "Done." },
    ]);
    expect(cells("a | b")).toEqual(["a", "b"]);
  });

  it("leaves a line with a pipe alone when there is no table", () => {
    expect(parseMarkdown("ls | wc -l\nnext")).toEqual([{ kind: "paragraph", text: "ls | wc -l\nnext" }]);
  });

  it("waits for a table that is still being written", () => {
    const table = "| Name | Now |\n|---|---|\n| a | 1 |";
    for (let n = 1; n <= table.length; n++) for (const b of parseMarkdown(`Values:\n\n${table.slice(0, n)}`, true).slice(1)) expect(b.kind, table.slice(0, n)).toBe("table");
    expect(parseMarkdown("| only a line |")).toEqual([{ kind: "paragraph", text: "| only a line |" }]);
  });

  it("keeps lists, code and text inside their item", () => {
    const [list, after] = parseMarkdown("1. First\n   - inner\n   - more\n\n2. Second\n   ```yaml\n   a:\n     b: 1\n   ```\n\nAfter");
    expect(list).toEqual({ kind: "list", ordered: true, start: 1, items: [
      [{ kind: "paragraph", text: "First" }, { kind: "list", ordered: false, start: 1, items: [[{ kind: "paragraph", text: "inner" }], [{ kind: "paragraph", text: "more" }]] }],
      [{ kind: "paragraph", text: "Second" }, { kind: "code", lang: "yaml", text: "a:\n  b: 1" }],
    ] });
    expect(after).toEqual({ kind: "paragraph", text: "After" });
  });

  it("ends for any beginning of any text", () => {
    const text = "# T\n> - a\n>   | x | y |\n>   |-|-|\n- \n* * *\n```\nopen | \n|\n--- | ---\n  1) z\n\n   deep";
    for (let n = 0; n <= text.length; n++) for (const writing of [true, false]) expect(Array.isArray(parseMarkdown(text.slice(0, n), writing))).toBe(true);
  });
});
