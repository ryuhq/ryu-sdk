/**
 * Shared core of the framework tool adapters (`@ryuhq/sdk/mastra`,
 * `@ryuhq/sdk/langchain`): which Ryu tools they accept, when a tool needs
 * approval, how a tool runs inside another framework, and how a tool of
 * another framework becomes a Ryu tool.
 *
 * Governance. A Ryu tool that runs in process inside another framework runs
 * with that process's rights and is NOT governed by Core: no allowlist, no
 * Core approval, no audit entry. Only a remote reference (`ryuTool(id)` with
 * `core.agentId`) stays governed, because its call goes to Core's
 * `POST /api/mcp/tools/call`, which applies the agent's rules.
 *
 * Pure TypeScript like `gateway-target.ts`: nothing here loads the native
 * addon, and the SDK's other modules are imported as types only.
 */

import type {
	AgentTool,
	RemoteToolCallBody,
	RemoteToolRef,
} from "../agent/tools.ts";
import { resolveCoreToken, resolveCoreUrl } from "../core-env.ts";
import { primitiveJsonObjectSchema } from "../runnable/primitive-contracts.ts";
import type {
	GatewayClient,
	RunnableContext,
} from "../runnable/runnable-types.ts";
import type { ToolInput, ToolRunnable, ToolSchema } from "../runnable/tool.ts";
import { type JsonSchemaObject, toJsonSchema } from "../schema/json-schema.ts";
import { isStandardSchema } from "../schema/standard-schema.ts";
import { ENV_GATEWAY_TOKEN } from "./gateway-target.ts";

/** A Ryu tool the adapters accept: a tool, an Action or a remote reference. */
export type RyuTool = AgentTool;

/** Ryu tools as a record (the key is the model facing name) or as a list. */
export type RyuToolsInput =
	| Readonly<Record<string, RyuTool>>
	| readonly RyuTool[];

/**
 * Which tools need approval in the other framework. It can only add approval.
 *
 * - `"declared"` (default): every tool whose `needsApproval` is true.
 * - `"mutations"`: also every Action that declares `effect: "mutate"`.
 * - `"all"`: every tool.
 */
export type RyuApprovalPolicy = "all" | "declared" | "mutations";

/** Where a remote tool reference is executed. */
export interface RyuCoreTarget {
	/** The Core agent whose rules govern the call. Required. */
	agentId: string;
	/** Core base URL. Defaults to `RYU_CORE_URL`, then the local node. */
	baseUrl?: string;
	/** Core token. Defaults to `RYU_CORE_TOKEN`, then `RYU_TOKEN`. */
	token?: string;
	/** Selects the connected account of a Composio tool. */
	userId?: string;
}

/** Options every `toMastra*` and `toLangChain*` helper takes. */
export interface ToolBridgeOptions {
	/** Which tools need approval. Defaults to `"declared"`. */
	approval?: RyuApprovalPolicy;
	/**
	 * The context handed to each tool's `run`. Needed only by a tool that calls
	 * `ctx.gateway`: pass `{ gateway: defineModel("<model id>") }` with
	 * `defineModel` from `@ryuhq/sdk/model`. Without it `ctx.gateway` throws.
	 */
	context?: RunnableContext;
	/** Core connection for remote references made with `ryuTool(id)`. */
	core?: RyuCoreTarget;
}

/** Runs one tool call. The signal is the other framework's abort signal. */
export type ToolRunner = (
	input: unknown,
	signal?: AbortSignal
) => Promise<unknown>;

