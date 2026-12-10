import { describe, expect, test } from "bun:test";
import { searchSimilarIssues } from "./troubleshoot-search.ts";

describe("searchSimilarIssues", () => {
	test("reports a malformed issue list instead of finding nothing", async () => {
		const malformed = (async () =>
			Response.json({
				items: [{ number: "twelve", title: 12 }],
			})) as unknown as typeof fetch;
		const result = await searchSimilarIssues(["x"], { fetch: malformed });
		expect(result.issues).toEqual([]);
		expect(result.error).toBe("GitHub search returned an unexpected response.");
	});
});
