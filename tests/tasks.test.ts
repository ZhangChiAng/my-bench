import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { copyTree, git, json, ROOT } from "../src/common.ts";
import { dockerArgs, prepareRun } from "../src/run.ts";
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
	await json(task, { repo });
	const prepared = await prepareRun({ ...options, dryRun: true }, root);
	const { runDir, meta, config } = prepared;
	assert.deepEqual(meta.repo, repo);
	assert.equal(meta.baselineTree, git(origin, ["rev-parse", "HEAD:repo"]));
	const workspace = join(runDir, "workspace");
	assert.equal(await readFile(join(workspace, "README.md"), "utf8"), "project docs");
	assert.equal(git(workspace, ["log", "--all", "--format=%s"]), "Benchmark baseline");
	assert.equal(git(workspace, ["remote"]), "");
	assert.throws(() => git(workspace, ["cat-file", "-t", repo.commit]));
	const argv = dockerArgs(config).join(" ");
	for (const secret of [repo.url, repo.commit, ".cache/sources"]) assert.ok(!argv.includes(secret));
});

test("explicit empty tasks run without a repo directory", async (t) => {
	const { root, task } = await fixture(t);
	await json(task, { repo: null });
	const prepared = await prepareRun(options, root);
	assert.deepEqual(await readdir(join(prepared.runDir, "workspace")), [".git"]);
	assert.equal(prepared.meta.repo, null);
	assert.ok((await lstat(join(prepared.runDir, "workspace"))).isDirectory());
	assert.ok((await lstat(join(prepared.runDir, "baseline.git"))).isDirectory());
});

test("only explicit supported source configurations are accepted", async (t) => {
	const { root, task } = await fixture(t);
	for (const config of [{ repo: false }, { repo: {} }, { unknown: true }]) {
		await json(task, config);
		await assert.rejects(prepareRun(options, root), /task.json/);
	}
	await json(task, {});
	await assert.rejects(prepareRun(options, root), /repo/);
});
