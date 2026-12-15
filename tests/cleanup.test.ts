import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { cleanupUnchanged, fingerprintWorkspace } from "../src/cleanup.ts";
import { collectDiff } from "../src/collect.ts";
import { git, ROOT } from "../src/common.ts";
import { initializeWorkspace } from "../src/run.ts";

async function fixture(t: TestContext) {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const run = await mkdtemp(join(ROOT, "runs/test-cleanup-"));
	t.after(() => rm(run, { recursive: true, force: true }));
	const repo = join(run, "repo");
	await mkdir(repo);
	await writeFile(join(repo, ".gitignore"), "*.tmp\n");
	await writeFile(join(repo, "a"), "hello\n", { mode: 0o644 });
	await symlink("a", join(repo, "link.tmp"));
	const baseline = await initializeWorkspace(repo, run);
	const workspace = join(run, "workspace");
	const fingerprint = await fingerprintWorkspace(workspace);
	return { run, workspace, baseline, fingerprint };
}

test("successful unchanged runs discard only the workspace and trusted Git copy", async (t) => {
	const { run, workspace, baseline, fingerprint } = await fixture(t);
	await mkdir(join(run, "sessions"));
	await writeFile(join(run, "sessions/trace.jsonl"), "session");
	await collectDiff(run, baseline);
	assert.equal((await cleanupUnchanged(run, fingerprint, true)).status, "removed");
	for (const path of [workspace, join(run, "baseline.git")]) {
		await assert.rejects(lstat(path), { code: "ENOENT" });
	}
	assert.equal(await readFile(join(run, "sessions/trace.jsonl"), "utf8"), "session");
	assert.equal(await readFile(join(run, "diff.patch"), "utf8"), "");
});

test("a missing or nonempty diff, failure or unavailable fingerprint prevents cleanup", async (t) => {
	const { run, workspace, baseline, fingerprint } = await fixture(t);
	assert.equal((await cleanupUnchanged(run, fingerprint, true)).status, "kept");
	await writeFile(join(workspace, "a"), "changed");
	await collectDiff(run, baseline);
	await writeFile(join(workspace, "a"), "hello\n");
	assert.equal((await cleanupUnchanged(run, fingerprint, true)).status, "kept");
	await collectDiff(run, baseline);
	assert.equal((await cleanupUnchanged(run, fingerprint, false)).status, "kept");
	assert.equal((await cleanupUnchanged(run, undefined, true)).status, "kept");
	assert.equal(await fingerprintWorkspace(workspace), fingerprint);
	assert.ok((await lstat(join(run, "baseline.git"))).isDirectory());
});

test("empty diffs do not hide changes to ignored files, links, permissions, directories or Git history", async (t) => {
	const { run, workspace, baseline, fingerprint } = await fixture(t);
	const expectKept = async () => {
		await collectDiff(run, baseline);
		assert.equal(await readFile(join(run, "diff.patch"), "utf8"), "");
		assert.equal((await cleanupUnchanged(run, fingerprint, true)).status, "kept");
		assert.ok((await lstat(workspace)).isDirectory());
		assert.ok((await lstat(join(run, "baseline.git"))).isDirectory());
	};
	await writeFile(join(workspace, "ignored.tmp"), "result");
	await expectKept();
	await rm(join(workspace, "ignored.tmp"));
	await mkdir(join(workspace, "empty"));
	await expectKept();
	await rm(join(workspace, "empty"), { recursive: true });
	const a = join(workspace, "a");
	const mode = (await lstat(a)).mode & 0o777;
	await chmod(a, mode ^ 0o200);
	await expectKept();
	await chmod(a, mode);
	const link = join(workspace, "link.tmp");
	await rm(link);
	await symlink("/missing-target", link);
	await expectKept();
	await rm(link);
	await symlink("a", link);
	assert.equal(await fingerprintWorkspace(workspace), fingerprint);
	git(workspace, ["commit", "--allow-empty", "-m", "agent commit"]);
	await expectKept();
});

test("special files prevent verification and cleanup without being opened", async (t) => {
	const { run, workspace, baseline, fingerprint } = await fixture(t);
	await collectDiff(run, baseline);
	execFileSync("mkfifo", [join(workspace, "pipe.tmp")]);
	await assert.rejects(fingerprintWorkspace(workspace), /特殊文件/);
	assert.equal((await cleanupUnchanged(run, fingerprint, true)).status, "kept");
	assert.ok((await lstat(join(workspace, "pipe.tmp"))).isFIFO());
});
