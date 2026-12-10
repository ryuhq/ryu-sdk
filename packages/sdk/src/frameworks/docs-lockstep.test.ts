/**
 * Docs lockstep for the framework helpers. The "Switch from Mastra" and
 * "Switch from LangChain" pages and the README show code that imports from
 * `@ryuhq/sdk/mastra` and `@ryuhq/sdk/langchain`. This guard fails when a
 * page names an export, an option, a returned field or an environment
 * variable the helpers do not have, and when a page stops naming a tool
 * adapter, its options or the approval mapping. Filesystem only.
 *
 * The public SDK hub (`tools/mirror-sdk.sh`) carries this package and its
 * README but not the docs site, so the page checks run only where
 * `apps/fumadocs` exists. The README check runs everywhere.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ryuTool } from "../agent/tools.ts";
import { CORE_TOKEN_ENV_VARS } from "../core-env.ts";
import { RYU_NO_KEY } from "./gateway-target.ts";
import * as langchain from "./langchain.ts";
import * as mastra from "./mastra.ts";
import type { RyuApprovalPolicy } from "./tool-bridge.ts";

const REPO = join(import.meta.dir, "../../../..");
const DOCS_SITE = "apps/fumadocs";
const DOCS = `${DOCS_SITE}/content/docs/extend/develop/sdk`;
const HAS_DOCS_SITE = existsSync(join(REPO, DOCS_SITE));
const README = "packages/sdk/README.md";
const PAGES = {
	langchain: `${DOCS}/switch-from-langchain.mdx`,
	mastra: `${DOCS}/switch-from-mastra.mdx`,
} as const;
const ENTRIES: Record<string, Record<string, unknown>> = { langchain, mastra };

const RE_SDK_IMPORT =
	/import\s*\{([^}]+)\}\s*from\s*"@ryuhq\/sdk\/(mastra|langchain)"/g;
const RE_HELPER_NAME = /\bryu[A-Z][A-Za-z]+\b/g;
const RE_RYU_ENV = /\bRYU_[A-Z_]+\b/g;
const RE_TABLE_FIELD = /^\| `([A-Za-z.]+)` \|/gm;
const RE_NEXT_HEADING = /\n#{2,3} /;
const RE_SPACES = /\s+/g;
const HEADER_FIELDS = new Set(["headers", "defaultHeaders"]);
const MASTRA_TOOL_HELPERS = [
	mastra.toMastraTools,
	mastra.toMastraTool,
	mastra.fromMastraTool,
];
const LANGCHAIN_TOOL_HELPERS = [
	langchain.toLangChainTools,
	langchain.toLangChainTool,
	langchain.fromLangChainTool,
];
const APPROVAL_POLICIES: RyuApprovalPolicy[] = ["all", "declared", "mutations"];
/** The sentence both pages and the README owe the reader. */
const NOT_GOVERNED = "is not governed by Core";

function read(path: string): string {
	return readFileSync(join(REPO, path), "utf8");
}

function section(page: string, heading: string): string {
	const start = page.indexOf(`## ${heading}`);
	if (start === -1) {
		throw new Error(`the page has no section "${heading}"`);
	}
	const end = page.indexOf("\n## ", start + 1);
	return page.slice(start, end === -1 ? undefined : end);
}

/** A `###` part of a page, up to the next heading of level two or three. */
function subsection(page: string, heading: string): string {
	const start = page.indexOf(`\n### ${heading}\n`);
	if (start === -1) {
		throw new Error(`the page has no subsection "${heading}"`);
	}
	const rest = page.slice(start + 1);
	const end = rest.search(RE_NEXT_HEADING);
	return end === -1 ? rest : rest.slice(0, end);
}

function tableFields(text: string): string[] {
	return [...text.matchAll(RE_TABLE_FIELD)].map((match) => match[1] ?? "");
}

/** Dotted field paths of a helper result. A headers map counts as one field. */
function fieldPaths(value: object, prefix = ""): string[] {
	return Object.entries(value).flatMap(([key, child]) =>
		child !== null && typeof child === "object" && !HEADER_FIELDS.has(key)
			? fieldPaths(child, `${prefix}${key}.`)
			: [`${prefix}${key}`]
	);
}

describe("the SDK README and the framework helpers", () => {
	test("the README names both helpers with their entry points", () => {
		const readme = read(README);
		expect(readme).toContain("`@ryuhq/sdk/mastra`");
		expect(readme).toContain("`@ryuhq/sdk/langchain`");
		expect(readme).toContain(`${mastra.ryuModel.name}("gpt-4o")`);
		expect(readme).toContain(`${langchain.ryuChatOpenAI.name}("gpt-4o")`);
	});

	test("the README names every tool adapter and the governance rule", () => {
		const readme = read(README);
		for (const helper of [...MASTRA_TOOL_HELPERS, ...LANGCHAIN_TOOL_HELPERS]) {
			expect(readme, helper.name).toContain(`\`${helper.name}`);
		}
		expect(readme).toContain(NOT_GOVERNED);
		expect(readme).toContain(`\`${ryuTool.name}(id)\``);
		expect(readme).toContain("`requireApproval`");
		expect(readme).toContain("`interruptOn`");
	});
});

const describeDocs = describe.skipIf(!HAS_DOCS_SITE);

