/**
 * SSRF guard for model-supplied URLs (DESIGN.md §5.2; review finding H2).
 * Zero-dependency: Node built-ins only.
 *
 * `web_fetch` is the one web entry point whose URL comes from the model, so a
 * hostile page, README or search snippet can steer it. The blast radius in this
 * ecosystem is not "some internal website": llama-swap answers on
 * 127.0.0.1:8080 and takes state-changing POSTs (/load, /unload, /terminate),
 * and the embed sidecar listens on 127.0.0.1:8082 — a blind fetch is therefore a
 * control-plane primitive. Default answer: refuse anything not public.
 *
 * Checks, in order: http(s) only → no URL userinfo (host/credential smuggling) →
 * hostname not an internal name → literal address or DNS answer outside loopback /
 * RFC1918 / CGNAT / link-local (incl. 169.254.169.254) / ULA / multicast /
 * reserved space, including private addresses tunneled through 6to4 and NAT64.
 *
 * Residual risk, stated plainly rather than papered over: DNS is validated here
 * and resolved again by `fetch`, so a hostile zone with a 0-second TTL can
 * rebind between the two (TOCTOU). Closing it fully needs connect-time IP pinning
 * through a custom undici connector, which means reaching past Node's global
 * fetch — deliberately not done. The redirect chain is still revalidated per hop,
 * so the easy "302 to metadata" version is closed.
 *
 * This guard covers model-supplied URLs only. `web_search` provider endpoints
 * (SerpAPI/Brave/DDG, or an operator-configured SearXNG base URL) are operator
 * config, not model input, and stay unguarded.
 *
 * Escape hatch: PI_WEB_ALLOW_PRIVATE=1, for self-hosted docs on a LAN. It is
 * never the default and never implied by any other setting.
 */
import { promises as dns } from "node:dns";

/** Hard ceiling on a downloaded body, before extraction (review H2). */
export const MAX_FETCH_BYTES = 2_000_000;

/** Redirect hops to follow while revalidating each target. */
export const MAX_REDIRECTS = 5;

/** Env opt-in for fetching non-public addresses (self-hosted docs). */
export const ALLOW_PRIVATE_ENV = "PI_WEB_ALLOW_PRIVATE";

/** Names that only ever mean "internal". Trailing root dots are stripped first. */
const DENIED_NAMES = new Set([
	"localhost",
	"metadata",
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
]);

/** Internal-only suffixes, incl. mDNS/NetBIOS-ish and cloud private DNS zones. */
const DENIED_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".internaldomain.com",
	".home.arpa",
	".localdomain",
	".corp",
	".lan",
];

/** Env truthy test: "1" | "true" | "yes" | "on" (case-insensitive). */
export function envAllowsPrivate(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = (env[ALLOW_PRIVATE_ENV] ?? "").trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** Dotted-quad → four octets, or null when not a plain IPv4 literal. */
export function parseIpv4(host: string): number[] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (n > 255) return null;
		octets.push(n);
	}
	return octets;
}

/**
 * IPv6 literal → eight 16-bit groups, or null when not an IPv6 literal.
 * Handles `::` compression, an embedded trailing IPv4, and a `%zone` suffix.
 * Node's URL parser has already lowercased and bracketed the literal.
 */
