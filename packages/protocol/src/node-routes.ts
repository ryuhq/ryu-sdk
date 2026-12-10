// @ryuhq/protocol - the routes of one Core node.
//
// A computer is often reachable at more than one address: its Wi-Fi address at
// home, its private network (tailnet) name or address wherever that network
// reaches, and sometimes a public URL. A `ryu://nodes/connect` link may name
// each of them with a repeated `url` (`deep-link-node.ts`), so a phone that
// scanned the link at home still holds an address to try after it left.
//
// The kind of a route is DERIVED here from its address. A link never states
// it: a link is untrusted input, and a label it wrote for itself ("this public
// host is on your Wi-Fi") would be wrong exactly where a surface relies on it,
// for example to keep traffic on the private network. Every surface therefore
// classifies an address the same way, through this module.
//
// The kind is a reading of the address TEXT: good for the order to try routes
// in and for a label. It is not proof of where the traffic goes. A name leads
// wherever its resolver answers, a `.ts.net` name can be published to the
// internet, and a phone carrier may route 100.64.0.0/10 inside its own network.
// A surface that must keep traffic private checks the connection it made and
// does not rely on the kind alone.
//
// SECURITY: the routes of a link are alternatives for the SAME node, so a
// surface that saves them sends the node's credential to whichever one it
// uses. Each address goes through `parseLinkedNodeUrl` (no userinfo, no
// unencoded international name), a list with one unreadable address is refused
// as a whole, and the list is short enough for a confirm dialog to name every
// server. Reading a list connects to nothing. A surface that saves routes MUST
// name each host before it does, and MUST apply the account JWT rule
// (`account-jwt-gate.ts`) to the route it actually uses.

import { type NodeUrlParts, parseLinkedNodeUrl } from "./node-url.ts";

/**
 * Where a route leads, in the order a surface tries them: the local network
 * first (fastest, needs no internet), then the private network, then the
 * public internet.
 */
export const NODE_ROUTE_KINDS = ["lan", "mesh", "public"] as const;

export type NodeRouteKind = (typeof NODE_ROUTE_KINDS)[number];

export interface NodeRoute {
	kind: NodeRouteKind;
	/** The address as `parseLinkedNodeUrl` returns it: scheme and host lower-cased. */
	url: string;
}

/**
 * The most routes one node may have. A link that names more is not read: a
 * confirm dialog has to be able to name every server it would save.
 */
export const MAX_NODE_ROUTES = 6;

const TRAILING_SLASHES = /\/+$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/;
/** Name endings that only a local resolver answers (mDNS, RFC 8375, RFC 6762). */
const LAN_NAME_SUFFIXES = [
	".local",
	".localhost",
	".home.arpa",
	".internal",
	".lan",
];
/** Tailscale's MagicDNS names. A Headscale name on its own domain is not known here. */
const MESH_NAME_SUFFIX = ".ts.net";

function ipv4RouteKind(host: string): NodeRouteKind {
	const [first = 0, second = 0] = host.split(".").map(Number);
	// 100.64.0.0/10 is the shared address space Tailscale and Headscale assign from.
	if (first === 100 && second >= 64 && second <= 127) {
		return "mesh";
	}
	const privateRange =
		first === 10 ||
		first === 127 ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168) ||
		(first === 169 && second === 254);
	return privateRange ? "lan" : "public";
}

function ipv6RouteKind(host: string): NodeRouteKind {
	if (host === "::1") {
		return "lan";
	}
	const groups = host.split(":");
	const first = groups[0] ?? "";
	// An address that starts with `::` has a zero first group: not a private range.
	if (!IPV6_GROUP.test(first)) {
		return "public";
	}
	const head = Number.parseInt(first, 16);
	// fd7a:115c:a1e0::/48 is the range Tailscale assigns from.
	if (head === 0xfd_7a && groups[1] === "115c" && groups[2] === "a1e0") {
		return "mesh";
	}
	// fc00::/7 is unique local, fe80::/10 is link local.
	const uniqueLocal = head >= 0xfc_00 && head <= 0xfd_ff;
	const linkLocal = head >= 0xfe_80 && head <= 0xfe_bf;
	return uniqueLocal || linkLocal ? "lan" : "public";
}

