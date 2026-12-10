/**
 * Tools between Ryu and Mastra, in both directions (`@ryuhq/sdk/mastra`).
 *
 *   import { createTool } from "@mastra/core/tools";
 *   import { toMastraTools } from "@ryuhq/sdk/mastra";
 *
 *   const tools = toMastraTools({ weather, refund }, { createTool });
 *   const agent = new Agent({ id: "support", model: ryuModel("gpt-4o"), tools });
 *
 * `createTool` is passed in, so the tools are built by the app's installed
 * Mastra and this module imports nothing from it. Approval is mapped in both
 * directions and never dropped: a Ryu tool or Action with `needsApproval`
 * becomes a Mastra tool with `requireApproval: true`, and a Mastra tool with
 * `requireApproval` becomes a Ryu tool with `needsApproval: true`.
 *
 * Governance. A Ryu tool that runs in process inside Mastra runs with that
 * process's rights and is not governed by Core. Only a remote reference
 * (`ryuTool(id)` with `core.agentId`) keeps Core's approvals and audit,
 * because its call still goes to Core. Names match `@mastra/core` 1.86.
 */

import type { RunnableContext } from "../runnable/runnable-types.ts";
import type { ToolInput } from "../runnable/tool.ts";
import type { JsonSchemaObject, SchemaLike } from "../schema/json-schema.ts";
import type { StandardSchemaWithJsonSchema } from "../schema/standard-schema.ts";
import {
	assertModelToolName,
	bridgeDescription,
	bridgeJsonSchema,
	bridgeNeedsApproval,
	callFactory,
	createToolRunner,
	foreignToolSchema,
	type InProcessTool,
	inProcessTool,
	namedTools,
	type RyuTool,
	type RyuToolsInput,
	type ToolBridgeOptions,
} from "./tool-bridge.ts";

/** The second argument Mastra hands to a tool's `execute`. */
export interface MastraToolContext {
	/** Mastra's abort signal for the run. */
	abortSignal?: AbortSignal;
}

/** The `inputSchema` form Mastra documents: a Standard JSON Schema. */
export type MastraInputSchema = StandardSchemaWithJsonSchema<
	ToolInput,
	ToolInput
>;

/** What the adapter passes to `createTool`. */
export interface MastraToolConfig {
	/** Shown to the model. */
	description: string;
	/** Runs the Ryu tool. A failure is thrown, as Mastra expects. */
	execute: (
		inputData: unknown,
		context?: MastraToolContext
	) => Promise<unknown>;
	/** The model facing tool name. */
	id: string;
	/** The Ryu tool's input, described as JSON Schema. */
	inputSchema: MastraInputSchema;
	/** Always set. True when the Ryu tool needs approval. */
	requireApproval: boolean;
}

/**
 * `createTool` from the app's own `@mastra/core/tools`. Typed by its result
 * only; it is called with one {@link MastraToolConfig}.
 */
export type MastraCreateTool<TTool> = (config: never) => TTool;

/** Options of {@link toMastraTools}. */
export interface ToMastraToolsOptions<TTool> extends ToolBridgeOptions {
	/** `createTool` from `@mastra/core/tools`. */
	createTool: MastraCreateTool<TTool>;
}

