import { describe, expect, test } from "bun:test";
import { buildRyuDeepLink, parseRyuDeepLink } from "./deep-link.ts";
import { buildNodeLink, parseNodeIntent } from "./deep-link-node.ts";
import { MAX_NODE_ROUTES, type NodeRoute } from "./node-routes.ts";

const LAN = "http://192.168.1.50:7980";
const MESH = "http://mac.tail1234.ts.net:7980";
const PUBLIC = "https://mac.example.com";
const TOKEN = "ryu_abc123";
const HEAD = `ryu://nodes/connect?url=${LAN}&name=mac&token=${TOKEN}`;

/** A node link whose query is the given pairs, joined as written. */
function nodeLink(...pairs: string[]): string {
	return `ryu://nodes/connect?${pairs.join("&")}`;
}

/** The route list of a link, or null when it has none. */
function routesOf(link: string): NodeRoute[] | null {
	const intent = parseRyuDeepLink(link);
	if (intent?.kind !== "node") {
		return null;
	}
	return intent.routes ?? null;
}

/** The link to `mac` at its Wi-Fi address, with its other addresses. */
function macLink(routes: { url: string }[] | null): string {
	return buildRyuDeepLink({
		kind: "node",
		name: "mac",
		url: LAN,
		token: TOKEN,
		routes,
	});
}

/** `count` different readable addresses on one local network. */
function lanAddresses(count: number): string[] {
	return Array.from(
		{ length: count },
		(_, index) => `http://10.0.0.${index + 1}:7980`
	);
}

describe("a node link that names several routes", () => {
	test("reads every url in the order written and derives each kind", () => {
		const link = `${HEAD}&url=${MESH}&url=${PUBLIC}`;
		expect(parseRyuDeepLink(link)).toStrictEqual({
			kind: "node",
			name: "mac",
			url: LAN,
			token: TOKEN,
			routes: [
				{ kind: "lan", url: LAN },
				{ kind: "mesh", url: MESH },
				{ kind: "public", url: PUBLIC },
			],
		});
	});

	test("the first url is the node address wherever the others stand", () => {
		const link = nodeLink(`url=${PUBLIC}`, "name=mac", `url=${LAN}`);
		const intent = parseRyuDeepLink(`${link}&token=t`);
		expect(intent).toMatchObject({ kind: "node", url: PUBLIC, token: "t" });
		expect(intent).toHaveProperty("routes", [
			{ kind: "public", url: PUBLIC },
			{ kind: "lan", url: LAN },
		]);
	});

	test("reads a percent-encoded url next to a readable one", () => {
		const link = nodeLink(`url=${LAN}`, `url=${encodeURIComponent(MESH)}`);
		expect(routesOf(link)).toEqual([
			{ kind: "lan", url: LAN },
			{ kind: "mesh", url: MESH },
		]);
	});

	test("a link with one address has no route list, as before", () => {
		const one = { kind: "node", name: "mac", url: LAN, token: TOKEN };
		expect(parseRyuDeepLink(HEAD)).toStrictEqual(one);
		// The same address written twice is still one route.
		expect(parseRyuDeepLink(`${HEAD}&url=${LAN}/`)).toStrictEqual(one);
	});

	test("takes the name from the first url when the link gives none", () => {
		const link = nodeLink(`url=${PUBLIC}`, `url=${LAN}`);
		expect(parseRyuDeepLink(link)).toMatchObject({
			name: "node-mac-example-com",
			token: null,
		});
	});

	test("a link cannot state the kind of a route", () => {
		const link = nodeLink(`url=${LAN}`, `url=${PUBLIC}`, "kind=lan,lan");
		expect(routesOf(link)).toEqual([
			{ kind: "lan", url: LAN },
			{ kind: "public", url: PUBLIC },
		]);
	});

	test("refuses the link when a later url hides or is not a server", () => {
		for (const bad of [
			"https://trusted@evil.tld",
			"https%3A%2F%2Ftrusted.example.com%40evil.tld",
			"https://trusted.example.com%5C@evil.tld",
			"https://%D0%B0pple.com",
			"ftp://mac.example.com",
			"javascript://mac.example.com",
			"mac.example.com",
			"http://2130706433",
			"",
		]) {
			expect(parseRyuDeepLink(`${HEAD}&url=${bad}`)).toBeNull();
		}
		// A `url` without a value is an address too, and an unreadable one.
		expect(parseRyuDeepLink(`${HEAD}&url`)).toBeNull();
	});

	test("refuses a link that names more routes than a dialog can show", () => {
		const most = lanAddresses(MAX_NODE_ROUTES).map((url) => `url=${url}`);
		expect(routesOf(nodeLink(...most))).toHaveLength(MAX_NODE_ROUTES);
		const tooMany = nodeLink(...most, "url=http://10.0.9.9:7980");
		expect(parseRyuDeepLink(tooMany)).toBeNull();
	});

	test("reads the routes of a profile build's link the same way", () => {
		const query = `url=${LAN}&url=${MESH}`;
		const dev = parseRyuDeepLink(`ryu-dev://nodes/connect?${query}`);
		expect(dev).toStrictEqual(parseRyuDeepLink(nodeLink(query)));
		expect(dev).toHaveProperty("routes");
	});

	test("has no intent without an address", () => {
		expect(parseNodeIntent(new Map([["name", "mac"]]), [])).toBeNull();
	});
});

