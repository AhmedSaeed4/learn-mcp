/**
 * SSRF guards for webhook callback URLs (Events extension).
 *
 * Applied at subscribe time (inside URL validation) and again at delivery
 * time, to both the verification handshake and real deliveries — a DNS answer
 * can change between the two, so neither check alone is enough. Rules:
 * https only, no embedded credentials, port 443 only (v1), no local/private/
 * loopback/link-local/reserved/documentation IP literals in either family,
 * no `localhost`/`*.local`/`*.internal`-style hostnames, and hostname check
 * promises via the injectable DNS resolver (fail closed on any non-public
 * answer or lookup failure).
 *
 * Residual risk (documented for Step 16): in Workers we cannot pin the TCP
 * connection to a validated IP the way a Node client could, so a DNS
 * rebinding race between the DoH pre-check and `fetch` remains theoretically
 * possible. The redirect ban and literal-hostname checks keep the practical
 * surface to that race only.
 */

/** Resolves a hostname to IP literal strings. Injectable so tests stay offline. */
export type DnsResolver = (hostname: string) => Promise<string[]>;

export type WebhookUrlRejection =
  | "invalid_url"
  | "not_https"
  | "credentials_in_url"
  | "port_not_allowed"
  | "hostname_blocked"
  | "non_public_ip"
  | "dns_lookup_failed";

export type WebhookUrlValidation =
  | { ok: true; url: URL; hostname: string }
  | { ok: false; reason: WebhookUrlRejection; message: string };

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".home",
  ".lan",
  ".corp",
  ".private",
  ".localdomain",
] as const;

const BLOCKED_HOSTNAMES = new Set(["localhost", "localdomain"]);

/** Parses a dotted-quad IPv4 literal into its four octets, or null. */
export function parseIpv4(value: string): [number, number, number, number] | null {
  const parts = value.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet > 255) {
      return null;
    }
    octets.push(octet);
  }
  return octets as [number, number, number, number];
}