const TRAILING_SLASHES = /\/+$/;
const URL_USERINFO = /(\/\/)[^/@\s]+@/g;
const BEARER_VALUE = /(Bearer\s+)[\w.~+/=-]+/gi;
const NOT_NAME_SAFE = /[^A-Za-z0-9_-]/g;
const MODEL_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const REDACTED = "<redacted>";
const MIN_SECRET_LENGTH = 4;
const MAX_CAUSE_DEPTH = 5;
const MAX_REPLY_TEXT = 500;
const PERMISSIVE_OBJECT_SCHEMA: JsonSchemaObject = {
	additionalProperties: true,
	type: "object",
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** True for a reference made with `ryuTool(id)`. */
export function isRemoteTool(tool: RyuTool): tool is RemoteToolRef {
	return tool.kind === "remote";
}

function isMutatingAction(tool: RyuTool): boolean {
	return (
		isRecord(tool) &&
		Reflect.get(tool, "action") === true &&
		Reflect.get(tool, "effect") === "mutate"
	);
}

/** Whether `tool` needs approval under `policy`. Never false for a flagged tool. */
export function bridgeNeedsApproval(
	tool: RyuTool,
	policy: RyuApprovalPolicy = "declared"
): boolean {
	if (policy === "all" || tool.needsApproval === true) {
		return true;
	}
	return policy === "mutations" && isMutatingAction(tool);
}

/** The description the other framework shows to the model. */
export function bridgeDescription(tool: RyuTool): string {
	if (isRemoteTool(tool)) {
		return tool.description ?? `The Ryu tool ${tool.id}.`;
	}
	return tool.description ?? tool.name;
}

/** The tool's input as a detached JSON Schema object. */
export function bridgeJsonSchema(tool: RyuTool): JsonSchemaObject {
	if (isRemoteTool(tool)) {
		return toJsonSchema(tool.parameters ?? PERMISSIVE_OBJECT_SCHEMA);
	}
	return toJsonSchema(primitiveJsonObjectSchema.parse(tool.schema));
}

/**
 * Pair every tool with its name. A record keeps its keys. In a list a tool is
 * named by its id; a remote reference by the last segment of its id.
 */
export function namedTools(tools: RyuToolsInput): [string, RyuTool][] {
	if (!Array.isArray(tools)) {
		return Object.entries(tools);
	}
	const named: [string, RyuTool][] = [];
	const seen = new Set<string>();
	for (const tool of tools) {
		const name = isRemoteTool(tool)
			? (tool.id.split(".").at(-1) ?? tool.id).replace(NOT_NAME_SAFE, "_")
			: tool.id;
		if (seen.has(name)) {
			throw new Error(
				`[ryu-sdk] two tools share the name "${name}". Pass a record to name them yourself.`
			);
		}
		seen.add(name);
		named.push([name, tool]);
	}
	return named;
}

/** Throw unless `name` is a name every OpenAI compatible model accepts. */
export function assertModelToolName(name: string): void {
	if (!MODEL_TOOL_NAME.test(name)) {
		throw new Error(
			`[ryu-sdk] the tool name "${name}" must be 1 to 64 characters of A-Z, a-z, 0-9, _ or -. Pass a record to choose the name.`
		);
	}
}

function readEnv(name: string): string | undefined {
	return globalThis.process?.env?.[name]?.trim() || undefined;
}

function redact(text: string, secrets: readonly (string | undefined)[]) {
	let out = text;
	for (const secret of secrets) {
		if (secret && secret.length >= MIN_SECRET_LENGTH) {
			out = out.split(secret).join(REDACTED);
		}
	}
	return out
		.replace(URL_USERINFO, `$1${REDACTED}@`)
		.replace(BEARER_VALUE, `$1${REDACTED}`);
}

function knownSecrets(core: RyuCoreTarget | undefined) {
	return [
		core?.token?.trim(),
		resolveCoreToken(),
		readEnv("RYU_CORE_TOKEN"),
		readEnv("RYU_TOKEN"),
		readEnv(ENV_GATEWAY_TOKEN),
	];
}

/**
 * The error the other framework may see. A tool failure is shown to the model
 * there, so a Core token, a Gateway key, a Bearer value or URL credentials in
 * the message (or in a cause) are replaced before it leaves. An error without
 * any of them is returned unchanged, so abort and interrupt errors keep their
 * identity.
 */
export function withoutSecrets(
	error: unknown,
	secrets: readonly (string | undefined)[]
): unknown {
	if (!(error instanceof Error)) {
		return typeof error === "string" ? redact(error, secrets) : error;
	}
	let dirty = false;
	let link: unknown = error;
	for (let depth = 0; depth < MAX_CAUSE_DEPTH && link !== undefined; depth++) {
		const text = link instanceof Error ? link.message : String(link);
		dirty ||= redact(text, secrets) !== text;
		link = link instanceof Error ? link.cause : undefined;
	}
	if (!dirty) {
		return error;
	}
	const safe = new Error(redact(error.message, secrets));
	safe.name = error.name;
	return safe;
}

function missingGateway(toolId: string): GatewayClient {
	const error = () =>
		new Error(
			`[ryu-sdk] tool "${toolId}" called ctx.gateway, but the adapter was given no context. Pass { context: { gateway: defineModel("<model id>") } } with defineModel from @ryuhq/sdk/model, so the call goes through the Ryu Gateway.`
		);
	return {
		chat: () => Promise.reject(error()),
		stream: () => {
			throw error();
		},
	};
}

async function callCore(
	ref: RemoteToolRef,
	input: unknown,
	core: RyuCoreTarget,
	signal: AbortSignal | undefined
): Promise<unknown> {
	const baseUrl = (core.baseUrl?.trim() || resolveCoreUrl()).replace(
		TRAILING_SLASHES,
		""
	);
	const token = core.token?.trim() || resolveCoreToken();
	const body: RemoteToolCallBody = {
		agent_id: core.agentId,
		arguments: JSON.parse(JSON.stringify(input ?? {})),
		tool: ref.id,
	};
	if (core.userId) {
		body.user_id = core.userId;
	}
	const headers = new Headers({ "content-type": "application/json" });
	if (token) {
		headers.set("authorization", `Bearer ${token}`);
	}
	const response = await fetch(`${baseUrl}/api/mcp/tools/call`, {
		body: JSON.stringify(body),
		headers,
		method: "POST",
		signal,
	});
	if (!response.ok) {
		const text = (await response.text().catch(() => "")).slice(
			0,
			MAX_REPLY_TEXT
		);
		throw new Error(
			`[ryu-sdk] Core tools/call ${response.status} for "${ref.id}"${text ? `: ${text}` : ""}`
		);
	}
	const reply: unknown = await response.json();
	if (isRecord(reply) && reply.ok === false) {
		const reason =
			typeof reply.error === "string" ? reply.error : "unknown error";
		throw new Error(`[ryu-sdk] tool "${ref.id}" failed: ${reason}`);
	}
	return isRecord(reply) ? reply.output : undefined;
}

/**
 * Build the function that runs `tool` for another framework. A local tool
 * runs through its own `run`, so its input is validated exactly as in a Ryu
 * agent. A remote reference is sent to Core and needs `options.core.agentId`;
 * a missing agent id throws here, when the adapter is built, not mid run.
 */
export function createToolRunner(
	tool: RyuTool,
	name: string,
	options: ToolBridgeOptions
): ToolRunner {
	const secrets = () => knownSecrets(options.core);
	if (isRemoteTool(tool)) {
		const core = options.core;
		if (!core?.agentId?.trim()) {
			throw new Error(
				`[ryu-sdk] the remote tool "${name}" (${tool.id}) needs core.agentId, so Core can govern the call.`
			);
		}
		return async (input, signal) => {
			try {
				return await callCore(tool, input, core, signal);
			} catch (error) {
				throw withoutSecrets(error, secrets());
			}
		};
	}
	const base: RunnableContext = options.context ?? {
		gateway: missingGateway(tool.id),
	};
	return async (input, signal) => {
		try {
			// SAFETY: tool.run validates the input against the tool's schema before
			// the implementation receives it, as it does in a Ryu agent.
			return await tool.run(input as ToolInput, {
				...base,
				signal: signal ?? base.signal,
			});
		} catch (error) {
			throw withoutSecrets(error, secrets());
		}
	};
}

/** A tool that wraps code of the app and so cannot ship in a plugin. */
export type InProcessTool = ToolRunnable & { readonly inProcessOnly: true };

/** What {@link inProcessTool} needs to build a Ryu tool. */
export interface InProcessToolSpec {
	description?: string;
	id: string;
	name: string;
	needsApproval: boolean;
	run: (input: ToolInput, ctx: RunnableContext) => Promise<unknown>;
	schema: ToolSchema;
}

/**
 * Build a Ryu tool around a tool of another framework. It has no `code` body
 * and carries `inProcessOnly`, so `inlineToolRunnable` (the one place a tool
 * is lowered into a plugin's `inline_js` entry) refuses it.
 */
export function inProcessTool(spec: InProcessToolSpec): InProcessTool {
	const tool: InProcessTool = {
		code: "",
		id: spec.id,
		inProcessOnly: true,
		kind: "tool",
		name: spec.name,
		run: spec.run,
		schema: spec.schema,
		...(spec.description === undefined
			? {}
			: { description: spec.description }),
		...(spec.needsApproval ? { needsApproval: true } : {}),
	};
	return tool;
}

/**
 * The input schema of another framework's tool as a Ryu `ToolSchema`. Reads a
 * Standard Schema that carries JSON Schema (zod 4.2 or later, arktype) or a
 * plain JSON Schema object. A tool without a schema takes any object.
 */
export function foreignToolSchema(
	schema: unknown,
	toolName: string
): ToolSchema {
	if (schema === undefined || schema === null) {
		return { additionalProperties: true, properties: {}, type: "object" };
	}
	let json: JsonSchemaObject;
	try {
		json = isStandardSchema(schema)
			? toJsonSchema(schema)
			: toJsonSchema(JSON.parse(JSON.stringify(schema)));
	} catch (cause) {
		throw new Error(
			`[ryu-sdk] the input schema of "${toolName}" cannot be read as JSON Schema. Pass { schema } with a JSON Schema object or a Standard Schema that carries one.`,
			{ cause }
		);
	}
	if (json.type !== "object") {
		throw new Error(
			`[ryu-sdk] the input schema of "${toolName}" must describe an object.`
		);
	}
	// SAFETY: the root is a JSON object schema of type "object"; `properties`
	// is defaulted, so the Core `ToolInfo.schema` shape always holds.
	return { properties: {}, ...json } as ToolSchema;
}

/**
 * Call a factory of the other framework (`createTool`, `tool`). The factory
 * is the app's own installed version, so it is typed by its result only and
 * receives exactly the documented arguments the adapter built.
 */
export function callFactory<TResult>(
	factory: (...args: never[]) => TResult,
	label: string,
	args: readonly unknown[]
): TResult {
	if (typeof factory !== "function") {
		throw new Error(
			`[ryu-sdk] pass ${label}, so the adapter builds tools with your installed version.`
		);
	}
	return Reflect.apply(factory, undefined, [...args]);
}
