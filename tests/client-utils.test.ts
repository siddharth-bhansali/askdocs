import { describe, expect, test } from "bun:test";
import {
  htmlEscape, readSSE, dateMs, highlightMatch, parseSuggestions,
  formatMessageTime, buildConfidenceIndicator, buildSources, splitCitations,
} from "../client-utils";

// Pure frontend helpers extracted from main.ts (T27). No DB / DOM needed, so these run
// regardless of DATABASE_URL.

describe("htmlEscape", () => {
  test("escapes the five HTML-significant characters", () => {
    expect(htmlEscape(`<script>alert("x")&'</script>`))
      .toBe("&lt;script&gt;alert(&quot;x&quot;)&amp;&#39;&lt;/script&gt;");
  });
  test("leaves safe text unchanged and coerces non-strings", () => {
    expect(htmlEscape("safe text 123")).toBe("safe text 123");
    expect(htmlEscape(42)).toBe("42");
    expect(htmlEscape(null)).toBe("null");
    expect(htmlEscape(undefined)).toBe("undefined");
  });
});

describe("readSSE", () => {
  const sse = (chunks: string[]): Response => {
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    }));
  };
  const collect = async (chunks: string[]) => {
    const out: any[] = [];
    await readSSE(sse(chunks), (d) => out.push(d));
    return out;
  };

  test("parses object + string frames in order", async () => {
    expect(await collect([`data: {"type":"metadata","confidence":80}\n`, `data: "hello"\n`]))
      .toEqual([{ type: "metadata", confidence: 80 }, "hello"]);
  });

  test("buffers a frame split across chunk boundaries (T11)", async () => {
    // The first chunk ends mid-JSON; the reader must carry the partial line.
    expect(await collect([`data: {"a":1}\ndata: {"b`, `":2}\n`]))
      .toEqual([{ a: 1 }, { b: 2 }]);
  });

  test("stops at [DONE] and ignores anything after it", async () => {
    expect(await collect([`data: 1\n`, `data: [DONE]\n`, `data: 2\n`])).toEqual([1]);
  });

  test("reports whether the stream finished with [DONE] or was cut off", async () => {
    expect(await readSSE(sse([`data: "a"\n`, `data: [DONE]\n`]), () => {})).toBe(true);
    expect(await readSSE(sse([`data: "a"\n`]), () => {})).toBe(false);
  });

  test("skips non-data lines and malformed JSON without throwing", async () => {
    expect(await collect([`event: ping\n`, `\n`, `data: {bad}\n`, `data: 3\n`])).toEqual([3]);
  });
});

describe("dateMs", () => {
  test("parses a valid ISO date", () => {
    expect(dateMs("2026-01-02T03:04:05.000Z")).toBe(Date.parse("2026-01-02T03:04:05.000Z"));
  });
  test("maps null / undefined / empty / invalid to 0 (no NaN — T13)", () => {
    expect(dateMs(null)).toBe(0);
    expect(dateMs(undefined)).toBe(0);
    expect(dateMs("")).toBe(0);
    expect(dateMs("not a date")).toBe(0);
  });
  test("comparator built on it never yields NaN for a null pinnedAt", () => {
    const cmp = dateMs(null) - dateMs("2026-01-01T00:00:00Z");
    expect(Number.isNaN(cmp)).toBe(false);
    expect(cmp).toBeLessThan(0); // null sorts as older (0)
  });
});

