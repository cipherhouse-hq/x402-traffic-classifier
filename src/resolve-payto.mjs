// Reads the payTo from a paid endpoint's HTTP 402 reply. One GET, nothing is paid or signed.
// The URL comes from a visitor, so only public https hosts are fetched and redirects are not followed.
// DNS rebinding: the DoH check below runs before fetch() resolves again, so on its own it could be
// raced. The connection itself is guarded by Cloudflare's edge, which refuses hostnames that resolve
// to private, loopback, link-local or internal ranges. Outside Cloudflare this would need IP pinning.
const TIMEOUT_MS = 8000;
const MAX_BYTES = 64 * 1024;
const BASE_NETWORKS = new Set(["base", "eip155:8453"]);
const PRIVATE_SUFFIX = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|home\.arpa|onion)$/;
const DOH = "https://cloudflare-dns.com/dns-query";

export class ResolveError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

const refused = () => new ResolveError("Use an https:// URL on the public internet.", 400);

export function parseEndpointUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw refused();
  }
  const host = url.hostname.replace(/\.$/, "");
  // URL normalizes every IPv4 spelling (hex, octal, integer) to dotted decimal.
  const isIp = host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.href.length > 2048 ||
      isIp || !host.includes(".") || PRIVATE_SUFFIX.test(host)) throw refused();
  url.hash = "";
  return url;
}

export function isPublicIp(ip) {
  if (ip.includes(":")) {
    // Global unicast only, minus the ranges that carry an IPv4 address inside or are documentation.
    const [first, second = ""] = ip.toLowerCase().split(":");
    const head = parseInt(first, 16);
    if (!(head >= 0x2000 && head <= 0x3fff) || head === 0x2002) return false;
    return !(head === 0x2001 && (parseInt(second || "0", 16) < 0x200 || second === "db8"));
  }
  const [a, b, c] = ip.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}

async function assertPublicHost(host, fetchImpl, signal) {
  const answers = await Promise.all(["A", "AAAA"].map(async (type) => {
    const resp = await fetchImpl(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`,
      { headers: { Accept: "application/dns-json" }, signal });
    if (!resp.ok) throw new ResolveError("Could not look up that host. Try again.", 502);
    const body = await resp.json();
    return (body.Answer || []).filter((r) => r.type === 1 || r.type === 28).map((r) => r.data);
  }));
  const ips = answers.flat();
  if (!ips.length) throw new ResolveError("That host name does not resolve.");
  if (!ips.every(isPublicIp)) throw refused();
}

async function readCapped(resp) {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return "";
    }
    text += decoder.decode(value, { stream: true });
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// x402 v2 sends the terms base64 in PAYMENT-REQUIRED; v1 sends them as the JSON body.
export function pickBasePayTo(header, bodyText) {
  let decoded = null;
  if (header) {
    try {
      decoded = parseJson(atob(header));
    } catch {
      // Not base64: fall back to the body.
    }
  }
  const terms = [decoded, parseJson(bodyText)].find((t) => Array.isArray(t?.accepts));
  if (!terms) throw new ResolveError("It answered 402, but without x402 payment terms.");
  const onBase = terms.accepts.filter((a) =>
    BASE_NETWORKS.has(a?.network) && /^0x[a-fA-F0-9]{40}$/.test(a?.payTo));
  const pick = onBase.find((a) => a.scheme === "exact") || onBase[0];
  if (!pick) throw new ResolveError("Its 402 reply has no payTo on Base mainnet. This lookup covers Base only.");
  return pick.payTo.toLowerCase();
}

export async function resolvePayTo(raw, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = parseEndpointUrl(raw);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    await assertPublicHost(url.hostname.replace(/\.$/, ""), fetchImpl, signal);
    const resp = await fetchImpl(url.href, {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal,
    });
    if (resp.status !== 402) {
      await resp.body?.cancel();
      if (resp.status >= 300 && resp.status < 400) throw new ResolveError("That URL redirects. Paste the final URL.");
      const next = resp.status === 405 || resp.status === 501
        ? "If it only takes POST, paste your payTo."
        : "Paste the paid URL itself, or your payTo.";
      throw new ResolveError(`That URL answered ${resp.status} to a GET, not 402. ${next}`);
    }
    const payTo = pickBasePayTo(resp.headers.get("payment-required"), await readCapped(resp));
    return { payTo, host: url.hostname };
  } catch (err) {
    if (err instanceof ResolveError) throw err;
    throw new ResolveError("Could not reach that URL within 8 seconds.", 502);
  }
}
