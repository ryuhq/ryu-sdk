/**
 * Tests for the LangChain tool adapters with a hand written fake of `tool`.
 * LangChain is not a dependency of this package, so the fake keeps the
 * function and the fields it receives, the way `tool` builds a tool from
 * them. A fake Core on a loopback port answers the remote tool call. No
 * network leaves the machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { executeTool, ryuTool } from "../agent/tools.ts";
import { defineAction } from "../runnable/action.ts";
import type { RunnableContext } from "../runnable/runnable-types.ts";
import { defineTool, inlineToolRunnable } from "../runnable/tool.ts";
import {
	fromLangChainTool,
	type LangChainToolFields,
	type LangChainToolFunc,
	toLangChainTool,
	toLangChainTools,
} from "./langchain.ts";

const CORE_TOKEN = "core-token-for-the-test-1234";
const RE_MISSING_CITY = /missing required field "city"/;
const RE_NEEDS_APPROVAL = /needs approval and was not run/;
const RE_AGENT_ID = /needs core\.agentId/;
const RE_IN_PROCESS = /runs in process only/;
const RE_TOOL_FACTORY = /pass \{ tool \}/;
const RE_NO_SCHEMA = /cannot be read as JSON Schema/;
const RE_NOT_OBJECT = /must describe an object/;

/** What `tool` keeps of the function and the fields it was given. */
function tool(func: LangChainToolFunc, fields: LangChainToolFields) {
	return { ...fields, func, madeByLangChain: true as const };
}

const schema = { properties: {}, type: "object" as const };

const weather = defineTool({
	description: "Current weather for a city.",
	id: "get_weather",
	name: "Weather",
	run: ({ city }: { city: string }) => Promise.resolve({ city, tempC: 31 }),
	schema: {
		properties: { city: { type: "string" } },
		required: ["city"],
		type: "object",
	},
});

let refunds = 0;
const refund = defineTool({
	id: "refund",
	name: "Refund",
	needsApproval: true,
	run: () => {
		refunds += 1;
		return Promise.resolve("refunded");
	},
	schema,
});

const deleteAccount = defineAction({
	description: "Delete an account.",
	effect: "mutate",
	id: "delete_account",
	name: "Delete account",
	needsApproval: true,
	run: () => Promise.resolve({ deleted: true }),
	schema,
});
const renameAccount = defineAction({
	description: "Rename an account.",
	effect: "mutate",
	id: "rename_account",
	name: "Rename account",
	run: () => Promise.resolve({ renamed: true }),
	schema,
});

const saved: Record<string, string | undefined> = {};
const ENV = ["RYU_CORE_TOKEN", "RYU_TOKEN", "RYU_CORE_URL"];

beforeEach(() => {
	refunds = 0;
	for (const name of ENV) {
		saved[name] = process.env[name];
		delete process.env[name];
	}
});

afterEach(() => {
	for (const name of ENV) {
		if (saved[name] === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = saved[name];
		}
	}
});

async function failure(run: Promise<unknown>): Promise<Error> {
	try {
		await run;
	} catch (error) {
		if (error instanceof Error) {
			return error;
		}
	}
	throw new Error("expected a rejection with an Error");
}

