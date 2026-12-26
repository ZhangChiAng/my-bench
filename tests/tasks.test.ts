import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { copyTree, git, json, ROOT } from "../src/common.ts";
import { dockerArgs, finishRun, inputHash, prepareRun, readRunInputs } from "../src/run.ts";
import { sourceCachePath } from "../src/sources.ts";

const options = { task: "fixture", role: "plain", model: "provider/model", thinking: "off" } as const;

async function fixture(t: TestContext) {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const root = await mkdtemp(join(ROOT, "runs/test-tasks-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await copyTree(join(ROOT, "vendor/pi-lead"), join(root, "vendor/pi-lead"));
	const dir = join(root, "tasks/fixture");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "prompt.md"), "Look at the project");
	return { root, task: join(dir, "task.json") };
}

test("the selected Git subtree becomes the only baseline and its provenance stays on the host", async (t) => {
	const { root, task } = await fixture(t);
	const origin = join(root, "origin");
	await mkdir(join(origin, "repo"), { recursive: true });
	git(origin, ["init", "--template=", "--initial-branch=main"]);
	await writeFile(join(origin, "README.md"), "source notes");
	await writeFile(join(origin, "repo/README.md"), "project docs");
	await writeFile(join(origin, "repo/.gitignore"), "tracked\n");
	await writeFile(join(origin, "repo/tracked"), "baseline");
	git(origin, ["add", "-f", "-A"]);
	git(origin, ["-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "private message"]);
	const repo = { url: "https://github.com/example/source.git", commit: git(origin, ["rev-parse", "HEAD"]), path: "repo" };
	const cache = sourceCachePath(repo, join(root, ".cache/sources"));
	git(origin, ["clone", "--bare", "--no-hardlinks", origin, cache]);
	await json(task, { repo, cleanup: "if-unchanged" });
	const prepared = await prepareRun({ ...options, dryRun: true }, root);
	const { runDir, meta, config } = prepared;
	assert.deepEqual(meta.repo, repo);
	assert.equal(meta.baselineTree, git(origin, ["rev-parse", "HEAD:repo"]));
	assert.equal(meta.cleanup.status, "kept");
	assert.equal(prepared.initialFingerprint, undefined);
	await assert.rejects(lstat(join(runDir, "baseline.git")), { code: "ENOENT" });
	const workspace = join(runDir, "workspace");
	assert.equal(await readFile(join(workspace, "README.md"), "utf8"), "project docs");
	assert.equal(git(workspace, ["log", "--all", "--format=%s"]), "Benchmark baseline");
	assert.equal(git(workspace, ["remote"]), "");
	assert.throws(() => git(workspace, ["cat-file", "-t", repo.commit]));
	const argv = dockerArgs(config).join(" ");
	for (const secret of [repo.url, repo.commit, ".cache/sources"]) assert.ok(!argv.includes(secret));
});

test("explicit empty tasks run without a repo directory and retain their workspace by default", async (t) => {
	const { root, task } = await fixture(t);
	await json(task, { repo: null });
	const prepared = await prepareRun(options, root);
	assert.deepEqual(await readdir(join(prepared.runDir, "workspace")), [".git"]);
	assert.equal(prepared.meta.repo, null);
	assert.equal(prepared.meta.cleanup.policy, "keep");
	assert.equal(prepared.initialFingerprint, undefined);
	await complete(prepared);
	assert.ok((await lstat(join(prepared.runDir, "workspace"))).isDirectory());
	assert.ok((await lstat(join(prepared.runDir, "baseline.git"))).isDirectory());
});

async function complete(prepared: Awaited<ReturnType<typeof prepareRun>>, stopReason = "stop") {
	const entry = { type: "message", message: { role: "assistant", stopReason, content: "Evidence", usage: { input: 1, output: 1 } } };
	await writeFile(join(prepared.runDir, "sessions/main.jsonl"), JSON.stringify(entry) + "\n");
	prepared.meta.exitCode = 0;
	await finishRun(prepared);
	return JSON.parse(await readFile(join(prepared.runDir, "meta.json"), "utf8"));
}

test("cleanup runs after collection, records its result and preserves model failures even on exit 0", async (t) => {
	const { root, task } = await fixture(t);
	await json(task, { repo: null, cleanup: "if-unchanged" });
	const ok = await prepareRun(options, root);
	const meta = await complete(ok);
	assert.equal(meta.status, "completed");
	assert.equal(meta.cleanup.status, "removed");
	for (const path of ["workspace", "baseline.git"]) await assert.rejects(lstat(join(ok.runDir, path)), { code: "ENOENT" });
	for (const path of ["usage.json", "prompt.md", "sessions/main.jsonl", "diff.patch", "result.json", "answer.md"]) {
		assert.ok((await lstat(join(ok.runDir, path))).isFile());
	}
	const summary = JSON.parse(await readFile(join(ok.runDir, "result.json"), "utf8"));
	assert.equal(summary.cleanup.status, "removed");
	assert.equal(summary.actualThinking, null);
	assert.equal(summary.actualModel, null);
	assert.equal(summary.answer.session, "main.jsonl");
	assert.equal(await readFile(join(ok.runDir, "answer.md"), "utf8"), "Evidence");
	const failed = await prepareRun(options, root);
	const error = await complete(failed, "error");
	assert.equal(error.status, "failed");
	const failure = JSON.parse(await readFile(join(failed.runDir, "result.json"), "utf8"));
	assert.equal(failure.status, "failed");
	assert.equal(failure.exitCode, 0);
	assert.equal(failure.artifacts.answer, null);
	await assert.rejects(lstat(join(failed.runDir, "answer.md")), { code: "ENOENT" });
	assert.equal(error.cleanup.status, "kept");
	assert.ok((await lstat(join(failed.runDir, "workspace"))).isDirectory());
	assert.ok((await lstat(join(failed.runDir, "baseline.git"))).isDirectory());
});

test("only explicit supported cleanup and source configurations are accepted", async (t) => {
	const { root, task } = await fixture(t);
	for (const config of [{ cleanup: null }, { cleanup: "always" }, { repo: false }, { repo: {} }, { unknown: true }]) {
		await json(task, config);
		await assert.rejects(prepareRun(options, root), /task.json/);
	}
	await json(task, {});
	await assert.rejects(prepareRun(options, root), /repo/);
});

test("summaries do not infer a requested model or thinking level for mixed sessions", async (t) => {
	const { root, task } = await fixture(t);
	await json(task, { repo: null });
	const prepared = await prepareRun(options, root);
	const entries = ["high", "low"].map((thinkingLevel, i) => JSON.stringify({
		type: "message", id: String(i),
		message: {
			role: "assistant", provider: "p", model: "m:v1", thinkingLevel, stopReason: i ? "stop" : "toolUse",
			content: "Private answer", usage: { input: 3, cost: { total: 0.25 } },
		},
	}));
	await writeFile(join(prepared.runDir, "sessions/main.jsonl"), entries.join("\n"));
	prepared.meta.exitCode = 0;
	const summary = await finishRun(prepared);
	assert.deepEqual(summary.actualModels, ["p/m:v1:high", "p/m:v1:low"]);
	assert.equal(summary.actualModel, null);
	assert.equal(summary.actualThinking, null);
	assert.equal(summary.usage?.estimatedCostUsd, 0.5);
	assert.deepEqual(summary.answer, { status: "ok", session: "main.jsonl", line: 2, entryId: "1" });
	assert.doesNotMatch(JSON.stringify(summary), /Private answer/);
});

test("round runs pin model definitions and image without mounting the plan", async (t) => {
	const { root, task } = await fixture(t);
	await json(task, { repo: null });
	const snapshot = {
		round: { id: "round-test", suite: "test", index: 1, modelsSha256: "fixture" },
		imageId: "sha256:fixture", models: '{"providers":{"custom":{}}}', inputHash: await inputHash(await readRunInputs(options, root)),
	};
	const prepared = await prepareRun({ ...options, dryRun: true }, root, snapshot);
	assert.equal(await readFile(join(prepared.runDir, "agent/models.json"), "utf8"), snapshot.models);
	assert.equal(prepared.meta.imageId, snapshot.imageId);
	assert.deepEqual(prepared.meta.round, snapshot.round);
	const args = dockerArgs(prepared.config);
	assert.ok(args.includes("PI_OFFLINE=1"));
	assert.ok(args.includes(snapshot.imageId));
	assert.ok(!args.join(" ").includes("round-test"));
	await writeFile(join(root, "tasks/fixture/prompt.md"), "new prompt");
	await assert.rejects(prepareRun({ ...options, dryRun: true }, root, snapshot), /题目或运行环境/);
});
