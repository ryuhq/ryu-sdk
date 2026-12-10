import { describe, expect, test } from "bun:test";
import {
	MAX_NODE_ROUTES,
	NODE_ROUTE_KINDS,
	nodeRouteKind,
	nodeRoutesForLink,
	orderNodeRoutes,
	parseNodeRoutes,
} from "./node-routes.ts";
import { parseNodeUrl } from "./node-url.ts";

/** The kind of a written address, or "unreadable". */
function kindOf(url: string): string {
	const parts = parseNodeUrl(url);
	return parts ? nodeRouteKind(parts) : "unreadable";
}

/** `count` different readable addresses on one local network. */
function lanAddresses(count: number): string[] {
	return Array.from(
		{ length: count },
		(_, index) => `http://10.0.0.${index + 1}:7980`
	);
}

describe("nodeRouteKind", () => {
	test("tries the local network first, then the private network, then the internet", () => {
		expect([...NODE_ROUTE_KINDS]).toEqual(["lan", "mesh", "public"]);
	});

	test("a private or link-local IPv4 address is on the local network", () => {
		for (const url of [
			"http://192.168.1.50:7980",
			"http://10.0.0.7:7980",
			"http://172.16.0.1",
			"http://172.31.255.254:7980",
			"http://169.254.10.20:7980",
			"http://127.0.0.1:7980",
		]) {
			expect(kindOf(url)).toBe("lan");
		}
	});

	test("the shared address space a tailnet assigns from is the private network", () => {
		for (const url of [
			"http://100.64.0.1:7980",
			"http://100.101.102.103:7980",
			"http://100.127.255.254",
		]) {
			expect(kindOf(url)).toBe("mesh");
		}
	});

	test("an IPv4 address next to a private range is public", () => {
		for (const url of [
			"https://8.8.8.8",
			"http://100.63.255.255",
			"http://100.128.0.1",
			"http://172.15.0.1",
			"http://172.32.0.1",
			"http://192.169.1.1",
			"http://11.0.0.1",
			"http://169.253.1.1",
		]) {
			expect(kindOf(url)).toBe("public");
		}
	});

	test("classifies IPv6 by its range, however the address is cased", () => {
		expect(kindOf("http://[::1]:7980")).toBe("lan");
		expect(kindOf("http://[fd7a:115c:a1e0::1]:7980")).toBe("mesh");
		expect(kindOf("http://[FD7A:115C:A1E0:ab12:4843:cd96:6258:b240]")).toBe(
			"mesh"
		);
		// Unique local, but not the range a tailnet assigns from.
		expect(kindOf("http://[fd7a:115c:a1e1::1]")).toBe("lan");
		expect(kindOf("http://[fd00::1]")).toBe("lan");
		expect(kindOf("http://[fc00::1]:7980")).toBe("lan");
		expect(kindOf("http://[fe80::1]")).toBe("lan");
		expect(kindOf("http://[febf::1]")).toBe("lan");
		expect(kindOf("http://[fec0::1]")).toBe("public");
		expect(kindOf("http://[2001:db8::1]")).toBe("public");
		// A mapped IPv4 address is not read as the IPv4 address inside it.
		expect(kindOf("http://[::ffff:192.168.1.1]")).toBe("public");
	});

	test("a name only a local resolver answers is on the local network", () => {
		for (const url of [
			"http://macbook.local:7980",
			"http://macbook:7980",
			"http://localhost:7980",
			"http://nas.home.arpa",
			"http://core.internal:7980",
			"http://printer.lan",
		]) {
			expect(kindOf(url)).toBe("lan");
		}
	});

	test("a MagicDNS name is the private network, with or without the last dot", () => {
		expect(kindOf("https://mac.tail1234.ts.net")).toBe("mesh");
		expect(kindOf("http://mac.tail1234.ts.net.:7980")).toBe("mesh");
		expect(kindOf("http://MAC.Tail1234.TS.NET:7980")).toBe("mesh");
	});

	test("a name that only looks like a private one is public", () => {
		for (const url of [
			"https://node.example.com",
			"https://ts.net",
			"https://notts.net",
			"https://mac.ts.net.example.com",
			"https://macbook.local.example.com",
			"https://my.internal.example.com",
			"https://xn--pple-43d.com",
		]) {
			expect(kindOf(url)).toBe("public");
		}
	});
});

