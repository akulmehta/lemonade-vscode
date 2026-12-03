import * as assert from "assert";
import { RequestLogger, summarizeRequest, type RequestStartInfo } from "../requestLog";

const conversation = [
	{ role: "system", content: "You are helpful." },
	{ role: "user", content: "Fix the bug in foo.ts" },
	{ role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
	{ role: "tool", tool_call_id: "1", content: "line one\nline two" },
];

function startInfo(messages: Array<Record<string, unknown>>): RequestStartInfo {
	return {
		model: "gufo.flash-next",
		summary: summarizeRequest(messages, 1234),
		tools: 3,
		toolMode: "auto",
		maxTokens: 32000,
		modelOptionKeys: ["temperature"],
	};
}

suite("request log", () => {
	test("summarizeRequest counts roles and previews the last message", () => {
		const s = summarizeRequest(conversation, 99);
		assert.strictEqual(s.messages, 4);
		assert.strictEqual(s.roles, "s1 u1 a1 t1");
		assert.strictEqual(s.lastRole, "tool");
		assert.strictEqual(s.lastPreview, "line one line two");
		assert.strictEqual(s.bytes, 99);
	});

	test("summarizeRequest truncates long previews and names tool calls", () => {
		const long = summarizeRequest([{ role: "user", content: "x".repeat(500) }], 1);
		assert.strictEqual(long.lastPreview.length, 103);
		const calls = summarizeRequest(conversation.slice(0, 3), 1);
		assert.ok(calls.lastPreview.startsWith("[tool_calls: read_file]"));
	});

	test("hashes are stable and differ when the last message differs", () => {
		const a = summarizeRequest(conversation, 1);
		const b = summarizeRequest([...conversation.slice(0, 3), { role: "tool", tool_call_id: "1", content: "other" }], 1);
		assert.strictEqual(a.prefix, b.prefix);
		assert.notStrictEqual(a.full, b.full);
		assert.strictEqual(a.full, summarizeRequest(conversation, 5).full);
	});

	test("logger marks duplicates, siblings and concurrent requests", () => {
		const lines: string[] = [];
		let clockMs = 1_000_000;
		const logger = new RequestLogger(() => ({ info: (m: string) => lines.push(m) }), () => true, () => clockMs);
		const first = logger.begin(startInfo(conversation));
		clockMs += 4000;
		const dup = logger.begin(startInfo(conversation));
		clockMs += 1000;
		const sibling = logger.begin(startInfo([...conversation.slice(0, 3), { role: "tool", tool_call_id: "1", content: "other" }]));
		assert.ok(lines[0].includes("#1 START") && lines[0].includes("in_flight=0"));
		assert.ok(lines[1].includes("DUPLICATE-of=#1") && lines[1].includes("in_flight=1 [#1]") && lines[1].includes("since_#1_start=4.0s"));
		assert.ok(lines[2].includes("sibling-of=#2") && lines[2].includes("in_flight=2"));
		first.end({ outcome: "done", textChars: 10, toolCalls: 1, usage: { prompt_tokens: 5, completion_tokens: 2 } });
		first.end({ outcome: "done", textChars: 10, toolCalls: 1 });
		dup.end({ outcome: "cancelled", textChars: 0, toolCalls: 0 });
		sibling.end({ outcome: "error", error: "boom\nline", textChars: 0, toolCalls: 0 });
		assert.strictEqual(lines.length, 6);
		assert.ok(lines[3].includes("#1 END") && lines[3].includes("prompt_tokens=5 completion_tokens=2"));
		assert.ok(lines[4].includes("outcome=cancelled"));
		assert.ok(lines[5].includes('error="boom line"'));
	});

	test("logger does nothing when disabled and survives a failing sink", () => {
		const lines: string[] = [];
		const off = new RequestLogger(() => ({ info: (m: string) => lines.push(m) }), () => false);
		off.begin(startInfo(conversation)).end({ outcome: "done", textChars: 0, toolCalls: 0 });
		assert.strictEqual(lines.length, 0);
		const broken = new RequestLogger(() => ({ info: () => { throw new Error("sink down"); } }), () => true);
		assert.doesNotThrow(() => broken.begin(startInfo(conversation)).end({ outcome: "done", textChars: 0, toolCalls: 0 }));
	});
});
