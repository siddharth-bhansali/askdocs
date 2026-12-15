import { describe, expect, test } from "bun:test";
import { buildCitedContext, parseModelJson } from "../rag";

describe("parseModelJson", () => {
  test("accepts plain and fenced JSON, throws on anything else", () => {
    expect(parseModelJson('["a"]')).toEqual(["a"]);
    expect(parseModelJson('```json\n["a"]\n```')).toEqual(["a"]);
    expect(() => parseModelJson("sorry")).toThrow();
    expect(() => parseModelJson(null)).toThrow();
  });
});

describe("buildCitedContext", () => {
  test("numbers pages, reusing the number for chunks from the same page", () => {
    const r = buildCitedContext([
      { url: "https://a.dev", text: "one" },
      { url: "https://b.dev", text: "two" },
      { url: "https://a.dev", text: "three" },
      { url: null, text: "four" },
    ]);
    expect(r.sources).toEqual(["https://a.dev", "https://b.dev"]);
    expect(r.context).toBe("[1] https://a.dev\none\n\n[2] https://b.dev\ntwo\n\n[1] https://a.dev\nthree\n\nfour");
  });
});
