import { afterEach, describe, expect, test } from "bun:test";
import { clientKey } from "../request";
import { parseAskBody } from "../routes/ask";

const socket = { requestIP: () => ({ address: "9.9.9.9" }) };
const withXff = (xff?: string) => new Request("http://x/", { headers: xff ? { "x-forwarded-for": xff } : {} });

describe("clientKey", () => {
  const original = process.env.TRUST_PROXY_HOPS;
  afterEach(() => {
    if (original === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = original;
  });

  test("ignores X-Forwarded-For unless a proxy is configured", () => {
    delete process.env.TRUST_PROXY_HOPS;
    expect(clientKey(withXff("1.1.1.1"), socket)).toBe("9.9.9.9");
  });
  test("behind a proxy, uses the entry the proxy appended, not a forged one", () => {
    process.env.TRUST_PROXY_HOPS = "1";
    expect(clientKey(withXff("6.6.6.6, 1.1.1.1"), socket)).toBe("1.1.1.1");
    expect(clientKey(withXff(), socket)).toBe("9.9.9.9");
    process.env.TRUST_PROXY_HOPS = "2";
    expect(clientKey(withXff("6.6.6.6, 1.1.1.1, 2.2.2.2"), socket)).toBe("1.1.1.1");
  });
});

describe("parseAskBody", () => {
  test("drops the oldest turns of a very long conversation but keeps the question", () => {
    const turn = (role: string, c: string, n: number) => ({ role, content: c.repeat(n) });
    const r = parseAskBody({ messages: [turn("user", "a", 10), turn("assistant", "b", 119_999), turn("user", "c", 1)] });
    if ("error" in r) throw new Error(r.error);
    expect(r.messages.map((m) => m.content[0])).toEqual(["b", "c"]);
  });
});
