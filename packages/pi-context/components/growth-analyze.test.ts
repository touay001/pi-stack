import { describe, expect, it } from "vitest";
import { analyzeMessages } from "./growth-analyze.js";

// Synthetic recordings — same shape payload-recorder.ts writes.
const rec = (sessionId: string, messages: any[]): any => ({
	ts: "2026-12-15T00:00:00.000Z",
	sessionId,
	model: "qwen3.8-27b",
	payload: { messages, tools: [] },
});

const entries = [
	{
		req: "0001",
		r: rec("s1", [
			{ role: "system", content: "You are pi." },
			{ role: "user", content: "read the file /home/x/foo.ts" },
			{
				role: "assistant",
				content: "",
				tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"path":"foo.ts"}' } }],
			},
			{ role: "tool", tool_call_id: "c1", content: "line1\nline2 bazqux" },
			{ role: "assistant", content: "Done, bazqux found." },
		]),
	},
	{
		req: "0002",
		r: rec("s1", [
			{ role: "user", content: "now grep for bazqux" },
			{
				role: "assistant",
				content: "",
				tool_calls: [{ id: "c2", function: { name: "code_graph_query", arguments: "{}" } }],
			},
			{ role: "tool", tool_call_id: "c2", content: "graph result" },
		]),
	},
];

describe("analyzeMessages", () => {
	it("keyword filter matches content and tool names", () => {
		const out = analyzeMessages(entries, { keyword: "bazqux" });
		expect(out).toContain("3 matches");
		expect(out).toContain("req-0001 #3"); // tool result containing bazqux
		expect(out).toContain("req-0001 #4"); // assistant mentioning bazqux
		expect(out).toContain("req-0002 #0"); // user message mentioning bazqux
		expect(out).not.toContain("req-0001 #0");
	});

	it("toolName glob matches the call and its result", () => {
		const out = analyzeMessages(entries, { toolName: "code_graph*" });
		expect(out).toContain("2 matches");
		expect(out).toContain("req-0002 #1"); // assistant tool_call
		expect(out).toContain("req-0002 #2"); // tool result
	});

	it("toolName exact match does not glob", () => {
		const out = analyzeMessages(entries, { toolName: "read" });
		expect(out).toContain("2 matches");
		expect(out).toContain("req-0001 #2");
	});

	it("msgRange last:N slices the final messages", () => {
		const out = analyzeMessages(entries, { msgRange: "last:2" });
		expect(out).toContain("2 matches");
		expect(out).toContain("req-0002 #1");
		expect(out).toContain("req-0002 #2");
		expect(out).not.toContain("req-0001");
	});

	it("msgRange span A-B is inclusive", () => {
		const out = analyzeMessages(entries, { msgRange: "1-2" });
		expect(out).toContain("req-0001 #1");
		expect(out).toContain("req-0001 #2");
		expect(out).not.toContain("req-0001 #3");
	});

	it("no match prints the empty sentinel", () => {
		const out = analyzeMessages(entries, { keyword: "zzz-nothing" });
		expect(out).toContain("0 matches");
		expect(out).toContain("(no matching messages)");
	});

	it("limit caps rows and reports the remainder", () => {
		const out = analyzeMessages(entries, { limit: 2 });
		expect(out).toContain("… 6 more");
	});
});