/** Parses an IPv6 literal (with `::` compression and embedded IPv4) into 8 hextets, or null. */
export function parseIpv6(value: string): number[] | null {
  const input = value.trim().toLowerCase();
  if (!input.includes(":")) {
    return null;
  }
  const halves = input.split("::");
  if (halves.length > 2) {
    return null;
  }
  const parseSide = (side: string): number[] | null => {
    if (side === "") {
      return [];
    }
    const pieces = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (piece.includes(".")) {
        // Embedded IPv4 counts as the final two hextets and must be last.
        if (i !== pieces.length - 1) {
          return null;
        }
        const v4 = parseIpv4(piece);
        if (!v4) {
          return null;
        }
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) {
          return null;
        }
        groups.push(Number.parseInt(piece, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0] ?? "");
  if (left === null) {
    return null;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1] ?? "");
  if (right === null) {
    return null;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 1) {
    return null;
  }
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function ipv4OctetsArePublic(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8 "this host"
  if (a === 10) return false; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT/shared
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local (incl. cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 deprecated 6to4 relay
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved (incl. broadcast)
  return true;
}

function ipv6HextetsArePublic(hextets: number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0] = hextets;
  const embeddedIpv4 = (offset: number): [number, number, number, number] => [
    (hextets[offset]! >> 8) & 0xff,
    hextets[offset]! & 0xff,
    (hextets[offset + 1]! >> 8) & 0xff,
    hextets[offset + 1]! & 0xff,
  ];
  // IPv4-mapped (::ffff:a.b.c.d): judge the embedded address.
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return ipv4OctetsArePublic(embeddedIpv4(6));
  }
  // IPv4-compatible (::a.b.c.d, deprecated): judge the embedded address too.
  // Covers :: (0.0.0.0) and ::1 (0.0.0.1), both non-public.
  if (hextets.slice(0, 6).every((h) => h === 0)) {
    return ipv4OctetsArePublic(embeddedIpv4(6));
  }
  // NAT64 well-known prefix 64:ff9b::/96: judge the embedded IPv4 too.
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0) {
    return ipv4OctetsArePublic(embeddedIpv4(6));
  }
  // 6to4 (2002:a.b.c.d::/48) tunnels an IPv4 address in hextets 1-2: judge it
  // so 2002:7f00:1:: (127.0.0.1) or 2002:c0a8:1:: (192.168.0.1) are rejected.
  if (h0 === 0x2002) {
    return ipv4OctetsArePublic(embeddedIpv4(1));
  }
  if ((h0 & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((h0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((h0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return false; // 100::/64 discard
  if (h0 === 0x2001 && h1 === 0xdb8) return false; // 2001:db8::/32 documentation
  return true;
}

/** True when the IP literal is a globally routable public address. Unparseable input is not public. */
export function isPublicIp(value: string): boolean {
  const cleaned = value.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (cleaned.includes(":")) {
    const hextets = parseIpv6(cleaned);
    return hextets !== null && ipv6HextetsArePublic(hextets);
  }
  const octets = parseIpv4(cleaned);
  return octets !== null && ipv4OctetsArePublic(octets);
}

function isIpLiteralHost(hostname: string): boolean {
  return parseIpv4(hostname) !== null || parseIpv6(hostname) !== null;
}

function hostnameIsBlocked(hostname: string): boolean {
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return true;
  }
  // A public callback needs a fully-qualified name; bare labels ("metadata",
  // "router") only ever resolve inside someone's network.
  if (!hostname.includes(".")) {
    return true;
  }
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) =>
    hostname.endsWith(suffix),
  );
}

/**
 * Production DNS resolver: DNS-over-HTTPS (Cloudflare) A+AAAA lookup.
 * Only A (type 1) and AAAA (type 28) answers are returned: a CNAME chain is
 * followed by the resolver itself and its CNAME records are not addresses.
 * An answer set with no A/AAAA record comes back empty, which callers treat
 * as a failed lookup (fail closed). Tests inject their own resolver so
 * nothing touches the network.
 */
export const dohDnsResolver: DnsResolver = async (hostname) => {
  const addresses: string[] = [];
  for (const lookup of [
    { type: "A", recordType: 1 },
    { type: "AAAA", recordType: 28 },
  ] as const) {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${lookup.type}`;
    const response = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      throw new Error(`DNS-over-HTTPS lookup failed (${response.status}).`);
    }
    const body = (await response.json()) as {
      Answer?: Array<{ type?: number; data?: string }>;
    };
    for (const answer of body.Answer ?? []) {
      if (answer.type !== lookup.recordType) {
        continue; // Ignore CNAME and any other non-address records.
      }
      if (typeof answer.data === "string" && answer.data.trim() !== "") {
        addresses.push(answer.data.trim());
      }
    }
  }
  return addresses;
};

/**
 * Synchronous syntax/host checks (everything except DNS resolution):
 * https only, no credentials, port 443 only, IP-literal range checks, and
 * blocked local/private hostnames. Used by `validateWebhookUrl` and by
 * unsubscribe, which is cleanup and must not depend on live DNS.
 */
export function checkWebhookUrlSyntax(
  rawUrl: string,
): WebhookUrlValidation {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url", message: "Callback URL is not a valid URL." };
  }
  if (url.protocol !== "https:") {
    return {
      ok: false,
      reason: "not_https",
      message: "Callback URL must use https.",
    };
  }
  if (url.username !== "" || url.password !== "") {
    return {
      ok: false,
      reason: "credentials_in_url",
      message: "Callback URL must not contain credentials.",
    };
  }
  if (url.port !== "" && url.port !== "443") {
    return {
      ok: false,
      reason: "port_not_allowed",
      message: "Callback URL must use port 443.",
    };
  }

  const hostname = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (hostname === "") {
    return { ok: false, reason: "invalid_url", message: "Callback URL has no host." };
  }

  if (isIpLiteralHost(hostname)) {
    if (!isPublicIp(hostname)) {
      return {
        ok: false,
        reason: "non_public_ip",
        message: "Callback URL host is a non-public IP address.",
      };
    }
    return { ok: true, url, hostname };
  }

  if (hostnameIsBlocked(hostname)) {
    return {
      ok: false,
      reason: "hostname_blocked",
      message: "Callback URL host is a local or non-public hostname.",
    };
  }
  return { ok: true, url, hostname };
}

/**
 * Validates a webhook callback URL before any request is made to it.
 * Fail closed: DNS errors and non-public answers are rejections, never passes.
 */
export async function validateWebhookUrl(
  rawUrl: string,
  options?: { resolveDns?: DnsResolver },
): Promise<WebhookUrlValidation> {
  const syntax = checkWebhookUrlSyntax(rawUrl);
  if (!syntax.ok) {
    return syntax;
  }
  const { url, hostname } = syntax;
  if (isIpLiteralHost(hostname)) {
    return { ok: true, url, hostname };
  }

  const resolveDns = options?.resolveDns ?? dohDnsResolver;
  let addresses: string[];
  try {
    addresses = await resolveDns(hostname);
  } catch {
    return {
      ok: false,
      reason: "dns_lookup_failed",
      message: "Could not resolve the callback host.",
    };
  }
  if (addresses.length === 0) {
    return {
      ok: false,
      reason: "dns_lookup_failed",
      message: "Callback host did not resolve to any address.",
    };
  }
  if (!addresses.every((address) => isPublicIp(address))) {
    return {
      ok: false,
      reason: "non_public_ip",
      message: "Callback host resolves to a non-public IP address.",
    };
  }
  return { ok: true, url, hostname };
}
