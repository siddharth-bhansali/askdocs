import { describe, expect, test, mock } from "bun:test";
import { log, formatLine, newRequestId, estimateCostUsd, logOpenAIUsage } from "../log";

describe("log: formatLine", () => {
  test("JSON mode emits a parseable record with level/msg/fields", () => {
    const line = formatLine("info", "hello", { a: 1, b: "x" }, false);
    const rec = JSON.parse(line);
    expect(rec.level).toBe("info");
    expect(rec.msg).toBe("hello");
    expect(rec.a).toBe(1);
    expect(rec.b).toBe("x");
    expect(typeof rec.time).toBe("string");
  });

  test("pretty mode emits a human line with key=value fields", () => {
    const line = formatLine("warn", "careful", { n: 3, s: "y" }, true);
    expect(line).toContain("WARN");
    expect(line).toContain("careful");
    expect(line).toContain("n=3");
    expect(line).toContain('s=y');
  });

  test("pretty mode with no fields omits the trailing space block", () => {
    expect(formatLine("error", "boom", undefined, true)).toBe("ERROR boom");
  });
});

describe("log: levels route to the right stream", () => {
  test("info/debug -> stdout, warn/error -> stderr", () => {
    const out = mock(() => {});
    const err = mock(() => {});
    const origLog = console.log;
    const origErr = console.error;
    console.log = out;
    console.error = err;
    try {
      log.info("i");
      log.warn("w");
      log.error("e");
      log.debug("d"); // below default level -> suppressed
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    expect(out).toHaveBeenCalledTimes(1); // info only (debug suppressed)
    expect(err).toHaveBeenCalledTimes(2); // warn + error
  });
});

describe("log: cost estimation", () => {
  test("known model computes input+output cost", () => {
    // gpt-4o-mini: $0.15/1M in, $0.60/1M out
    expect(estimateCostUsd("gpt-4o-mini", 1_000_000, 1_000_000)).toBeCloseTo(0.75, 6);
  });

  test("embedding model uses input price only", () => {
    expect(estimateCostUsd("text-embedding-3-small", 1_000_000)).toBeCloseTo(0.02, 6);
  });

  test("unknown model returns null instead of a fabricated number", () => {
    expect(estimateCostUsd("gpt-5.5", 1000, 1000)).toBeNull();
  });
});

describe("log: helpers", () => {
  test("newRequestId is short and unique-ish", () => {
    const a = newRequestId();
    const b = newRequestId();
    expect(a).toHaveLength(8);
    expect(a).not.toBe(b);
  });

  test("logOpenAIUsage tolerates missing usage (test fakes / no include_usage)", () => {
    const out = mock(() => {});
    const origLog = console.log;
    console.log = out;
    try {
      logOpenAIUsage("chat", "gpt-4o-mini", undefined, { reqId: "abc" });
      logOpenAIUsage("chat", "gpt-4o-mini", { prompt_tokens: 10, completion_tokens: 5 });
    } finally {
      console.log = origLog;
    }
    expect(out).toHaveBeenCalledTimes(2);
    const second = JSON.parse(out.mock.calls[1][0]);
    expect(second.total_tokens).toBe(15);
    expect(second.cost_usd).not.toBeNull();
  });
});
