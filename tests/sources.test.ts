import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { git, ROOT } from "../src/common.ts";
import { materializeGitSource, parseGitSource, sourceCachePath } from "../src/sources.ts";

const url = "https://github.com/example/my-bench-source.git";

test("Git sources require a credential-free GitHub URL, full commit and safe subdirectory", () => {
	const source = { url, commit: "a".repeat(40), path: "fixtures/repo" };
	assert.deepEqual(parseGitSource({ ...source, commit: source.commit.toUpperCase() }), source);
	for (const override of [
		{ url: "https://user:pass@github.com/example/repo.git" }, { url: "https://github.com.evil/example/repo.git" },
		{ url: "file:///tmp/repo.git" }, { url: url + "?token=x" }, { url: url + "#tag" }, { url: undefined },
		{ commit: "HEAD" }, { commit: "a".repeat(39) }, { commit: "g".repeat(40) }, { commit: undefined },
		{ extra: true }, { path: undefined }, { path: "" }, { path: "/outside" }, { path: "C:\\path" },
		{ path: "repo/../other" }, { path: "./repo" }, { path: "a/.git/objects" }, { path: "a//b" },
	]) assert.throws(() => parseGitSource({ ...source, ...override }), /task.json.repo/);
});

async function fixture(t: TestContext) {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const root = await mkdtemp(join(ROOT, "runs/test-sources-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const origin = join(root, "origin");
	const repo = join(origin, "repo");
	const cache = join(root, "cache");
	await mkdir(repo, { recursive: true });
	git(origin, ["init", "--template=", "--initial-branch=main"]);
	git(origin, ["config", "user.name", "my-bench"]);
	git(origin, ["config", "user.email", "bench@localhost"]);
	await writeFile(join(origin, "README.md"), "not for models");
	await writeFile(join(repo, "README.md"), "for models\n");
	await writeFile(join(repo, ".gitattributes"), "README.md export-ignore text eol=crlf\nscript export-subst ident\n");
	await writeFile(join(repo, ".gitignore"), "tracked\n");
	await writeFile(join(repo, "tracked"), "tracked but ignored");
	await writeFile(join(repo, "script"), "$Format:%H$ $Id$", { mode: 0o755 });
	await symlink("script", join(repo, "link"));
	git(origin, ["add", "-f", "-A"]);
	git(origin, ["commit", "-m", "test fixture"]);
	const source = { url, commit: git(origin, ["rev-parse", "HEAD"]), path: "repo" };
	return { root, origin, cache, repo, source };
}

/** Restrict git transport to local files even if URL rewriting fails. */
async function localTransport(t: TestContext, root: string, origin: string) {
	const oldPath = process.env.PATH!;
	const bin = join(root, "bin");
	await mkdir(bin);
	await writeFile(join(bin, "git"), `#!/bin/sh
export PATH="$TEST_PATH"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
for arg do
	if [ "$arg" = fetch ]; then
		[ "$GIT_TERMINAL_PROMPT" = 0 ] && [ "$GIT_ALLOW_PROTOCOL" = https ] || exit 1
		[ -z "$GH_TOKEN$GITHUB_TOKEN$COPILOT_GITHUB_TOKEN" ] || exit 1
		echo "private transport diagnostic" >&2
	fi
done
export GIT_ALLOW_PROTOCOL=file
exec git -c "url.file://$TEST_ORIGIN.insteadOf=${url}" "$@"
`, { mode: 0o755 });
	process.env.TEST_PATH = oldPath;
	process.env.TEST_ORIGIN = origin;
	const oldToken = process.env.GH_TOKEN;
	process.env.GH_TOKEN = "mock-provider-only";
	process.env.PATH = `${bin}:${oldPath}`;
	t.after(() => {
		if (oldToken === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = oldToken;
		process.env.PATH = oldPath;
		delete process.env.TEST_PATH;
		delete process.env.TEST_ORIGIN;
	});
}

test("concurrent downloads pin the exact subtree and reuse a verified offline cache", async (t) => {
	const { root, origin, cache, source } = await fixture(t);
	const tree = git(origin, ["rev-parse", "HEAD:repo"]);
	git(origin, ["commit", "--allow-empty", "-m", "newer commit"]);
	await localTransport(t, root, origin);
	const first = join(root, "first");
	const second = join(root, "second");
	assert.deepEqual(await Promise.all([first, second].map((dir) => materializeGitSource(source, cache, dir))), [tree, tree]);
	assert.equal((await readdir(cache)).length, 1);
	assert.equal(await readFile(join(first, "README.md"), "utf8"), "for models\n");
	assert.equal(await readFile(join(first, "script"), "utf8"), "$Format:%H$ $Id$");
	assert.ok((await lstat(join(first, "script"))).mode & 0o100);
	assert.equal(await readlink(join(first, "link")), "script");
	assert.equal(await readFile(join(first, "tracked"), "utf8"), "tracked but ignored");
	await assert.rejects(lstat(join(first, ".git")), { code: "ENOENT" });
	git(first, ["init", "--template="]);
	git(first, ["add", "-f", "-A"]);
	assert.equal(git(first, ["write-tree"]), tree);

	await writeFile(join(first, "README.md"), "agent edit");
	await rename(origin, join(root, "offline"));
	assert.equal(await materializeGitSource(source, cache, join(root, "offline-copy")), tree);
	assert.equal(await readFile(join(root, "offline-copy/README.md"), "utf8"), "for models\n");
	const wrong = { ...source, commit: "1".repeat(40) };
	await assert.rejects(materializeGitSource(wrong, cache, join(root, "missing")), (error: Error) =>
		/下载失败/.test(error.message) && !error.message.includes("private transport diagnostic"));
	assert.equal((await readdir(cache)).length, 1);
	await rm(join(sourceCachePath(source, cache), "objects"), { recursive: true });
	await assert.rejects(materializeGitSource(source, cache, join(root, "corrupt")), /缓存不完整/);
});

test("missing paths, blobs, submodules and escaping links cannot become workspaces", async (t) => {
	const { root, origin, cache, source } = await fixture(t);
	await mkdir(join(origin, "unsafe"));
	await symlink("../README.md", join(origin, "unsafe/link"));
	await mkdir(join(origin, "renamed"));
	await writeFile(join(origin, "renamed/data"), "internal");
	await symlink("../files/data", join(origin, "renamed/link"));
	await mkdir(join(root, "files"));
	await writeFile(join(root, "files/data"), "external");
	git(origin, ["add", "unsafe", "renamed"]);
	git(origin, ["update-index", "--add", "--cacheinfo", `160000,${source.commit},modules/child`]);
	git(origin, ["commit", "-m", "edge cases"]);
	source.commit = git(origin, ["rev-parse", "HEAD"]);
	await localTransport(t, root, origin);
	const workspace = join(root, "workspace");
	for (const [path, reason] of [
		["missing", /不是目录/], ["README.md", /不是目录/], ["modules", /子模块/], ["unsafe", /ENOENT|符号链接/],
		["renamed", /符号链接/],
	] as const) {
		await assert.rejects(materializeGitSource({ ...source, path }, cache, workspace), reason);
		await assert.rejects(lstat(workspace), { code: "ENOENT" });
	}
});
