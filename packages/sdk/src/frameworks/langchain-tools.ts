/**
 * Tools between Ryu and LangChain JS, in both directions
 * (`@ryuhq/sdk/langchain`).
 *
 *   import { createAgent, humanInTheLoopMiddleware, tool } from "langchain";
 *   import { toLangChainTools } from "@ryuhq/sdk/langchain";
 *
 *   const ryu = toLangChainTools({ weather, refund }, { tool });
 *   const agent = createAgent({
 *     model,
 *     tools: ryu.tools,
 *     middleware: [humanInTheLoopMiddleware({ interruptOn: ryu.interruptOn })],
 *     checkpointer,
 *   });
 *
 * `tool` is passed in, so the tools are built by the app's installed
 * LangChain and this module imports nothing from it.
 *
 * Approval. A LangChain tool has no approval flag: LangChain pauses a tool
 * call only through its human in the loop middleware. So the result is never
 * a bare list. It carries `interruptOn`, the middleware entries for every
 * tool that needs approval, and a tool that needs approval refuses to run
 * until `interruptOn` has been read. In the other direction pass the app's
 * own `interruptOn` map to `fromLangChainTool`, so the flag comes along.
 *
 * Governance. A Ryu tool that runs in process inside LangChain runs with
 * that process's rights and is not governed by Core. Only a remote reference
 * (`ryuTool(id)` with `core.agentId`) keeps Core's approvals and audit,
 * because its call still goes to Core. Names match `langchain` 1.6.
 */

import type { RunnableContext } from "../runnable/runnable-types.ts";
import type { ToolInput } from "../runnable/tool.ts";
import type { JsonSchemaObject, SchemaLike } from "../schema/json-schema.ts";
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

/** The second argument LangChain hands to a tool function. */
export interface LangChainToolConfig {
	/** LangChain's abort signal for the run. */
	signal?: AbortSignal;
}

/** The function the adapter passes to `tool`. It returns the result as text. */
export type LangChainToolFunc = (
	input: unknown,
	config?: LangChainToolConfig
) => Promise<string>;

/** The fields the adapter passes to `tool`. */
export interface LangChainToolFields {
	/** Shown to the model. */
	description: string;
	/** The model facing tool name. */
	name: string;
	/** The Ryu tool's input as a JSON Schema object. */
	schema: JsonSchemaObject;
}

/**
 * `tool` from the app's own `langchain` (or `@langchain/core/tools`). Typed
 * by its result only; it is called with a {@link LangChainToolFunc} and
 * {@link LangChainToolFields}.
 */
export type LangChainToolFactory<TTool> = (func: never, fields: never) => TTool;

/** One `interruptOn` entry of LangChain's human in the loop middleware. */
export interface RyuInterruptOn {
	/** Ryu approval is yes or no, so a reviewer may approve or reject. */
	allowedDecisions: ("approve" | "reject")[];
	/** Shown to the reviewer. */
	description: string;
}

/** Options of {@link toLangChainTools}. */
export interface ToLangChainToolsOptions<TTool> extends ToolBridgeOptions {
	/** `tool` from `langchain`. */
	tool: LangChainToolFactory<TTool>;
}

/** Options of {@link toLangChainTool}. */
export interface ToLangChainToolOptions<TTool>
	extends ToLangChainToolsOptions<TTool> {
	/** The model facing name. Defaults to the tool's id. */
	name?: string;
}

/**
 * Ryu tools as LangChain tools, with the approval entries they need.
 *
 * NOT a list on purpose: a tool that needs approval must not reach an agent
 * without `interruptOn` wired into `humanInTheLoopMiddleware`.
 */
export interface RyuLangChainTools<TTool> {
	/** Names of the tools that need approval. Empty when none does. */
	readonly approvalNames: readonly string[];
	/**
	 * Pass to `humanInTheLoopMiddleware({ interruptOn })`. One entry per tool
	 * that needs approval. Reading it arms those tools: until it is read, each
	 * of them refuses to run. It is a getter that a spread or `JSON.stringify`
	 * does not read, so pass it on by name.
	 */
	readonly interruptOn: Record<string, RyuInterruptOn>;
	/** Pass to `createAgent({ tools })` or `model.bindTools`. */
	readonly tools: TTool[];
}