export function parseIpv6(host: string): number[] | null {
	const bare = host.replace(/^\[/, "").replace(/\]/, "").split("%")[0];
	if (!bare.includes(":")) return null;

 const [head, tail, extra] = bare.split("::");
	if (extra !== undefined) return null; // more than one `::`

	const groupsOf = (text: string): number[] | null => {
		if (text === "") return [];
		const out: number[] = [];
		for (const g of text.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
			out.push(parseInt(g, 16));
		}
		return out;
	};

	// A trailing IPv4 (`::ffff:127.0.0.1`) becomes two groups.
	const withEmbeddedV4 = (groups: number[], text: string): number[] | null => {
		const last = groups[groups.length - 1];
		if (last === undefined) return groups;
		const head2 = text.lastIndexOf(":");
		if (head2 === -1) return groups;
		const maybeV4 = parseIpv4(text.slice(head2 + 1));
		if (!maybeV4) return groups;
		return [...groups.slice(0, -1), (maybeV4[0] << 8) | maybeV4[1], (maybeV4[2] << 8) | maybeV4[3]];
	};

	if (tail === undefined) {
		const groups = groupsOf(bare);
		return groups && groups.length === 8 ? groups : null;
	}

	const left = withEmbeddedV4(groupsOf(head ?? "") ?? [], head ?? "");
	const right = groupsOf(tail);
	if (left === null || right === null) return null;
	if (left.length + right.length > 7) return null; // `::` must stand for ≥1 group
	const fill = new Array(8 - left.length - right.length).fill(0);
	return [...left, ...fill, ...right];
}

/** Why this IPv4 address must not be fetched, or null when it is public. */
function blockedV4Reason(o: number[]): string | null {
	const [a, b] = o;
	if (a === 0) return "this-network (0.0.0.0/8)";
	if (a === 10) return "private (RFC1918 10/8)";
	if (a === 100 && b >= 64 && b <= 127) return "CGNAT (100.64/10)";
	if (a === 127) return "loopback";
	if (a === 169 && b === 254) return "link-local, incl. cloud metadata (169.254/16)";
	if (a === 172 && b >= 16 && b <= 31) return "private (RFC1918 172.16/12)";
	if (a === 192 && b === 0 && o[2] === 0) return "IETF protocol assignments (192.0.0/24)";
	if (a === 192 && b === 0 && o[2] === 2) return "documentation (192.0.2/24)";
	if (a === 192 && b === 168) return "private (RFC1918 192.168/16)";
	if (a === 198 && (b === 18 || b === 19)) return "benchmarking (198.18/15)";
	if (a === 198 && b === 51 && o[2] === 100) return "documentation (198.51.100/24)";
	if (a === 203 && b === 0 && o[2] === 113) return "documentation (203.0.113/24)";
	if (a >= 224 && a <= 239) return "multicast (224/4)";
	if (a >= 240) return "reserved (240/4, incl. 255.255.255.255)";
	return null;
}

/** IPv4 hidden inside a v6 transition mechanism (6to4 / NAT64 / mapped). */
function embeddedV4Of(g: number[]): number[] | null {
	const lo = g[6], hi = g[7];
	if (lo === undefined || hi === undefined) return null;
	return [(lo >> 8) & 0xff, lo & 0xff, (hi >> 8) & 0xff, hi & 0xff];
}

/** Why this IPv6 address must not be fetched, or null when it is public. */
function blockedV6Reason(g: number[]): string | null {
	if (g.every((x) => x === 0)) return "unspecified (::)";
	if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1)
		return "loopback (::1)";
	if ((g[0] & 0xfe00) === 0xfc00) return "unique local (fc00::/7)";
	if ((g[0] & 0xffc0) === 0xfe80) return "link-local (fe80::/10)";
	if ((g[0] & 0xff00) === 0xff00) return "multicast (ff00::/8)";

	const isZeroBlock = g.slice(0, 5).every((x) => x === 0);
	if (isZeroBlock && g[5] === 0xffff) {
		const v4 = embeddedV4Of(g);
		if (v4) {
			const why = blockedV4Reason(v4);
			if (why) return `IPv4-mapped to ${v4.join(".")}: ${why}`;
		}
		return null; // ::ffff:<public> is still routable-but-pointless; allow
	}
	if (isZeroBlock) {
		const v4 = embeddedV4Of(g); // IPv4-compatible ::<v4> — deprecated, and a bypass if allowed
		if (v4) {
			const why = blockedV4Reason(v4);
			return why ? `IPv4-compatible to ${v4.join(".")}: ${why}` : "IPv4-compatible (::/96, deprecated)";
		}
	}
	if (g[0] === 0x2002) {
		// 6to4: the v4 destination is carried in groups 1–2, so it can name a private host.
		const v4 = [(g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff];
		const why = blockedV4Reason(v4);
		if (why) return `6to4 to ${v4.join(".")}: ${why}`;
		return "6to4 (2002::/16, deprecated relay path)";
	}
	if (g[0] === 0x0064 && g[1] === 0xff9b) {
		const v4 = embeddedV4Of(g); // well-known NAT64 (64:ff9b::/96)
		if (v4) {
			const why = blockedV4Reason(v4);
			if (why) return `NAT64 to ${v4.join(".")}: ${why}`;
		}
	}
	return null;
}

