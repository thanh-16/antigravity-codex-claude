import dns from "node:dns/promises";
import net from "node:net";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

function stripBrackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const val = Number.parseInt(part, 10);
    if (val < 0 || val > 255) {
      return null;
    }
    nums.push(val);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0 && octets[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Parses any canonical or compressed IPv6 literal (including embedded dotted-quad IPv4)
 * into exactly 8 unsigned 16-bit groups. Returns null if malformed.
 */
export function parseIpv6Groups(rawIp: string): number[] | null {
  let ip = stripBrackets(rawIp.trim().toLowerCase());
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  if (!net.isIPv6(ip)) {
    return null;
  }

  // Convert trailing embedded IPv4 (e.g. ::ffff:169.254.169.254) into two 16-bit hex groups
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) {
      return null;
    }
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSide = (part: string): number[] | null => {
    if (part.length === 0) {
      return [];
    }
    const segs = part.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) {
        return null;
      }
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };

  const left = parseSide(doubleColonParts[0] ?? "");
  if (!left) {
    return null;
  }

  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(doubleColonParts[1] ?? "");
  if (!right) {
    return null;
  }

  const missingZeros = 8 - (left.length + right.length);
  if (missingZeros < 1) {
    return null;
  }

  return [...left, ...Array<number>(missingZeros).fill(0), ...right];
}

export function isLoopbackAddress(rawHost: string): boolean {
  const host = stripBrackets(rawHost.trim().toLowerCase());
  if (LOOPBACK_HOSTNAMES.has(host)) {
    return true;
  }
  const octets = parseIpv4Octets(host);
  if (octets && octets[0] === 127) {
    return true;
  }
  const groups = parseIpv6Groups(host);
  if (
    groups &&
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  ) {
    return true;
  }
  return false;
}

export function isBlockedNonPublicIp(rawIp: string): boolean {
  const ip = stripBrackets(rawIp.trim().toLowerCase());

  const ipv4 = parseIpv4Octets(ip);
  if (ipv4) {
    return isBlockedIpv4Octets(ipv4);
  }

  const g = parseIpv6Groups(ip);
  if (!g) {
    return false;
  }

  const allFirstSixZero =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  const embeddedTailV4: [number, number, number, number] = [
    (g[6]! >> 8) & 0xff,
    g[6]! & 0xff,
    (g[7]! >> 8) & 0xff,
    g[7]! & 0xff,
  ];

  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::a9fe:a9fe)
  if (allFirstSixZero) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    return isBlockedIpv4Octets(embeddedTailV4);
  }

  // ::ffff:0:0:0/96 (IPv4-translated IPv6)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0xffff &&
    g[5] === 0
  ) {
    return isBlockedIpv4Octets(embeddedTailV4);
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64 well-known / local-use)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    return true;
  }

  // 100::/64 (Discard-Only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }

  // 2001:db8::/32 (Documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 (6to4 tunneling can embed arbitrary private/metadata IPv4 in g[1..2])
  if (g[0] === 0x2002) {
    return true;
  }

  // fc00::/7 (Unique Local Addresses fc00..fdff)
  if ((g[0]! & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-Local) and fec0::/10 (Deprecated Site-Local)
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((g[0]! & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function validateProviderBaseUrlSync(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    throw new Error("Base URL không hợp lệ (rỗng hoặc quá 512 ký tự).");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Base URL '${rawUrl}' không đúng định dạng URL.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("Base URL không được chứa username/password nhúng sẵn.");
  }

  if (parsed.search || parsed.hash) {
    throw new Error("Base URL không được chứa query string hoặc fragment.");
  }

  const host = stripBrackets(parsed.hostname.toLowerCase());
  const isLoopback = isLoopbackAddress(host);

  if (parsed.protocol === "http:") {
    if (!isLoopback) {
      throw new Error(
        "Chỉ cho phép giao thức HTTP cho máy cục bộ (localhost / 127.0.0.1 / ::1 cho Ollama/LM Studio). Mọi endpoint từ xa bắt buộc dùng HTTPS."
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error("Base URL chỉ hỗ trợ giao thức https:// (hoặc http:// cho localhost).");
  }

  if (!isLoopback) {
    if (net.isIP(host) !== 0 && isBlockedNonPublicIp(host)) {
      throw new Error(
        `Từ chối kết nối SSRF tới địa chỉ nội bộ / cloud metadata: '${host}'.`
      );
    }
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
      throw new Error(`Hostname dạng số '${host}' không được phép.`);
    }
  }

  return parsed.toString().replace(/\/+$/, "");
}

export interface SafeResolvedEndpoint {
  normalizedBaseUrl: string;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  return await dns.lookup(hostname, { all: true });
};

/**
 * Resolves DNS once, validates EVERY returned IP against SSRF blocklists, and returns
 * a pinned IP + family to bind directly into http/https connect lookup (eliminates DNS rebinding TOCTOU).
 */
export async function resolveSafeRemoteEndpoint(
  baseUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<SafeResolvedEndpoint> {
  const normalizedBaseUrl = validateProviderBaseUrlSync(baseUrl);
  const parsed = new URL(normalizedBaseUrl);
  const host = stripBrackets(parsed.hostname.toLowerCase());

  if (isLoopbackAddress(host)) {
    const ipFamily = net.isIP(host);
    if (ipFamily === 4 || ipFamily === 6) {
      return {
        normalizedBaseUrl,
        pinnedAddress: host,
        pinnedFamily: ipFamily,
      };
    }
    return {
      normalizedBaseUrl,
      pinnedAddress: "127.0.0.1",
      pinnedFamily: 4,
    };
  }

  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedNonPublicIp(host)) {
      throw new Error(`Từ chối kết nối SSRF tới địa chỉ nội bộ: '${host}'.`);
    }
    return {
      normalizedBaseUrl,
      pinnedAddress: host,
      pinnedFamily: literalFamily,
    };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(host);
  } catch {
    throw new Error(`Không thể phân giải DNS cho máy chủ '${host}'.`);
  }

  if (records.length === 0) {
    throw new Error(`Không tìm thấy bản ghi IP hợp lệ cho máy chủ '${host}'.`);
  }

  for (const record of records) {
    if (isBlockedNonPublicIp(record.address)) {
      throw new Error(
        `Từ chối kết nối SSRF: tên miền '${host}' trỏ về địa chỉ nội bộ/riêng tư (${record.address}).`
      );
    }
  }

  const first = records[0]!;
  const family: 4 | 6 = first.family === 6 ? 6 : 4;
  return {
    normalizedBaseUrl,
    pinnedAddress: first.address,
    pinnedFamily: family,
  };
}
