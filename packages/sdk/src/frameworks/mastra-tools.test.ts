/**
 * Tests for the Mastra tool adapters with a hand written fake of
 * `createTool`. Mastra is not a dependency of this package, so the fake keeps
 * the config it receives, the way `createTool` builds a tool from it. A fake
 * Core on a loopback port answers the remote tool call. No network leaves
 * the machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { executeTool, ryuTool } from "../agent/tools.ts";
import { defineAction } from "../runnable/action.ts";
import type { RunnableContext } from "../runnable/runnable-types.ts";
import { defineTool, inlineToolRunnable } from "../runnable/tool.ts";
import {
	fromMastraTool,
	type MastraToolConfig,
	toMastraTool,
	toMastraTools,
} from "./mastra.ts";

const CORE_TOKEN = "core-token-for-the-test-1234";
const RE_MISSING_CITY = /missing required field "city"/;
const RE_INVALID = /input is invalid/;
const RE_AGENT_ID = /needs core\.agentId/;
const RE_NO_CONTEXT = /called ctx\.gateway/;
const RE_IN_PROCESS = /runs in process only/;
const RE_SHARED_NAME = /share the name/;
const RE_BAD_NAME = /must be 1 to 64 characters/;
const RE_CREATE_TOOL = /pass \{ createTool \}/;
const RE_NO_SCHEMA = /cannot be read as JSON Schema/;

/** What `createTool` keeps of the config it was given. */
function createTool(config: MastraToolConfig) {
	return { ...config, madeByMastra: true as const };
}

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

const refund = defineTool({
	id: "refund",
	name: "Refund",
	needsApproval: true,
	run: () => Promise.resolve("refunded"),
	schema: { properties: {}, type: "object" },
});

const schema = { properties: {}, type: "object" as const };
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