describeDocs("the switch pages name only what the helpers export", () => {
	test("every import from the two entry points resolves", () => {
		let imports = 0;
		for (const path of Object.values(PAGES)) {
			for (const match of read(path).matchAll(RE_SDK_IMPORT)) {
				const entry = ENTRIES[match[2] ?? ""];
				for (const name of (match[1] ?? "").split(",")) {
					imports += 1;
					expect(
						typeof entry?.[name.trim()],
						`${path} imports ${name.trim()} from @ryuhq/sdk/${match[2]}`
					).toBe("function");
				}
			}
		}
		// Two code samples on each of the two pages import a helper.
		expect(imports).toBeGreaterThanOrEqual(4);
	});

	test("every ryu helper name on the two pages is a real export", () => {
		// `ryuTool` comes from `@ryuhq/sdk/agent`; the pages show it for a remote reference.
		const known = new Set([
			...Object.keys(mastra),
			...Object.keys(langchain),
			ryuTool.name,
		]);
		for (const path of [PAGES.mastra, PAGES.langchain]) {
			const names = new Set(read(path).match(RE_HELPER_NAME));
			expect(names.size).toBeGreaterThan(0);
			for (const name of names) {
				expect(known.has(name), `${path} names ${name}`).toBe(true);
			}
		}
	});

	test("the environment variables are the ones the helpers read", () => {
		const known = new Set<string>([
			mastra.ENV_GATEWAY_URL,
			mastra.ENV_GATEWAY_TOKEN,
			"RYU_CORE_URL",
			...CORE_TOKEN_ENV_VARS,
		]);
		for (const path of [PAGES.mastra, PAGES.langchain]) {
			const names = new Set(read(path).match(RE_RYU_ENV));
			expect(names.size).toBeGreaterThan(0);
			for (const name of names) {
				expect(known.has(name), `${path} names ${name}`).toBe(true);
			}
		}
	});

	test("the options tables list exactly the helper options", () => {
		for (const path of [PAGES.mastra, PAGES.langchain]) {
			expect(tableFields(section(read(path), "Options")).sort()).toEqual([
				"apiKey",
				"baseUrl",
				"headers",
			]);
		}
	});

	test("the returned field tables match what the helpers return", () => {
		const options = { headers: { "x-trace-id": "t1" } };
		expect(
			tableFields(section(read(PAGES.mastra), "What ryuModel returns")).sort()
		).toEqual(fieldPaths(mastra.ryuModel("gpt-4o", options)).sort());
		expect(
			tableFields(
				section(read(PAGES.langchain), "What ryuChatOpenAI returns")
			).sort()
		).toEqual(fieldPaths(langchain.ryuChatOpenAI("gpt-4o", options)).sort());
	});

	test("the placeholder key and the default URL are quoted correctly", () => {
		for (const path of [PAGES.mastra, PAGES.langchain]) {
			const page = read(path);
			expect(page).toContain(`\`${RYU_NO_KEY}\``);
			expect(page).toContain(mastra.DEFAULT_GATEWAY_URL);
		}
	});
});

describeDocs("the switch pages and the tool adapters", () => {
	const fakeTool = () => ({});

	test("each page names its three tool adapters", () => {
		const mastraPage = read(PAGES.mastra);
		for (const helper of MASTRA_TOOL_HELPERS) {
			expect(mastraPage, helper.name).toContain(`\`${helper.name}`);
		}
		const langchainPage = read(PAGES.langchain);
		for (const helper of LANGCHAIN_TOOL_HELPERS) {
			expect(langchainPage, helper.name).toContain(`\`${helper.name}`);
		}
	});

	test("the tool options tables list exactly the adapter options", () => {
		expect(
			tableFields(subsection(read(PAGES.mastra), "Tool options")).sort()
		).toEqual(["approval", "context", "core", "createTool"]);
		expect(
			tableFields(subsection(read(PAGES.langchain), "Tool options")).sort()
		).toEqual(["approval", "context", "core", "tool"]);
		for (const path of Object.values(PAGES)) {
			const options = subsection(read(path), "Tool options");
			for (const policy of APPROVAL_POLICIES) {
				expect(options, `${path} names ${policy}`).toContain(`\`"${policy}"\``);
			}
		}
	});

	test("the returned field table matches what toLangChainTools returns", () => {
		const made = langchain.toLangChainTools({}, { tool: fakeTool });
		const fields = tableFields(
			subsection(read(PAGES.langchain), "What toLangChainTools returns")
		);
		expect(fields.sort()).toEqual(["approvalNames", "interruptOn", "tools"]);
		for (const field of fields) {
			expect(field in made, field).toBe(true);
		}
	});

	test("the approval mapping names the real flags of both sides", () => {
		const mastraTable = subsection(read(PAGES.mastra), "Approval mapping");
		for (const flag of [
			"needsApproval",
			"requireApproval",
			"needsApprovalFn",
		]) {
			expect(mastraTable).toContain(`\`${flag}`);
		}
		const gated = langchain.toLangChainTool(
			ryuTool("composio.GMAIL_SEARCH_EMAILS", { needsApproval: true }),
			{ core: { agentId: "agent-1" }, tool: fakeTool }
		);
		const decisions =
			Object.values(gated.interruptOn)[0]?.allowedDecisions ?? [];
		const langchainTable = subsection(
			read(PAGES.langchain),
			"Approval mapping"
		);
		expect(langchainTable).toContain("`needsApproval: true`");
		expect(langchainTable).toContain("`interruptOn`");
		expect(langchainTable).toContain(
			`\`allowedDecisions: ["${decisions.join('", "')}"]\``
		);
	});

	test("both pages carry the governance rule and the remote reference", () => {
		for (const path of Object.values(PAGES)) {
			const page = read(path);
			const rule = subsection(page, "In-process tools and Core");
			expect(rule.replace(RE_SPACES, " "), path).toContain(NOT_GOVERNED);
			expect(rule, path).toContain(`${ryuTool.name}("`);
			expect(rule, path).toContain("agentId");
			expect(page, path).toContain("in-process only");
		}
	});
});
