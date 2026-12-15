// ssrf.ts — SSRF guard for admin-ingested URLs (T3/T39). Blocks loopback, private, link-local
// (incl. cloud metadata 169.254.169.254), CGNAT and unique-local addresses, and resolves the
// host first so a public name pointing at an internal IP is still rejected.
import { lookup } from "node:dns/promises";

export function isBlockedIp(ip: string): boolean {
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = +v4[1], b = +v4[2];
    if (a === 0 || a === 10 || a === 127) return true;          // this-host / private / loopback
    if (a === 169 && b === 254) return true;                    // link-local incl. 169.254.169.254 cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;           // private
    if (a === 192 && b === 168) return true;                    // private
    if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT
    return false;
  }
  const v6 = ip.toLowerCase();
  if (v6 === "::1" || v6 === "::") return true;                 // loopback / unspecified
  if (v6.startsWith("fe80")) return true;                       // link-local
  if (v6.startsWith("fc") || v6.startsWith("fd")) return true;  // unique-local
  if (v6.startsWith("::ffff:")) {                                // IPv4-mapped
    const mapped = v6.slice(7);
    // new URL() rewrites ::ffff:127.0.0.1 to its hex form ::ffff:7f00:1 — decode that too.
    const hex = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hex) return isBlockedIp(mapped);
    const hi = parseInt(hex[1]!, 16), lo = parseInt(hex[2]!, 16);
    return isBlockedIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

// Returns an error reason if a URL is unsafe to ingest (SSRF), else null.
export async function unsafeIngestUrl(raw: string): Promise<string | null> {
  let u: URL;
  try { u = new URL(raw); } catch { return "invalid URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "only http(s) URLs are allowed";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "localhost is blocked";
  if (isBlockedIp(host)) return `blocked address ${host}`;
  try {
    const addrs = await lookup(host, { all: true });
    for (const a of addrs) if (isBlockedIp(a.address)) return `host resolves to a blocked address (${a.address})`;
  } catch { return "could not resolve host"; }
  return null;
}

// Per-crawl guard for every request the browser makes (redirect hops and subresources included),
// not just the URLs an admin submitted. Safe hosts are remembered so a page's many requests don't
// each trigger a DNS lookup. Note: Chrome resolves DNS itself, so this can't fully stop a host
// that changes its DNS answer between our lookup and Chrome's; that needs network-level egress rules.
export function createRequestGuard(check = unsafeIngestUrl): (url: string) => Promise<string | null> {
  const safeHosts = new Set<string>();
  return async (raw) => {
    let u: URL;
    try { u = new URL(raw); } catch { return "invalid URL"; }
    if (u.protocol === "data:" || u.protocol === "blob:") return null; // inline content, no network
    const key = `${u.protocol}//${u.hostname}`;
    if (safeHosts.has(key)) return null;
    const reason = await check(raw);
    if (!reason) safeHosts.add(key);
    return reason;
  };
}