describe("highlightMatch", () => {
  test("wraps matches case-insensitively, preserving original case", () => {
    expect(highlightMatch("Hello World", "world")).toBe("Hello <mark>World</mark>");
  });
  test("escapes the (empty-query) text — only <mark> is unescaped output", () => {
    expect(highlightMatch("abc", "")).toBe("abc");
    expect(highlightMatch("<b>x</b>", "")).toBe("&lt;b&gt;x&lt;/b&gt;");
  });
  test("treats regex-special query chars literally", () => {
    expect(highlightMatch("a.b.c", ".")).toBe("a<mark>.</mark>b<mark>.</mark>c");
    expect(highlightMatch("price $5 now", "$5")).toBe("price <mark>$5</mark> now");
  });
  test("HTML in the title is escaped, not executed (T28 XSS guard)", () => {
    // A user-renamed chat title containing markup must not produce live HTML.
    expect(highlightMatch("<img src=x onerror=alert(1)>", "img"))
      .toBe("&lt;<mark>img</mark> src=x onerror=alert(1)&gt;");
    // Matching still works when the query itself contains HTML-significant chars.
    expect(highlightMatch('say "hi"', '"hi"')).toBe("say <mark>&quot;hi&quot;</mark>");
  });
});

describe("parseSuggestions", () => {
  test("parses `label | prompt` lines and trims", () => {
    expect(parseSuggestions("Foo | bar\n  Baz  |  qux  ")).toEqual([
      { label: "Foo", prompt: "bar" },
      { label: "Baz", prompt: "qux" },
    ]);
  });
  test("drops blank lines, lines without a pipe, and empty label/prompt", () => {
    expect(parseSuggestions("\nno pipe here\nlabel |\n| prompt only\nGood | one")).toEqual([
      { label: "Good", prompt: "one" },
    ]);
  });
});

describe("formatMessageTime", () => {
  test("renders a non-empty, year-bearing string for a valid timestamp", () => {
    const s = formatMessageTime("2026-05-30T12:00:00Z");
    expect(typeof s).toBe("string");
    expect(s.length).toBeGreaterThan(0);
    expect(s).toContain("2026");
  });
});

describe("buildConfidenceIndicator", () => {
  test("classifies High / Medium / Low at the 70 and 40 boundaries", () => {
    expect(buildConfidenceIndicator(70)).toContain("High");
    expect(buildConfidenceIndicator(70)).toContain("high");
    expect(buildConfidenceIndicator(69)).toContain("Medium");
    expect(buildConfidenceIndicator(40)).toContain("Medium");
    expect(buildConfidenceIndicator(39)).toContain("Low");
    expect(buildConfidenceIndicator(39)).toContain("low");
  });
  test("includes the numeric percentage", () => {
    expect(buildConfidenceIndicator(83)).toContain("(83%)");
  });
});

describe("citations", () => {
  test("buildSources numbers links by position, escapes them, and drops unsafe schemes", () => {
    const html = buildSources(["https://www.a.dev/docs/", "javascript:alert(1)", 'https://b.dev/"x'], "a [1] b [2] c [3]");
    expect(html).toContain('<li value="1"><a href="https://www.a.dev/docs/"');
    expect(html).toContain(">a.dev/docs</a>");
    expect(html).toContain('<li value="3">');
    expect(html).not.toContain("javascript:");
    expect(html).toContain("&quot;x");
    expect(buildSources([], "x [1]")).toBe("");
    expect(buildSources(undefined, "x [1]")).toBe("");
  });

  test("buildSources lists only pages cited in prose, keeping their numbers", () => {
    const s = ["https://a.dev/x", "https://b.dev/y", "https://c.dev/z"];
    const html = buildSources(s, "Yes [2].\n\n```js\nfoo[1]\n```\nand `bar[3]`");
    expect(html).toContain('<li value="2">');
    expect(html).not.toContain("a.dev");
    expect(html).not.toContain("c.dev");
    expect(buildSources(s, "No citations here.")).toBe("");
  });

  test("splitCitations only converts markers that match a source", () => {
    const s = ["https://a.dev", "https://b.dev"];
    expect(splitCitations("Use it [1][2]. Not [3] or [0].", s)).toEqual(["Use it ", 1, 2, ". Not ", "[3]", " or ", "[0]", "."]);
    expect(splitCitations("plain", s)).toEqual(["plain"]);
  });
});