/** True when `ip` (v4 or v6 literal) is non-public. Exported for tests. */
export function isPrivateAddress(ip: string): boolean {
	const v4 = parseIpv4(ip);
	if (v4) return blockedV4Reason(v4) !== null;
	const v6 = parseIpv6(ip);
	if (v6) return blockedV6Reason(v6) !== null;
	return false;
}

/**
 * Why this hostname is refused without even resolving it, or null when the name
 * itself is fine. Literal IPs are classified directly; Node's URL parser has
 * already folded the tricks (`2130706433`, `0x7f.1`, `0177.0.0.1` → 127.0.0.1).
 */
export function blockedHostReason(host: string): string | null {
	const h = host.toLowerCase().replace(/\.+$/, "");
	if (!h) return "empty hostname";
	if (DENIED_NAMES.has(h)) return "internal service name";
	for (const suffix of DENIED_SUFFIXES) {
		if (h === suffix.slice(1) || h.endsWith(suffix)) return `internal domain (${suffix})`;
	}

	const v4 = parseIpv4(h);
	if (v4) return blockedV4Reason(v4);
	const v6 = parseIpv6(h);
	if (v6) return blockedV6Reason(v6);

	// Unqualified names go through local search domains / NetBIOS → never public.
	if (!h.includes(".") && !h.includes(":")) return "single-label host (local resolver, not public DNS)";
	return null;
}

/** `http://[::1]:8080/x` → hostname `::1`; brackets are not part of the address. */
function hostnameOf(url: URL): string {
	return url.hostname.replace(/^\[|\]$/g, "");
}

/**
 * Validate a model-supplied URL and return the parsed target. Throws with a
 * reason an agent can act on (including the opt-in name, so a blocked-but-legit
 * local fetch is one env var away rather than a code edit).
 */
export async function assertPublicHttpUrl(raw: string, opts: { allowPrivate?: boolean } = {}): Promise<URL> {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`invalid URL format — '${raw}'.`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`only http/https URLs are supported (got ${url.protocol}).`);
	}
	// `http://user:pw@host/` smuggles both a credential and a different authority.
	if (url.username || url.password) {
		throw new Error("URL must not carry credentials (user:pass in the URL) — pass them in a header instead.");
	}

	const host = hostnameOf(url);
	if (opts.allowPrivate) return url; // operator opted out; protocol + userinfo checks still apply

	const nameReason = blockedHostReason(host);
	if (nameReason) throw new Error(`refused: ${host} — ${nameReason}. Set ${ALLOW_PRIVATE_ENV}=1 to allow internal addresses.`);

	// Names resolve to addresses; a public-looking name may still point inward.
	let answers: { address: string; family: number }[];
	try {
		answers = await dns.lookup(host, { all: true, verbatim: true });
	} catch (e: any) {
		throw new Error(`could not resolve ${host} (${e?.code ?? e?.name ?? "lookup failed"}).`);
	}
	if (answers.length === 0) throw new Error(`could not resolve ${host} (no records).`);

	for (const a of answers) {
		const why = a.family === 4 ? blockedV4Reason(parseIpv4(a.address) ?? []) : blockedV6Reason(parseIpv6(a.address) ?? []);
		if (why) {
			throw new Error(
				`refused: ${host} resolves to ${a.address} — ${why}. Set ${ALLOW_PRIVATE_ENV}=1 to allow internal addresses.`,
			);
		}
	}
	return url;
}