describe("toMastraTools", () => {
	test("builds one Mastra tool per Ryu tool through createTool", () => {
		const tools = toMastraTools({ weather, refund }, { createTool });
		expect(Object.keys(tools)).toEqual(["weather", "refund"]);
		expect(tools.weather?.madeByMastra).toBe(true);
		expect(tools.weather?.id).toBe("weather");
		expect(tools.weather?.description).toBe("Current weather for a city.");
		// A tool without a description is described by its name, as in a Ryu agent.
		expect(tools.refund?.description).toBe("Refund");
	});

	test("a list is named by each tool's id and one tool by its id or a name", () => {
		expect(
			Object.keys(toMastraTools([weather, refund], { createTool }))
		).toEqual(["get_weather", "refund"]);
		expect(toMastraTool(weather, { createTool }).id).toBe("get_weather");
		expect(toMastraTool(weather, { createTool, name: "w" }).id).toBe("w");
	});

	test("refuses a shared name, a bad name and a missing createTool", () => {
		expect(() => toMastraTools([weather, weather], { createTool })).toThrow(
			RE_SHARED_NAME
		);
		expect(() =>
			toMastraTools({ "get weather": weather }, { createTool })
		).toThrow(RE_BAD_NAME);
		const options = JSON.parse("{}");
		expect(() => toMastraTools({ weather }, options)).toThrow(RE_CREATE_TOOL);
	});

	test("maps approval for tools, Actions and remote references", () => {
		const remote = ryuTool("composio.GMAIL_SEND", { needsApproval: true });
		const tools = toMastraTools(
			{ deleteAccount, refund, remote, renameAccount, weather },
			{ core: { agentId: "agent-1" }, createTool }
		);
		expect(tools.refund?.requireApproval).toBe(true);
		expect(tools.deleteAccount?.requireApproval).toBe(true);
		expect(tools.remote?.requireApproval).toBe(true);
		// Always a boolean, so the flag is never left to a default.
		expect(tools.weather?.requireApproval).toBe(false);
		expect(tools.renameAccount?.requireApproval).toBe(false);
	});

	test("the approval policy can only add approval", () => {
		const all = { renameAccount, refund, weather };
		const mutations = toMastraTools(all, { approval: "mutations", createTool });
		expect(mutations.renameAccount?.requireApproval).toBe(true);
		expect(mutations.weather?.requireApproval).toBe(false);
		expect(mutations.refund?.requireApproval).toBe(true);
		const every = toMastraTools(all, { approval: "all", createTool });
		expect(every.weather?.requireApproval).toBe(true);
		expect(every.refund?.requireApproval).toBe(true);
	});

	test("hands Mastra a Standard JSON Schema of a JSON Schema tool", () => {
		const made = toMastraTool(weather, { createTool });
		const standard = made.inputSchema["~standard"];
		expect(standard.version).toBe(1);
		expect(standard.vendor).toBe("ryu");
		const json = standard.jsonSchema.input({ target: "draft-07" });
		expect(json).toEqual(JSON.parse(JSON.stringify(weather.schema)));
		expect(standard.jsonSchema.output({ target: "draft-07" })).toEqual(json);
		// A detached copy: editing it does not change the Ryu tool.
		json.type = "string";
		expect(weather.schema.type).toBe("object");
	});

	test("round trips a Standard Schema and applies its defaults in execute", async () => {
		const typed = defineTool({
			id: "typed_weather",
			name: "Typed weather",
			run: ({ city, units }) => Promise.resolve(`${city} in ${units}`),
			schema: z.object({
				city: z.string(),
				units: z.enum(["c", "f"]).default("c"),
			}),
		});
		const made = toMastraTool(typed, { createTool });
		const json = made.inputSchema["~standard"].jsonSchema.input({
			target: "draft-07",
		});
		expect(json.type).toBe("object");
		expect(json.required).toEqual(["city"]);
		expect(Object.keys(new Object(json.properties)).sort()).toEqual([
			"city",
			"units",
		]);
		expect(await made.execute({ city: "Singapore" })).toBe("Singapore in c");
		expect((await failure(made.execute({ city: 7 }))).message).toMatch(
			RE_INVALID
		);
	});

	test("validates like the Ryu tool: the body does not run on bad input", async () => {
		let ran = 0;
		const counted = defineTool({
			id: "counted",
			name: "Counted",
			run: () => {
				ran += 1;
				return Promise.resolve("ok");
			},
			schema: weather.schema,
		});
		const made = toMastraTool(counted, { createTool });
		// Mastra's own check accepts any object and refuses everything else.
		const check = made.inputSchema["~standard"].validate;
		expect(await check({ anything: 1 })).toEqual({ value: { anything: 1 } });
		expect((await check("text")).issues?.length).toBe(1);
		expect((await check([1])).issues?.length).toBe(1);
		expect((await failure(made.execute({}))).message).toMatch(RE_MISSING_CITY);
		expect(ran).toBe(0);
		expect(await made.execute({ city: "Singapore" })).toBe("ok");
		expect(ran).toBe(1);
	});

	test("passes Mastra's abort signal and the caller's context to the tool", async () => {
		const seen: RunnableContext[] = [];
		const probe = defineTool({
			id: "probe",
			name: "Probe",
			run: (_input, ctx) => {
				seen.push(ctx);
				return Promise.resolve("done");
			},
			schema,
		});
		const controller = new AbortController();
		const gateway: RunnableContext["gateway"] = {
			chat: () => Promise.reject(new Error("not used")),
			stream: () => {
				throw new Error("not used");
			},
		};
		const made = toMastraTool(probe, {
			context: { gateway, sessionId: "s1" },
			createTool,
		});
		await made.execute({}, { abortSignal: controller.signal });
		expect(seen[0]?.signal).toBe(controller.signal);
		expect(seen[0]?.gateway).toBe(gateway);
		expect(seen[0]?.sessionId).toBe("s1");
	});

	test("without a context ctx.gateway says how to pass one", async () => {
		const asks = defineTool({
			id: "asks",
			name: "Asks",
			run: (_input, ctx) => ctx.gateway.chat([]),
			schema,
		});
		const made = toMastraTool(asks, { createTool });
		expect((await failure(made.execute({}))).message).toMatch(RE_NO_CONTEXT);
	});

	test("a failure reaches Mastra as a thrown error without a secret", async () => {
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
		const error = await failure(
			toMastraTool(leaky, { createTool }).execute({})
		);
		expect(error.message).toContain("upstream said no");
		expect(error.message).not.toContain(CORE_TOKEN);
		expect(error.message).not.toContain("abc.def-123");
		expect(error.message).not.toContain("hunter2");
		expect(error.message).toContain("<redacted>");
	});

	test("an error without a secret keeps its identity", async () => {
		const abort = new DOMException("stopped", "AbortError");
		const stops = defineTool({
			id: "stops",
			name: "Stops",
			run: () => Promise.reject(abort),
			schema,
		});
		const run = toMastraTool(stops, { createTool }).execute({});
		expect(await run.catch((error: unknown) => error)).toBe(abort);
	});
});

