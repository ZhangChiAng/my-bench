import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { collectDiff, collectUsage } from "../src/collect.ts";
import { git, ROOT } from "../src/common.ts";
import { initializeWorkspace } from "../src/run.ts";

async function temp(t: TestContext): Promise<string> {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const dir = await mkdtemp(join(ROOT, "runs/test-collect-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

const usage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, cost: { total: 0.02 } };
const message = (id: string, msg: unknown) => ({ type: "message", id, timestamp: "2026-12-01T00:00:00Z", message: msg });

test("usage sums main and child summaries exactly once, with separate overhead", async (t) => {
	const dir = await temp(t);
	const entries = [
		{ type: "session", id: "header" },
		message("a", { role: "assistant", provider: "test", model: "model", thinkingLevel: "off", usage }),
		message("t", { role: "toolResult", toolName: "subagent", toolCallId: "call", details: { results: [
			{ agent: "scout", status: "completed", exitCode: 0, usage: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0, cost: 0.01, turns: 2 }, messages: [{ role: "assistant", usage }] },
			{ agent: "worker", status: "completed", exitCode: 0, usage: { ...usage, turns: 1 }, messages: [{ role: "assistant", usage }] },
		] } }),
		{ type: "compaction", id: "c", usage },
		{ type: "branch_summary", id: "b", usage },
		{ type: "usage", id: "u", kind: "future_kind", usage },
		// A JSON event stream should never be counted as persisted message entries.
		{ type: "message_end", message: { role: "assistant", usage } },
	];
	await writeFile(join(dir, "session.jsonl"), entries.map((entry) => JSON.stringify(entry)).join("\n"));
	const result = await collectUsage(dir);
	assert.deepEqual(result.main, { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 20, cost: 0.02, turns: 1 });
	assert.equal(result.subagents.total.totalTokens, 27);
	assert.equal(result.subagents.total.turns, 3);
	assert.equal(result.subagents.calls.length, 2);
	assert.equal(result.overhead.totalTokens, 60);
	assert.equal(result.total.totalTokens, 107);
	assert.equal(result.total.cost, 0.11);
	assert.equal(result.actualModels["test/model:off"].totalTokens, 20);
	assert.deepEqual(result.warnings, []);
});

test("usage handles CRLF, Unicode separators, malformed tail, fork copies and failures", async (t) => {
	const dir = await temp(t);
	await mkdir(join(dir, "nested"));
	const assistant = message("a", { role: "assistant", usage, content: "unicode\u2028separator\u2029text", stopReason: "error" });
	await writeFile(join(dir, "one.jsonl"), `${JSON.stringify(assistant)}\r\n{"broken":`);
	await writeFile(join(dir, "nested/two.jsonl"), [assistant, message("b", { role: "toolResult", toolName: "subagent", details: { results: [{ agent: "scout", usage, status: "failed", exitCode: 1 }] } })].map((entry) => JSON.stringify(entry)).join("\n"));
	await symlink("/not/a/real/host/file", join(dir, "do-not-follow.jsonl"));
	const result = await collectUsage(dir);
	assert.equal(result.main.turns, 1);
	assert.equal(result.duplicatesSkipped, 1);
	assert.equal(result.total.totalTokens, 40);
	assert.equal(result.failures.length, 2);
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0], /无效 JSON/);
	assert.equal(result.sessions.length, 2);
});

test("empty sessions and missing usage are explicit warnings", async (t) => {
	const dir = await temp(t);
	assert.equal((await collectUsage(dir)).warnings.length, 1);
	await writeFile(join(dir, "missing.jsonl"), JSON.stringify(message("a", { role: "assistant" })));
	const result = await collectUsage(dir);
	assert.equal(result.total.totalTokens, 0);
	assert.match(result.warnings[0], /缺少 usage/);
});

test("failed dispatch with no child results remains visible", async (t) => {
	const dir = await temp(t);
	await writeFile(join(dir, "failure.jsonl"), JSON.stringify(message("failed", {
		role: "toolResult", toolName: "subagent", isError: true, details: { results: [], isError: true },
	})));
	const result = await collectUsage(dir);
	assert.equal(result.failures.length, 1);
	assert.equal(result.subagents.calls.length, 0);
});

test("diff includes new/deleted/binary files without staging or adding commits", async (t) => {
	const dir = await temp(t);
	const repo = join(dir, "repo");
	const run = join(dir, "run");
	await mkdir(repo);
	await mkdir(run);
	await writeFile(join(repo, "change.txt"), "before\n");
	await writeFile(join(repo, "remove.txt"), "remove\n");
	const baseline = await initializeWorkspace(repo, run);
	const workspace = join(run, "workspace");
	await writeFile(join(workspace, "change.txt"), "after\n");
	await writeFile(join(workspace, "new.txt"), "new\n");
	await writeFile(join(workspace, "binary.bin"), Buffer.from([0, 1, 2, 3]));
	await rm(join(workspace, "remove.txt"));
	await collectDiff(run, baseline);
	const patch = await readFile(join(run, "diff.patch"), "utf8");
	assert.match(patch, /new file mode/);
	assert.match(patch, /deleted file mode/);
	assert.match(patch, /GIT binary patch/);
	assert.match(patch, /\+after/);
	assert.match(patch, /\+new/);
	assert.equal(git(workspace, ["rev-parse", "HEAD"]), baseline);
	assert.equal(git(workspace, ["diff", "--cached", "--name-only"]), "");
	assert.match(git(workspace, ["status", "--porcelain"]), /\?\? new.txt/);
	await assert.rejects(readFile(join(run, "collect.index")));
	// Ensure our patch actually applies against the untouched baseline.
	git(repo, ["apply", "--check", join(run, "diff.patch")]);
});

test("diff still compares original baseline after agent commits and ignores hostile Git config", async (t) => {
	const dir = await temp(t);
	const repo = join(dir, "repo");
	const run = join(dir, "run");
	await mkdir(repo);
	await mkdir(run);
	await writeFile(join(repo, "original.txt"), "before\n");
	const baseline = await initializeWorkspace(repo, run);
	const workspace = join(run, "workspace");
	await writeFile(join(workspace, "original.txt"), "after\n");
	git(workspace, ["add", "-A"]);
	git(workspace, ["-c", "commit.gpgsign=false", "commit", "-m", "agent commit"]);
	const agentHead = git(workspace, ["rev-parse", "HEAD"]);
	await writeFile(join(workspace, ".gitattributes"), "*.txt filter=evil diff=evil\n");
	// If collection uses workspace .git/config, required filter fails the collection.
	git(workspace, ["config", "filter.evil.required", "true"]);
	git(workspace, ["config", "filter.evil.clean", "exit 99"]);
	git(workspace, ["config", "diff.evil.command", "exit 99"]);
	await collectDiff(run, baseline);
	assert.match(await readFile(join(run, "diff.patch"), "utf8"), /\+after/);
	assert.equal(git(workspace, ["rev-parse", "HEAD"]), agentHead);
});

test("empty initial repository has a baseline and supports new-file diff", async (t) => {
	const dir = await temp(t);
	await mkdir(join(dir, "repo"));
	await mkdir(join(dir, "run"));
	const baseline = await initializeWorkspace(join(dir, "repo"), join(dir, "run"));
	await writeFile(join(dir, "run/workspace/new.txt"), "new\n");
	await collectDiff(join(dir, "run"), baseline);
	assert.match(await readFile(join(dir, "run/diff.patch"), "utf8"), /\+new/);
});