function nameRouteKind(host: string): NodeRouteKind {
	// One trailing dot is the fully qualified spelling of the same name.
	const name = host.endsWith(".") ? host.slice(0, -1) : host;
	if (name.endsWith(MESH_NAME_SUFFIX)) {
		return "mesh";
	}
	// A name without a dot (`macbook`, `localhost`) is answered by the local
	// resolver only.
	const local =
		!name.includes(".") ||
		LAN_NAME_SUFFIXES.some((suffix) => name.endsWith(suffix));
	return local ? "lan" : "public";
}

/** The kind of the route a parsed node URL names. */
export function nodeRouteKind(
	parts: Pick<NodeUrlParts, "host" | "hostKind">
): NodeRouteKind {
	if (parts.hostKind === "ipv4") {
		return ipv4RouteKind(parts.host);
	}
	return parts.hostKind === "ipv6"
		? ipv6RouteKind(parts.host)
		: nameRouteKind(parts.host);
}

/** One server and base path, however the default port or a last slash is written. */
function routeKey(parts: NodeUrlParts): string {
	const rest = parts.url.slice(
		parts.scheme.length + "://".length + parts.displayHost.length
	);
	return `${parts.origin}${rest.replace(TRAILING_SLASHES, "")}`;
}

/**
 * Read addresses in the order given, dropping a repeat of the same route.
 * `strict` refuses the whole list on an unreadable address or one route too
 * many; otherwise such an address is left out.
 */
function collectRoutes(
	urls: readonly string[],
	strict: boolean
): NodeRoute[] | null {
	const routes: NodeRoute[] = [];
	const seen = new Set<string>();
	for (const raw of urls) {
		const parts = parseLinkedNodeUrl(raw);
		if (!parts) {
			if (strict) {
				return null;
			}
			continue;
		}
		const key = routeKey(parts);
		if (seen.has(key)) {
			continue;
		}
		if (routes.length === MAX_NODE_ROUTES) {
			if (strict) {
				return null;
			}
			break;
		}
		seen.add(key);
		routes.push({ kind: nodeRouteKind(parts), url: parts.url });
	}
	return routes;
}

/**
 * The routes a link names, in the order it names them (the first is the one a
 * surface that knows a single address uses), or null when there is none, when
 * one address is unreadable, or when the link names more than
 * {@link MAX_NODE_ROUTES} different routes. Nothing is guessed or left out: a
 * link is read whole or not at all, so what a confirm dialog names is exactly
 * what the link said.
 */
export function parseNodeRoutes(urls: readonly string[]): NodeRoute[] | null {
	const routes = collectRoutes(urls, true);
	return routes && routes.length > 0 ? routes : null;
}

/**
 * The routes a builder may write into a link: `primary` first, then each
 * readable, different address of `more`, up to {@link MAX_NODE_ROUTES}. Empty
 * when `primary` itself is unreadable, so a builder never emits a list the
 * parser would refuse.
 */
export function nodeRoutesForLink(
	primary: string,
	more: readonly string[]
): NodeRoute[] {
	if (!parseLinkedNodeUrl(primary)) {
		return [];
	}
	return collectRoutes([primary, ...more], false) ?? [];
}

/**
 * Routes in the order a surface tries them: `lan`, `mesh`, `public`, keeping
 * the link's order inside one kind.
 */
export function orderNodeRoutes<Route extends Pick<NodeRoute, "kind">>(
	routes: readonly Route[]
): Route[] {
	return NODE_ROUTE_KINDS.flatMap((kind) =>
		routes.filter((route) => route.kind === kind)
	);
}