/** One Ryu tool as a LangChain tool, with its approval entry when it has one. */
export interface RyuLangChainTool<TTool> {
	/** Empty when the tool needs no approval. Same rule as {@link RyuLangChainTools.interruptOn}. */
	readonly interruptOn: Record<string, RyuInterruptOn>;
	/** The model facing name. */
	readonly name: string;
	/** True when the tool needs approval. */
	readonly needsApproval: boolean;
	/** The LangChain tool. */
	readonly tool: TTool;
}

interface ApprovalGate {
	taken: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function signalOf(config: unknown): AbortSignal | undefined {
	const signal = isRecord(config) ? config.signal : undefined;
	return signal instanceof AbortSignal ? signal : undefined;
}

function asText(output: unknown): string {
	return typeof output === "string" ? output : (JSON.stringify(output) ?? "");
}

function buildLangChainTool<TTool>(
	tool: RyuTool,
	name: string,
	options: ToLangChainToolsOptions<TTool>,
	gate: ApprovalGate | undefined
): TTool {
	assertModelToolName(name);
	const run = createToolRunner(tool, name, options);
	const func: LangChainToolFunc = async (input, config) => {
		if (gate && !gate.taken) {
			throw new Error(
				`[ryu-sdk] the tool "${name}" needs approval and was not run. Pass the adapter's interruptOn entries to humanInTheLoopMiddleware({ interruptOn }) and give the agent a checkpointer, so LangChain asks before the tool runs.`
			);
		}
		return asText(await run(input, signalOf(config)));
	};
	const fields: LangChainToolFields = {
		description: bridgeDescription(tool),
		name,
		schema: bridgeJsonSchema(tool),
	};
	return callFactory(options.tool, "{ tool } from langchain", [func, fields]);
}

function interruptEntry(name: string): RyuInterruptOn {
	return {
		allowedDecisions: ["approve", "reject"],
		description: `The agent requested permission to run ${name}.`,
	};
}

interface Built<TTool> {
	approvalNames: string[];
	take: () => Record<string, RyuInterruptOn>;
	tools: TTool[];
}

function build<TTool>(
	named: [string, RyuTool][],
	options: ToLangChainToolsOptions<TTool>
): Built<TTool> {
	const gate: ApprovalGate = { taken: false };
	const entries: Record<string, RyuInterruptOn> = {};
	const tools: TTool[] = [];
	for (const [name, tool] of named) {
		const gated = bridgeNeedsApproval(tool, options.approval);
		if (gated) {
			entries[name] = interruptEntry(name);
		}
		tools.push(
			buildLangChainTool(tool, name, options, gated ? gate : undefined)
		);
	}
	const take = () => {
		gate.taken = true;
		return structuredClone(entries);
	};
	return { approvalNames: Object.keys(entries), take, tools };
}

/**
 * Holds `interruptOn` as a getter on the prototype, so only a deliberate read
 * arms the tools. A spread, `JSON.stringify` or a log of the result does not
 * read it, and a copy made that way has no `interruptOn` at all.
 */
class ApprovalEntries {
	readonly #take: () => Record<string, RyuInterruptOn>;

	constructor(take: () => Record<string, RyuInterruptOn>) {
		this.#take = take;
	}