describe("parseNodeRoutes", () => {
	test("reads every address in the order written and derives its kind", () => {
		expect(
			parseNodeRoutes([
				"https://mac.example.com",
				"http://192.168.1.50:7980",
				"http://mac.tail1234.ts.net:7980",
			])
		).toEqual([
			{ kind: "public", url: "https://mac.example.com" },
			{ kind: "lan", url: "http://192.168.1.50:7980" },
			{ kind: "mesh", url: "http://mac.tail1234.ts.net:7980" },
		]);
	});

	test("lower-cases scheme and host like a single node address", () => {
		expect(parseNodeRoutes(["HTTPS://Node.Example.COM:7980"])).toEqual([
			{ kind: "public", url: "https://node.example.com:7980" },
		]);
	});

	test("keeps one route for one server, however it is written", () => {
		expect(
			parseNodeRoutes([
				"http://192.168.1.50:7980",
				"http://192.168.1.50:7980/",
				"HTTP://192.168.1.50:7980",
			])
		).toEqual([{ kind: "lan", url: "http://192.168.1.50:7980" }]);
		expect(
			parseNodeRoutes([
				"https://node.example.com",
				"https://node.example.com:443",
			])
		).toEqual([{ kind: "public", url: "https://node.example.com" }]);
	});

	test("another port or base path is another route", () => {
		expect(
			parseNodeRoutes([
				"https://a.example.com/one",
				"https://a.example.com/two",
				"https://a.example.com:8443/one",
			])
		).toHaveLength(3);
	});

	test("refuses the whole list when one address hides or is not a server", () => {
		for (const bad of [
			"https://trusted@evil.tld",
			"https://trusted.example.com:443@evil.tld",
			"https://äpple.com",
			"ftp://node.example.com",
			"node.example.com",
			"http://2130706433",
			"",
		]) {
			expect(parseNodeRoutes(["http://192.168.1.50:7980", bad])).toBeNull();
			expect(parseNodeRoutes([bad, "http://192.168.1.50:7980"])).toBeNull();
		}
	});

	test("an empty list has no route", () => {
		expect(parseNodeRoutes([])).toBeNull();
	});

	test("reads up to the route limit and refuses one more", () => {
		expect(parseNodeRoutes(lanAddresses(MAX_NODE_ROUTES))).toHaveLength(
			MAX_NODE_ROUTES
		);
		expect(parseNodeRoutes(lanAddresses(MAX_NODE_ROUTES + 1))).toBeNull();
	});

	test("a repeat does not count toward the limit", () => {
		const addresses = lanAddresses(MAX_NODE_ROUTES);
		expect(
			parseNodeRoutes([...addresses, "http://10.0.0.1:7980/"])
		).toHaveLength(MAX_NODE_ROUTES);
	});
});

describe("nodeRoutesForLink", () => {
	test("puts the primary address first and leaves out what the parser would refuse", () => {
		expect(
			nodeRoutesForLink("http://192.168.1.50:7980", [
				"https://trusted@evil.tld",
				"http://192.168.1.50:7980/",
				"http://100.101.102.103:7980",
			])
		).toEqual([
			{ kind: "lan", url: "http://192.168.1.50:7980" },
			{ kind: "mesh", url: "http://100.101.102.103:7980" },
		]);
	});

	test("has no route when the primary address is unreadable", () => {
		expect(
			nodeRoutesForLink("not an address", ["https://mac.example.com"])
		).toEqual([]);
	});

	test("stops at the route limit, so the parser reads what was built", () => {
		const [primary = "", ...more] = lanAddresses(MAX_NODE_ROUTES + 4);
		const routes = nodeRoutesForLink(primary, more);
		expect(routes).toHaveLength(MAX_NODE_ROUTES);
		expect(routes[0]?.url).toBe(primary);
		expect(parseNodeRoutes(routes.map((route) => route.url))).toEqual(routes);
	});
});

describe("orderNodeRoutes", () => {
	test("orders by kind and keeps the written order inside one kind", () => {
		const routes = parseNodeRoutes([
			"https://mac.example.com",
			"http://mac.tail1234.ts.net:7980",
			"http://192.168.1.50:7980",
			"http://100.101.102.103:7980",
		]);
		expect(orderNodeRoutes(routes ?? []).map((route) => route.url)).toEqual([
			"http://192.168.1.50:7980",
			"http://mac.tail1234.ts.net:7980",
			"http://100.101.102.103:7980",
			"https://mac.example.com",
		]);
	});

	test("returns a new list and leaves the given one alone", () => {
		const routes = [
			{ kind: "public", label: "b" },
			{ kind: "lan", label: "a" },
		] as const;
		expect(orderNodeRoutes(routes)).toEqual([
			{ kind: "lan", label: "a" },
			{ kind: "public", label: "b" },
		]);
		expect(routes[0].label).toBe("b");
	});
});