/** Options of {@link toMastraTool}. */
export interface ToMastraToolOptions<TTool>
	extends ToMastraToolsOptions<TTool> {
	/** The model facing name. Defaults to the tool's id. */
	name?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * The schema Mastra shows to the model. Its `validate` accepts any object and
 * leaves the checks to the Ryu tool's own `run`, so a call is valid in Mastra
 * exactly when it is valid in a Ryu agent.
 */
function describedSchema(schema: JsonSchemaObject): MastraInputSchema {
	return {
		"~standard": {
			jsonSchema: {
				input: () => structuredClone(schema),
				output: () => structuredClone(schema),
			},
			validate: (value) =>
				isRecord(value) && !Array.isArray(value)
					? { value }
					: { issues: [{ message: "Tool input must be an object." }] },
			vendor: "ryu",
			version: 1,
		},
	};
}

function buildMastraTool<TTool>(
	tool: RyuTool,
	name: string,
	options: ToMastraToolsOptions<TTool>
): TTool {
	assertModelToolName(name);
	const run = createToolRunner(tool, name, options);
	const config: MastraToolConfig = {
		description: bridgeDescription(tool),
		execute: (inputData, context) => run(inputData, context?.abortSignal),
		id: name,
		inputSchema: describedSchema(bridgeJsonSchema(tool)),
		requireApproval: bridgeNeedsApproval(tool, options.approval),
	};
	return callFactory(
		options.createTool,
		"{ createTool } from @mastra/core/tools",
		[config]
	);
}

/**
 * Turn one Ryu tool, Action or remote reference into a Mastra tool.
 *
 * `requireApproval` is true when the tool has `needsApproval` (or the
 * `approval` policy adds it), so Mastra pauses the run before `execute`.
 */
export function toMastraTool<TTool>(
	tool: RyuTool,
	options: ToMastraToolOptions<TTool>
): TTool {
	const [first] = namedTools([tool]);
	return buildMastraTool(tool, options.name ?? first?.[0] ?? "", options);
}

/**
 * Turn Ryu tools into the record a Mastra `Agent` takes as `tools`. A record
 * keeps its keys as the tool names; a list is named by each tool's id.
 */
export function toMastraTools<TTool>(
	tools: RyuToolsInput,
	options: ToMastraToolsOptions<TTool>
): Record<string, TTool> {
	const out: Record<string, TTool> = {};
	for (const [name, tool] of namedTools(tools)) {
		out[name] = buildMastraTool(tool, name, options);
	}
	return out;
}

/** The parts of a Mastra tool {@link fromMastraTool} reads. */
export interface MastraToolLike {
	description?: string;
	execute?: (...args: never[]) => unknown;
	id: string;
	inputSchema?: unknown;
	/** Set by Mastra when approval is decided per call. */
	needsApprovalFn?: unknown;
	requireApproval?: unknown;
	title?: string;
}

/** Options of {@link fromMastraTool}. */
export interface FromMastraToolOptions {
	/** The Ryu tool id. Defaults to the Mastra tool's id. */
	id?: string;
	/** Force approval. It can only add approval, never remove it. */
	needsApproval?: boolean;
	/** The input schema, when the Mastra tool's own cannot be read. */
	schema?: SchemaLike;
}

function mastraNeedsApproval(tool: MastraToolLike): boolean {
	// A function decides per call. Ryu's flag is static, so it becomes "always".
	return (
		tool.requireApproval === true ||
		typeof tool.requireApproval === "function" ||
		typeof tool.needsApprovalFn === "function"
	);
}

function isMastraValidationError(
	value: unknown
): value is { message?: unknown } {
	return isRecord(value) && value.error === true && "validationErrors" in value;
}

/**
 * Turn a Mastra tool into a Ryu tool for an in process SDK `Agent`.
 *
 * `needsApproval` is true when the Mastra tool has `requireApproval` (true or
 * a function) or `needsApprovalFn`. The result closes over the app's code, so
 * it is in process only: it has no `code` body and cannot be packed into a
 * plugin. It runs with this process's rights and is not governed by Core.
 */
export function fromMastraTool(
	tool: MastraToolLike,
	options: FromMastraToolOptions = {}
): InProcessTool {
	const execute = tool.execute;
	if (typeof tool.id !== "string" || typeof execute !== "function") {
		throw new Error(
			"[ryu-sdk] fromMastraTool needs a Mastra tool with an id and an execute function."
		);
	}
	const id = options.id ?? tool.id;
	return inProcessTool({
		description: tool.description,
		id,
		name: tool.title ?? tool.id,
		needsApproval: options.needsApproval === true || mastraNeedsApproval(tool),
		run: async (input: ToolInput, ctx: RunnableContext) => {
			const context: MastraToolContext = { abortSignal: ctx.signal };
			const result: unknown = await Reflect.apply(execute, tool, [
				input,
				context,
			]);
			if (isMastraValidationError(result)) {
				const reason =
					typeof result.message === "string" ? result.message : "see the tool";
				throw new Error(`[ryu-sdk] Tool "${id}" input is invalid: ${reason}`);
			}
			return result;
		},
		schema: foreignToolSchema(options.schema ?? tool.inputSchema, tool.id),
	});
}