describe("building a node link with several routes", () => {
	test("adds the other addresses after the head of the link", () => {
		const link = macLink([{ url: MESH }, { url: PUBLIC }]);
		expect(link).toBe(`${HEAD}&url=${MESH}&url=${PUBLIC}`);
	});

	test("an app from before this change still reads the first url", () => {
		const link = macLink([{ url: MESH }]);
		// Such an app keeps the first value of a repeated key.
		const first = link.slice(link.indexOf("?") + 1).split("&")[0];
		expect(first).toBe(`url=${LAN}`);
		expect(link.startsWith(`${HEAD}&`)).toBe(true);
	});

	test("builds the same link as before without other routes", () => {
		expect(macLink(null)).toBe(HEAD);
		expect(macLink([])).toBe(HEAD);
		// A repeat of the first address is not another route.
		expect(macLink([{ url: LAN }, { url: `${LAN}/` }])).toBe(HEAD);
	});

	test("a link without a token keeps its routes", () => {
		const link = buildNodeLink({
			kind: "node",
			name: "mac",
			url: LAN,
			routes: [{ url: MESH }],
		});
		expect(link).toBe(`ryu://nodes/connect?url=${LAN}&name=mac&url=${MESH}`);
	});

	test("a parsed intent builds a link that parses to the same intent", () => {
		const intent = parseRyuDeepLink(`${HEAD}&url=${MESH}&url=${PUBLIC}`);
		if (intent?.kind !== "node") {
			throw new Error("not a node intent");
		}
		expect(parseRyuDeepLink(buildRyuDeepLink(intent))).toStrictEqual(intent);
		const dev = buildRyuDeepLink(intent, "dev");
		expect(parseRyuDeepLink(dev)).toStrictEqual(intent);
	});

	test("leaves out what the parser would refuse", () => {
		const link = macLink([
			{ url: "https://trusted@evil.tld" },
			{ url: `${LAN}/` },
			{ url: MESH },
			{ url: "mac.example.com" },
		]);
		expect(link).toBe(`${HEAD}&url=${MESH}`);
	});

	test("stops at the route limit, so the parser reads what was built", () => {
		const more = lanAddresses(MAX_NODE_ROUTES + 4).map((url) => ({ url }));
		expect(routesOf(macLink(more))).toHaveLength(MAX_NODE_ROUTES);
	});

	test("encodes a route whose text would end or change the value", () => {
		const withQuery = "https://mac.example.com/base?team=a&zone=b+c";
		const link = macLink([{ url: withQuery }]);
		expect(link).toBe(`${HEAD}&url=${encodeURIComponent(withQuery)}`);
		expect(routesOf(link)).toEqual([
			{ kind: "lan", url: LAN },
			{ kind: "public", url: withQuery },
		]);
	});
});
