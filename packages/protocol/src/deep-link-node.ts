// @ryuhq/protocol - the node link, split out of `deep-link.ts`. Surfaces keep
// calling `parseRyuDeepLink` and `buildRyuDeepLink` from
// `@ryuhq/protocol/deep-link`; these two functions are its node branch.
//
//   ryu://nodes/connect?url=<address>&name=<label>&token=<bearer>&url=<address>
//
// The node link is also the CONNECTION STRING: one line carrying everything a
// surface needs to add a node (address, optional bearer, label), so no surface
// has to make a human copy three fields into three boxes.
//
// A link may repeat `url`. Each one is another address of the SAME node (its
// Wi-Fi address, its private network name, a public URL), read by
// `node-routes.ts`. The first `url` is the one a surface that knows a single
// address uses, and the only one a parser from before this change reads, so a
// link with several routes still works on an older app. The link names
// addresses only: what kind of route each one is, is derived from the address.
//
// SECURITY: every address must be an `http(s)` URL `node-url.ts` can read
// without guessing. A URL with userinfo (`https://trusted@evil.tld`), an
// unencoded international host or any other scheme, as the first `url` or as a
// later one, yields no intent at all, so no surface can show or save a link
// that hides one of its servers. Parsing connects to nothing; each surface's
// confirm dialog stays the boundary.

import type {
	DeepLinkBuildInput,
	DeepLinkIntent,
} from "./deep-link-intents.ts";
import { nodeRoutesForLink, parseNodeRoutes } from "./node-routes.ts";

const HTTP_PREFIX = /^https?:\/\//;
const NON_NAME_CHARS = /[^a-zA-Z0-9-]/g;
const EDGE_HYPHENS = /^-+|-+$/g;
/** Characters that end or change a query value when written unencoded. */
const QUERY_RESERVED = /[&+%#]/;

/** A safe, valid node name (alphanumeric and hyphens, Core's `add_node` rule). */
function nodeNameFromUrl(url: string): string {
	const host = url.replace(HTTP_PREFIX, "").split(":")[0] ?? "node";
	const slug = host.replace(NON_NAME_CHARS, "-").replace(EDGE_HYPHENS, "");
	return slug ? `node-${slug}` : "node";
}

/**
 * A `ryu://nodes/connect?url=…` link keeps its payload in the query. `urls`
 * holds every `url` value of the link, in order. Scheme and host come back
 * lower-cased. `routes` is present only when the link names more than one
 * route, so a link with a single address parses exactly as it always did.
 */
export function parseNodeIntent(
	params: Map<string, string>,
	urls: readonly string[]
): DeepLinkIntent | null {
	const routes = parseNodeRoutes(urls);
	const nodeUrl = routes?.[0]?.url;
	if (!(routes && nodeUrl)) {
		return null;
	}
	const token = params.get("token")?.trim() || null;
	const name = params.get("name")?.trim() || nodeNameFromUrl(nodeUrl);
	return routes.length > 1
		? { kind: "node", name, url: nodeUrl, token, routes }
		: { kind: "node", name, url: nodeUrl, token };
}

/**
 * Build the node link. It doubles as the connection string a user copies,
 * pastes into another surface's "Add node" field, or reads off a QR, so the
 * base URL is emitted verbatim rather than percent-encoded. It round-trips
 * regardless: the parser splits on `&`/`=` only and decoding is identity on a
 * URL that contains neither `%` nor `+`, which a node base URL never does. A
 * percent-encoded url still parses, so links built by older surfaces stay
 * valid.
 *
 * `routes` adds the node's other addresses after the head of the link, which
 * stays byte for byte what it was. An address the parser would refuse, a
 * repeat of one already written and anything past the route limit are left
 * out, so the builder never emits more than the parser reads.
 */
export function buildNodeLink(
	intent: Extract<DeepLinkBuildInput, { kind: "node" }>
): string {
	const params = [
		`url=${intent.url}`,
		`name=${encodeURIComponent(intent.name)}`,
	];
	if (intent.token) {
		params.push(`token=${encodeURIComponent(intent.token)}`);
	}
	const more = (intent.routes ?? []).map((route) => route.url);
	for (const route of nodeRoutesForLink(intent.url, more).slice(1)) {
		params.push(
			`url=${QUERY_RESERVED.test(route.url) ? encodeURIComponent(route.url) : route.url}`
		);
	}
	return `ryu://nodes/connect?${params.join("&")}`;
}