describe("a remote reference stays governed by Core", () => {
	test("the call goes to Core's tools/call with the agent id", async () => {
		const calls: { authorization: string | null; body: unknown }[] = [];
		const core = Bun.serve({
			fetch: async (request) => {
				calls.push({
					authorization: request.headers.get("authorization"),
					body: await request.json(),
				});
				return Response.json({ ok: true, output: { sent: 1 } });
			},
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const made = toMastraTool(ryuTool("composio.GMAIL_SEND"), {
				core: {
					agentId: "agent-1",
					baseUrl: `http://127.0.0.1:${core.port}/`,
					token: CORE_TOKEN,
					userId: "user-9",
				},
				createTool,
			});
			expect(made.id).toBe("GMAIL_SEND");
			expect(await made.execute({ to: "a@example.test" })).toEqual({ sent: 1 });
			expect(calls).toEqual([
				{
					authorization: `Bearer ${CORE_TOKEN}`,
					body: {
						agent_id: "agent-1",
						arguments: { to: "a@example.test" },
						tool: "composio.GMAIL_SEND",
						user_id: "user-9",
					},
				},
			]);
		} finally {
			await core.stop(true);
		}
	});

	test("Core's refusal comes back as an error without the token", async () => {
		const core = Bun.serve({
			fetch: () =>
				new Response(`denied for Bearer ${CORE_TOKEN}`, { status: 403 }),
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const made = toMastraTool(ryuTool("composio.GMAIL_SEND"), {
				core: {
					agentId: "agent-1",
					baseUrl: `http://127.0.0.1:${core.port}`,
					token: CORE_TOKEN,
				},
				createTool,
			});
			const error = await failure(made.execute({}));
			expect(error.message).toContain("Core tools/call 403");
			expect(error.message).not.toContain(CORE_TOKEN);
		} finally {
			await core.stop(true);
		}
	});

	test("a remote reference without an agent id is refused when built", () => {
		expect(() =>
			toMastraTool(ryuTool("composio.GMAIL_SEND"), { createTool })
		).toThrow(RE_AGENT_ID);
	});
});

describe("fromMastraTool", () => {
	const calls: unknown[][] = [];
	const mastraTool = {
		description: "Look up an order.",
		execute: (...args: unknown[]) => {
			calls.push(args);
			return Promise.resolve({ status: "shipped" });
		},
		id: "lookup_order",
		inputSchema: z.object({ orderId: z.string() }),
		title: "Lookup order",
	};

	test("becomes a Ryu tool with the Mastra tool's id, text and schema", () => {
		const tool = fromMastraTool(mastraTool);
		expect(tool.kind).toBe("tool");
		expect(tool.id).toBe("lookup_order");
		expect(tool.name).toBe("Lookup order");
		expect(tool.description).toBe("Look up an order.");
		expect(tool.schema.type).toBe("object");
		expect(tool.schema.required).toEqual(["orderId"]);
		expect(Object.keys(tool.schema.properties)).toEqual(["orderId"]);
		expect(fromMastraTool(mastraTool, { id: "orders" }).id).toBe("orders");
	});

	test("maps requireApproval to needsApproval and never drops it", () => {
		const base = { execute: mastraTool.execute, id: "t" };
		expect(fromMastraTool(base).needsApproval).toBeUndefined();
		expect(
			fromMastraTool({ ...base, requireApproval: false }).needsApproval
		).toBeUndefined();
		expect(
			fromMastraTool({ ...base, requireApproval: true }).needsApproval
		).toBe(true);
		// A per call decision becomes "always", because Ryu's flag is static.
		expect(
			fromMastraTool({ ...base, requireApproval: () => false }).needsApproval
		).toBe(true);
		expect(
			fromMastraTool({ ...base, needsApprovalFn: () => false }).needsApproval
		).toBe(true);
		expect(fromMastraTool(base, { needsApproval: true }).needsApproval).toBe(
			true
		);
		// The option can add approval, not remove it.
		expect(
			fromMastraTool(
				{ ...base, requireApproval: true },
				{ needsApproval: false }
			).needsApproval
		).toBe(true);
	});

	test("runs through the SDK agent's tool path with the abort signal", async () => {
		calls.length = 0;
		const controller = new AbortController();
		const tools = { lookup: fromMastraTool(mastraTool) };
		const result = await executeTool("lookup", '{"orderId":"o-1"}', tools, {
			coreBaseUrl: "http://127.0.0.1:1",
			runnableContext: {
				gateway: {
					chat: () => Promise.reject(new Error("not used")),
					stream: () => {
						throw new Error("not used");
					},
				},
				signal: controller.signal,
			},
		});
		expect(result.output).toEqual({ status: "shipped" });
		expect(calls).toEqual([
			[{ orderId: "o-1" }, { abortSignal: controller.signal }],
		]);
	});

	test("Mastra's validation error object becomes a thrown error", async () => {
		const tool = fromMastraTool({
			execute: () =>
				Promise.resolve({
					error: true,
					message: "orderId: expected string",
					validationErrors: { errors: [], fields: {} },
				}),
			id: "strict",
		});
		const ctx: RunnableContext = { gateway: Object.create(null) };
		const error = await failure(tool.run({}, ctx));
		expect(error.message).toBe(
			'[ryu-sdk] Tool "strict" input is invalid: orderId: expected string'
		);
	});

	test("is in process only: no code body, and packing refuses it", () => {
		const tool = fromMastraTool(mastraTool);
		expect(tool.inProcessOnly).toBe(true);
		expect(tool.code).toBe("");
		expect(() => inlineToolRunnable(tool)).toThrow(RE_IN_PROCESS);
		// A tool written with defineTool still packs.
		expect(inlineToolRunnable(weather).config?.backend).toBe("inline_js");
	});

	test("reads a JSON Schema, accepts a schema option, refuses the unreadable", () => {
		const json = {
			properties: { q: { type: "string" } },
			type: "object",
		};
		const base = { execute: mastraTool.execute, id: "t" };
		expect(
			fromMastraTool({ ...base, inputSchema: json }).schema.properties
		).toEqual({ q: { type: "string" } });
		expect(fromMastraTool(base).schema).toEqual({
			additionalProperties: true,
			properties: {},
			type: "object",
		});
		const opaque = {
			"~standard": { validate: () => ({ value: {} }), vendor: "x", version: 1 },
		};
		expect(() => fromMastraTool({ ...base, inputSchema: opaque })).toThrow(
			RE_NO_SCHEMA
		);
		expect(
			fromMastraTool({ ...base, inputSchema: opaque }, { schema: json }).schema
				.properties
		).toEqual({ q: { type: "string" } });
	});
});