describe("toLangChainTools", () => {
	test("builds one LangChain tool per Ryu tool through the tool factory", () => {
		const ryu = toLangChainTools({ weather, refund }, { tool });
		expect(ryu.tools.map((made) => made.name)).toEqual(["weather", "refund"]);
		const [first] = ryu.tools;
		expect(first?.madeByLangChain).toBe(true);
		expect(first?.description).toBe("Current weather for a city.");
		expect(first?.schema).toEqual(JSON.parse(JSON.stringify(weather.schema)));
		// A detached copy: editing it does not change the Ryu tool.
		Object.assign(new Object(first?.schema), { type: "string" });
		expect(weather.schema.type).toBe("object");
		const options = JSON.parse("{}");
		expect(() => toLangChainTools({ weather }, options)).toThrow(
			RE_TOOL_FACTORY
		);
	});

	test("carries an interruptOn entry for every tool that needs approval", () => {
		const remote = ryuTool("composio.GMAIL_SEND", { needsApproval: true });
		const ryu = toLangChainTools(
			{ deleteAccount, refund, remote, renameAccount, weather },
			{ core: { agentId: "agent-1" }, tool }
		);
		expect(ryu.tools).toHaveLength(5);
		expect([...ryu.approvalNames].sort()).toEqual([
			"deleteAccount",
			"refund",
			"remote",
		]);
		expect(ryu.interruptOn).toEqual({
			deleteAccount: {
				allowedDecisions: ["approve", "reject"],
				description: "The agent requested permission to run deleteAccount.",
			},
			refund: {
				allowedDecisions: ["approve", "reject"],
				description: "The agent requested permission to run refund.",
			},
			remote: {
				allowedDecisions: ["approve", "reject"],
				description: "The agent requested permission to run remote.",
			},
		});
	});

	test("the approval policy can only add approval", () => {
		const all = { refund, renameAccount, weather };
		expect(
			toLangChainTools(all, { approval: "mutations", tool }).approvalNames
		).toEqual(["refund", "renameAccount"]);
		expect(
			toLangChainTools(all, { approval: "all", tool }).approvalNames
		).toEqual(["refund", "renameAccount", "weather"]);
		expect(toLangChainTools(all, { tool }).approvalNames).toEqual(["refund"]);
		expect(toLangChainTools({ weather }, { tool }).interruptOn).toEqual({});
	});

	test("a tool that needs approval refuses to run until interruptOn is read", async () => {
		const ryu = toLangChainTools({ refund, weather }, { tool });
		const [refundTool, weatherTool] = ryu.tools;
		const error = await failure(Promise.resolve(refundTool?.func({})));
		expect(error.message).toMatch(RE_NEEDS_APPROVAL);
		expect(refunds).toBe(0);
		// A tool without the flag is not held back.
		expect(await weatherTool?.func({ city: "Singapore" })).toBe(
			'{"city":"Singapore","tempC":31}'
		);
		// Reading the entries (to hand them to the middleware) arms the tool.
		expect(Object.keys(ryu.interruptOn)).toEqual(["refund"]);
		expect(await refundTool?.func({})).toBe("refunded");
		expect(refunds).toBe(1);
	});

	test("a spread, a JSON dump or a key listing does not arm the tools", async () => {
		const ryu = toLangChainTools({ refund }, { tool });
		const copy = { ...ryu };
		expect(Object.keys(copy).sort()).toEqual(["approvalNames", "tools"]);
		expect(Object.hasOwn(copy, "interruptOn")).toBe(false);
		expect(JSON.parse(JSON.stringify(ryu)).interruptOn).toBeUndefined();
		const one = toLangChainTool(refund, { tool });
		expect(Object.keys({ ...one }).sort()).toEqual([
			"name",
			"needsApproval",
			"tool",
		]);
		for (const made of [ryu.tools[0], one.tool]) {
			const error = await failure(Promise.resolve(made?.func({})));
			expect(error.message).toMatch(RE_NEEDS_APPROVAL);
		}
		expect(refunds).toBe(0);
	});

	test("each read of interruptOn gives a fresh copy", () => {
		const ryu = toLangChainTools({ refund }, { tool });
		const first = ryu.interruptOn;
		first.refund = { allowedDecisions: [], description: "edited" };
		expect(ryu.interruptOn.refund?.allowedDecisions).toEqual([
			"approve",
			"reject",
		]);
	});

	test("one tool comes with its own entry and the same rule", async () => {
		const plain = toLangChainTool(weather, { tool });
		expect(plain.name).toBe("get_weather");
		expect(plain.needsApproval).toBe(false);
		expect(plain.interruptOn).toEqual({});
		const gated = toLangChainTool(refund, { name: "pay_back", tool });
		expect(gated.name).toBe("pay_back");
		expect(gated.tool.name).toBe("pay_back");
		expect(gated.needsApproval).toBe(true);
		expect((await failure(gated.tool.func({}))).message).toMatch(
			RE_NEEDS_APPROVAL
		);
		expect(Object.keys(gated.interruptOn)).toEqual(["pay_back"]);
		expect(await gated.tool.func({})).toBe("refunded");
	});

	test("validates like the Ryu tool and passes the abort signal", async () => {
		const seen: RunnableContext[] = [];
		const probe = defineTool({
			id: "probe",
			name: "Probe",
			run: (_input, ctx) => {
				seen.push(ctx);
				return Promise.resolve("done");
			},
			schema: weather.schema,
		});
		const made = toLangChainTool(probe, { tool }).tool;
		expect((await failure(made.func({}))).message).toMatch(RE_MISSING_CITY);
		expect(seen).toHaveLength(0);
		const controller = new AbortController();
		expect(
			await made.func({ city: "Singapore" }, { signal: controller.signal })
		).toBe("done");
		expect(seen[0]?.signal).toBe(controller.signal);
	});

	test("applies the defaults of a Standard Schema and returns text", async () => {
		const typed = defineTool({
			id: "typed_weather",
			name: "Typed weather",
			run: ({ city, units }) => Promise.resolve({ city, units }),
			schema: z.object({
				city: z.string(),
				units: z.enum(["c", "f"]).default("c"),
			}),
		});
		const made = toLangChainTool(typed, { tool }).tool;
		expect(made.schema.type).toBe("object");
		expect(made.schema.required).toEqual(["city"]);
		expect(await made.func({ city: "Singapore" })).toBe(
			'{"city":"Singapore","units":"c"}'
		);
	});

	test("a failure is thrown without a secret", async () => {
		process.env.RYU_CORE_TOKEN = CORE_TOKEN;
		const leaky = defineTool({
			id: "leaky",
			name: "Leaky",
			run: () =>
				Promise.reject(
					new Error(
						`upstream said no: token ${CORE_TOKEN}, Authorization: Bearer abc.def-123, https://user:hunter2@example.test/x`
					)
				),
			schema,
		});
		const error = await failure(toLangChainTool(leaky, { tool }).tool.func({}));
		expect(error.message).toContain("upstream said no");
		expect(error.message).not.toContain(CORE_TOKEN);
		expect(error.message).not.toContain("abc.def-123");
		expect(error.message).not.toContain("hunter2");
	});

	test("a remote reference goes to Core and needs the agent id", async () => {
		const bodies: unknown[] = [];
		const core = Bun.serve({
			fetch: async (request) => {
				bodies.push(await request.json());
				return Response.json({ ok: true, output: { sent: 1 } });
			},
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const ryu = toLangChainTools(
				{ sendMail: ryuTool("composio.GMAIL_SEND") },
				{
					core: {
						agentId: "agent-1",
						baseUrl: `http://127.0.0.1:${core.port}`,
					},
					tool,
				}
			);
			expect(await ryu.tools[0]?.func({ to: "a@example.test" })).toBe(
				'{"sent":1}'
			);
			expect(bodies).toEqual([
				{
					agent_id: "agent-1",
					arguments: { to: "a@example.test" },
					tool: "composio.GMAIL_SEND",
				},
			]);
		} finally {
			await core.stop(true);
		}
		expect(() =>
			toLangChainTools({ sendMail: ryuTool("composio.GMAIL_SEND") }, { tool })
		).toThrow(RE_AGENT_ID);
	});
});

describe("fromLangChainTool", () => {
	const calls: unknown[][] = [];
	const structured = {
		description: "Look up an order.",
		invoke: (...args: unknown[]) => {
			calls.push(args);
			return Promise.resolve("shipped");
		},
		name: "lookup_order",
		schema: z.object({ orderId: z.string() }),
	};

	test("becomes a Ryu tool with the LangChain tool's name, text and schema", () => {
		const made = fromLangChainTool(structured);
		expect(made.kind).toBe("tool");
		expect(made.id).toBe("lookup_order");
		expect(made.name).toBe("lookup_order");
		expect(made.description).toBe("Look up an order.");
		expect(made.schema.required).toEqual(["orderId"]);
		expect(fromLangChainTool(structured, { id: "orders" }).id).toBe("orders");
	});

	test("takes approval from the app's interruptOn map and never drops it", () => {
		const none = fromLangChainTool(structured);
		expect(none.needsApproval).toBeUndefined();
		const flagged = (interruptOn: Record<string, unknown>) =>
			fromLangChainTool(structured, { interruptOn }).needsApproval;
		expect(flagged({ lookup_order: true })).toBe(true);
		expect(flagged({ lookup_order: { allowedDecisions: ["approve"] } })).toBe(
			true
		);
		// A `when` predicate decides per call; Ryu's flag is static, so "always".
		expect(
			flagged({ lookup_order: { allowedDecisions: [], when: () => false } })
		).toBe(true);
		expect(flagged({ lookup_order: false })).toBeUndefined();
		expect(flagged({ other_tool: true })).toBeUndefined();
		expect(
			fromLangChainTool(structured, { needsApproval: true }).needsApproval
		).toBe(true);
		// The option can add approval, not remove it.
		expect(
			fromLangChainTool(structured, {
				interruptOn: { lookup_order: true },
				needsApproval: false,
			}).needsApproval
		).toBe(true);
	});

	test("runs through the SDK agent's tool path with the abort signal", async () => {
		calls.length = 0;
		const controller = new AbortController();
		const tools = { lookup: fromLangChainTool(structured) };
		const result = await executeTool("lookup", '{"orderId":"o-1"}', tools, {
			coreBaseUrl: "http://127.0.0.1:1",
			runnableContext: {
				gateway: Object.create(null),
				signal: controller.signal,
			},
		});
		expect(result.output).toBe("shipped");
		expect(calls).toEqual([
			[{ orderId: "o-1" }, { signal: controller.signal }],
		]);
	});

	test("is in process only: no code body, and packing refuses it", () => {
		const made = fromLangChainTool(structured);
		expect(made.inProcessOnly).toBe(true);
		expect(made.code).toBe("");
		expect(() => inlineToolRunnable(made)).toThrow(RE_IN_PROCESS);
	});

	test("reads a JSON Schema, accepts a schema option, refuses the unreadable", () => {
		const json = { properties: { q: { type: "string" } }, type: "object" };
		const base = { invoke: structured.invoke, name: "t" };
		expect(
			fromLangChainTool({ ...base, schema: json }).schema.properties
		).toEqual({ q: { type: "string" } });
		const opaque = {
			"~standard": { validate: () => ({ value: {} }), vendor: "x", version: 1 },
		};
		expect(() => fromLangChainTool({ ...base, schema: opaque })).toThrow(
			RE_NO_SCHEMA
		);
		expect(
			fromLangChainTool({ ...base, schema: opaque }, { schema: json }).schema
				.properties
		).toEqual({ q: { type: "string" } });
		expect(() =>
			fromLangChainTool({ ...base, schema: { type: "string" } })
		).toThrow(RE_NOT_OBJECT);
	});
});
