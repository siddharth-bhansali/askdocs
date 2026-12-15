import { describe, expect, test } from "bun:test";
import { createRequestGuard, isBlockedIp, unsafeIngestUrl } from "../ssrf";

describe("ssrf: isBlockedIp", () => {
  test("blocks IPv4 loopback / private / link-local / CGNAT", () => {
    expect(isBlockedIp("127.0.0.1")).toBe(true);   // loopback
    expect(isBlockedIp("0.0.0.0")).toBe(true);      // this-host
    expect(isBlockedIp("10.1.2.3")).toBe(true);     // private
    expect(isBlockedIp("172.16.0.1")).toBe(true);   // private (lower bound)
    expect(isBlockedIp("172.31.255.1")).toBe(true); // private (upper bound)
    expect(isBlockedIp("192.168.1.1")).toBe(true);  // private
    expect(isBlockedIp("169.254.169.254")).toBe(true); // cloud metadata
    expect(isBlockedIp("100.64.0.1")).toBe(true);   // CGNAT
  });

  test("allows public IPv4", () => {
    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("172.15.0.1")).toBe(false);  // just outside private range
    expect(isBlockedIp("172.32.0.1")).toBe(false);  // just outside private range
    expect(isBlockedIp("100.63.0.1")).toBe(false);  // just outside CGNAT
    expect(isBlockedIp("1.2.3.4")).toBe(false);
  });

  test("blocks IPv6 loopback / link-local / unique-local and IPv4-mapped", () => {
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("::")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("fd12::1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true); // IPv4-mapped loopback
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);    // same, in the hex form URL parsing yields
    expect(isBlockedIp("::ffff:808:808")).toBe(false);  // IPv4-mapped 8.8.8.8
    expect(isBlockedIp("2001:4860:4860::8888")).toBe(false); // public IPv6
  });
});

describe("ssrf: unsafeIngestUrl", () => {
  test("rejects invalid URLs and non-http(s) protocols", async () => {
    expect(await unsafeIngestUrl("not a url")).toBe("invalid URL");
    expect(await unsafeIngestUrl("ftp://example.com")).toBe("only http(s) URLs are allowed");
    expect(await unsafeIngestUrl("file:///etc/passwd")).toBe("only http(s) URLs are allowed");
  });

  test("blocks localhost and literal internal addresses", async () => {
    expect(await unsafeIngestUrl("http://localhost/x")).toBe("localhost is blocked");
    expect(await unsafeIngestUrl("http://app.localhost/x")).toBe("localhost is blocked");
    expect(await unsafeIngestUrl("http://127.0.0.1/x")).toContain("blocked address");
    expect(await unsafeIngestUrl("http://169.254.169.254/latest/meta-data")).toContain("blocked address");
  });

  test("blocks IPv4-mapped IPv6 literals", async () => {
    expect(await unsafeIngestUrl("http://[::ffff:169.254.169.254]/")).toContain("blocked address");
  });

  test("rejects a host that fails to resolve", async () => {
    // `.invalid` is reserved (RFC 6761) and never resolves — exercises the lookup/catch path.
    expect(await unsafeIngestUrl("http://nonexistent-host-xyz.invalid/")).toBe("could not resolve host");
  });
});

describe("ssrf: createRequestGuard", () => {
  test("checks each host once when safe, always re-checks unsafe ones, and allows inline data", async () => {
    const checked: string[] = [];
    const guard = createRequestGuard(async (u) => { checked.push(u); return u.includes("bad") ? "nope" : null; });
    expect(await guard("https://good.test/a")).toBeNull();
    expect(await guard("https://good.test/b")).toBeNull();
    expect(await guard("https://bad.test/")).toBe("nope");
    expect(await guard("https://bad.test/")).toBe("nope");
    expect(await guard("data:text/plain,hi")).toBeNull();
    expect(checked).toEqual(["https://good.test/a", "https://bad.test/", "https://bad.test/"]);
  });
});
