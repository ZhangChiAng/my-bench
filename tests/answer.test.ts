import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { collectSessions } from "../src/collect.ts";
import { ROOT } from "../src/common.ts";

async function extractAnswer(dir: string) {
	return (await collectSessions(dir)).answer;
}

async function sessions(t: TestContext) {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const dir = await mkdtemp(join(ROOT, "runs/test-answer-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function assistant(content: unknown, stopReason = "stop") {
	return { type: "message", message: { role: "assistant", stopReason, content } };
}

function jsonl(...entries: unknown[]) {
	return entries.map((entry) => JSON.stringify(entry)).join("\r\n");
}

test("answer uses only the final main response with its original location and Markdown", async (t) => {
	const dir = await sessions(t);
	await mkdir(join(dir, "nested"));
	await symlink("/not/a/real/file", join(dir, "link.jsonl"));
	const nested = { results: [{ messages: [assistant("child response").message] }] };
	const parts = [
		{ type: "thinking", thinking: "private" },
		{ type: "text", text: "progress", textSignature: JSON.stringify({ v: 1, phase: "commentary" }) },
		{ type: "text", text: "**结论**\n", textSignature: JSON.stringify({ v: 1, phase: "final_answer" }) },
		{ type: "text", text: "    code\u2028example", textSignature: "opaque" },
	];
	await writeFile(join(dir, "nested/main.jsonl"), jsonl(
		{ type: "session", id: "header" },
		{ ...assistant("looking", "toolUse"), id: "a", parentId: null },
		{ type: "message", id: "b", parentId: "a", message: { role: "toolResult", toolName: "subagent", details: nested } },
		{ ...assistant(parts), id: "c", parentId: "b" },
		{ type: "usage", id: "d", parentId: "c" },
	));
	assert.deepEqual(await extractAnswer(dir), {
		status: "ok", text: "**结论**\n\n    code\u2028example", session: "nested/main.jsonl", entryId: "c", line: 4,
	});
});

test("a follow-up replaces the previous answer without falling back to it on interruption", async (t) => {
	const dir = await sessions(t);
	const file = join(dir, "main.jsonl");
	const user = { type: "message", message: { role: "user", content: "follow up" } };
	const history = jsonl(assistant("previous"), user);
	await writeFile(file, history);
	assert.equal((await extractAnswer(dir)).status, "missing");
	for (const last of [
		...["toolUse", "error", "aborted", "length", "pending", "deferred"].map((stop) => assistant("partial", stop)),
		assistant([{ type: "thinking", thinking: "private" }]), assistant("  "),
		assistant([{ type: "text", text: "intermediate" }, { type: "toolCall" }]),
		{ type: "message", message: { role: "toolResult", content: "tool output" } },
	]) {
		await writeFile(file, history + "\n" + jsonl(last));
		assert.equal((await extractAnswer(dir)).status, "missing");
	}
	await writeFile(file, history + "\n\n" + jsonl(assistant("latest")));
	assert.deepEqual(await extractAnswer(dir), { status: "ok", text: "latest", session: "main.jsonl", entryId: null, line: 4 });
});

test("empty, malformed and branched sessions have explicit outcomes", async (t) => {
	const dir = await sessions(t);
	assert.equal((await extractAnswer(dir)).status, "missing");
	const file = join(dir, "main.jsonl");
	await writeFile(file, jsonl(assistant("old")) + '\n{"truncated":');
	assert.equal((await extractAnswer(dir)).status, "invalid");
	await writeFile(file, jsonl(
		{ type: "message", id: "a", parentId: null, message: { role: "user" } },
		{ ...assistant("first"), id: "b", parentId: "a" },
		{ ...assistant("other"), id: "c", parentId: "a" },
	));
	assert.equal((await extractAnswer(dir)).status, "ambiguous");
	await writeFile(file, jsonl(assistant("one")));
	await writeFile(join(dir, "fork.jsonl"), jsonl(assistant("two")));
	assert.equal((await extractAnswer(dir)).status, "ambiguous");
});