	get interruptOn(): Record<string, RyuInterruptOn> {
		return this.#take();
	}
}

class ToolSet<TTool>
	extends ApprovalEntries
	implements RyuLangChainTools<TTool>
{
	readonly approvalNames: readonly string[];
	readonly tools: TTool[];

	constructor(built: Built<TTool>) {
		super(built.take);
		this.approvalNames = built.approvalNames;
		this.tools = built.tools;
	}
}

class OneTool<TTool>
	extends ApprovalEntries
	implements RyuLangChainTool<TTool>
{
	readonly name: string;
	readonly needsApproval: boolean;
	readonly tool: TTool;

	constructor(name: string, tool: TTool, built: Built<TTool>) {
		super(built.take);
		this.name = name;
		this.needsApproval = built.approvalNames.length > 0;
		this.tool = tool;
	}
}

/**
 * Turn Ryu tools, Actions and remote references into LangChain tools. A
 * record keeps its keys as the tool names; a list is named by each tool's id.
 *
 * The result holds `tools` and `interruptOn`. Wire both, as the example at
 * the top of this file shows. A tool that needs approval throws instead of
 * running while `interruptOn` has never been read.
 */
export function toLangChainTools<TTool>(
	tools: RyuToolsInput,
	options: ToLangChainToolsOptions<TTool>
): RyuLangChainTools<TTool> {
	return new ToolSet(build(namedTools(tools), options));
}

/** {@link toLangChainTools} for one tool. Same approval rule. */
export function toLangChainTool<TTool>(
	tool: RyuTool,
	options: ToLangChainToolOptions<TTool>
): RyuLangChainTool<TTool> {
	const [first] = namedTools([tool]);
	const name = options.name ?? first?.[0] ?? "";
	const built = build([[name, tool]], options);
	const [made] = built.tools;
	if (made === undefined) {
		throw new Error(`[ryu-sdk] the tool "${name}" could not be built.`);
	}
	return new OneTool(name, made, built);
}

/** The parts of a LangChain tool {@link fromLangChainTool} reads. */
export interface LangChainToolLike {
	description?: string;
	invoke: (...args: never[]) => unknown;
	name: string;
	schema?: unknown;
}

/** Options of {@link fromLangChainTool}. */
export interface FromLangChainToolOptions {
	/** The Ryu tool id. Defaults to the LangChain tool's name. */
	id?: string;
	/**
	 * The app's `interruptOn` map of `humanInTheLoopMiddleware`. When it holds
	 * `true` or a config for this tool's name, the Ryu tool needs approval.
	 */
	interruptOn?: Readonly<Record<string, unknown>>;
	/** Force approval. It can only add approval, never remove it. */
	needsApproval?: boolean;
	/** The input schema, when the LangChain tool's own cannot be read. */
	schema?: SchemaLike;
}

function interruptsOn(
	map: Readonly<Record<string, unknown>> | undefined,
	name: string
): boolean {
	const entry = map && Object.hasOwn(map, name) ? map[name] : undefined;
	// `true` and a config object (also one with a `when` predicate) pause.
	return entry === true || isRecord(entry);
}

/**
 * Turn a LangChain tool into a Ryu tool for an in process SDK `Agent`.
 *
 * A LangChain tool carries no approval flag, so pass `interruptOn` (the map
 * the app gives to `humanInTheLoopMiddleware`) or `needsApproval`. The result
 * closes over the app's code, so it is in process only: it has no `code` body
 * and cannot be packed into a plugin. It runs with this process's rights and
 * is not governed by Core.
 */
export function fromLangChainTool(
	tool: LangChainToolLike,
	options: FromLangChainToolOptions = {}
): InProcessTool {
	const invoke = tool.invoke;
	if (typeof tool.name !== "string" || typeof invoke !== "function") {
		throw new Error(
			"[ryu-sdk] fromLangChainTool needs a LangChain tool with a name and an invoke method."
		);
	}
	return inProcessTool({
		description: tool.description,
		id: options.id ?? tool.name,
		name: tool.name,
		needsApproval:
			options.needsApproval === true ||
			interruptsOn(options.interruptOn, tool.name),
		run: async (input: ToolInput, ctx: RunnableContext) => {
			const config: LangChainToolConfig = { signal: ctx.signal };
			const result: unknown = await Reflect.apply(invoke, tool, [
				input,
				config,
			]);
			return result;
		},
		schema: foreignToolSchema(options.schema ?? tool.schema, tool.name),
	});
}
