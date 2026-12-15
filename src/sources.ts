import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { git, gitEnv, validateTree } from "./common.ts";

export interface GitSource {
	url: string;
	commit: string;
	path: string;
}

export function parseGitSource(value: unknown): GitSource {
	if (!value || typeof value !== "object" || Array.isArray(value)
		|| Object.keys(value).some((key) => !["url", "commit", "path"].includes(key))) {
		throw new Error("task.json.repo 必须包含 url、commit、path，不能带其他字段");
	}
	const { url, commit, path } = value as Record<string, unknown>;
	const github = /^https:\/\/github\.com\/[a-zA-Z0-9-]+\/(?!\.{1,2}\.git$)[a-zA-Z0-9_.-]+\.git$/;
	if (typeof url !== "string" || !github.test(url)) {
		throw new Error("task.json.repo.url 必须为 https://github.com/<owner>/<repo>.git，不能包含凭证");
	}
	if (typeof commit !== "string" || !/^[a-fA-F0-9]{40}$/.test(commit)) {
		throw new Error("task.json.repo.commit 必须为完整的 40 位 Git 提交 SHA");
	}
	if (typeof path !== "string" || /[\\:\x00-\x1f]/.test(path)
		|| path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
		throw new Error("task.json.repo.path 必须为仓库内的相对子目录");
	}
	return { url, commit: commit.toLowerCase(), path };
}

export function sourceCachePath(source: GitSource, cacheRoot: string): string {
	const key = createHash("sha256").update(source.url).digest("hex");
	return resolve(cacheRoot, `${key}-${source.commit}.git`);
}

function verifyCache(cache: string, commit: string): void {
	const env = { GIT_DIR: cache, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
	try {
		if (git(cache, ["cat-file", "-t", commit], env) !== "commit") throw new Error();
		git(cache, ["fsck", "--no-dangling", "--no-reflogs", commit], env);
	} catch {
		throw new Error(`题源不是有效的 Git 提交或缓存不完整，请检查提交号和缓存目录 ${cache}`);
	}
}

function fetchCommit(source: GitSource, cache: string): void {
	git(cache, ["init", "--bare", "--template="]);
	// Only fetch may use the host's HTTPS credential helpers. Never log Git's
	// transport diagnostics, which may include helper output or proxy secrets.
	const env = gitEnv({
		GIT_DIR: cache, GIT_CONFIG_NOSYSTEM: undefined, GIT_CONFIG_GLOBAL: undefined,
		// These are provider variables passed to pi. Use the host's saved login for source access.
		GH_TOKEN: undefined, GITHUB_TOKEN: undefined, COPILOT_GITHUB_TOKEN: undefined,
		GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false", GH_PROMPT_DISABLED: "1", GIT_ALLOW_PROTOCOL: "https",
	});
	try {
		execFileSync("git", [
			"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
			"-c", "credential.https://github.com.helper=!gh auth git-credential",
			"-c", "http.followRedirects=false", "-c", "fetch.fsckObjects=true",
			"fetch", "--no-recurse-submodules", "--no-tags", "--depth=1", "--no-auto-maintenance",
			source.url, `${source.commit}:refs/heads/snapshot`,
		], { cwd: cache, env, stdio: "ignore", timeout: 300_000 });
	} catch {
		throw new Error(`题源下载失败：${source.url} @ ${source.commit}。请检查网络、提交号及宿主机 Git 或 gh 的访问权限`);
	}
}

async function cachedCommit(source: GitSource, cacheRoot: string): Promise<string> {
	await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
	if (!(await lstat(cacheRoot)).isDirectory()) throw new Error("题源缓存根目录不能是符号链接");
	const cache = sourceCachePath(source, cacheRoot);
	let stat = await lstat(cache).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (!stat) {
		// A concurrent dry-run can publish the same immutable snapshot first.
		const temp = await mkdtemp(join(cacheRoot, ".fetch-"));
		try {
			fetchCommit(source, temp);
			verifyCache(temp, source.commit);
			try {
				await rename(temp, cache);
				return cache;
			} catch (error) {
				const { code } = error as NodeJS.ErrnoException;
				if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
			}
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
		stat = await lstat(cache);
	}
	if (!stat.isDirectory()) throw new Error("题源缓存必须为目录，不能是符号链接");
	verifyCache(cache, source.commit);
	return cache;
}

/** Check out just the requested tree, without Git history or git archive's export filters. */
export async function materializeGitSource(source: GitSource, cacheRoot: string, workspace: string): Promise<string> {
	source = parseGitSource(source);
	const cache = await cachedCommit(source, resolve(cacheRoot));
	const env = { GIT_DIR: cache, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };
	const revision = `${source.commit}:${source.path}`;
	let tree: string;
	try {
		tree = git(cache, ["rev-parse", "--verify", revision], env);
		if (git(cache, ["cat-file", "-t", tree], env) !== "tree") throw new Error();
	} catch {
		throw new Error(`题源中的 ${source.path} 不存在或不是目录`);
	}
	const files = git(cache, ["ls-tree", "-rz", tree], env).split("\0");
	if (files.some((entry) => entry.startsWith("160000 "))) throw new Error("题源目录不支持 Git 子模块");

	const work = resolve(workspace);
	const temp = await mkdtemp(join(dirname(work), ".checkout-"));
	try {
		// Use the cache only as an object store. No Git filters or line-ending
		// conversions should change a blob before the runner sees it.
		git(temp, ["init", "--bare", "--template="]);
		await mkdir(join(temp, "info"), { recursive: true });
		await writeFile(join(temp, "info/attributes"), "* -text -crlf -eol -ident -filter -working-tree-encoding\n");
		const checkout = { GIT_DIR: temp, GIT_WORK_TREE: work, GIT_OBJECT_DIRECTORY: join(cache, "objects") };
		// Check relative links at their final location. Renaming a checked tree can change their targets.
		await mkdir(work);
		try {
			git(work, ["read-tree", tree], checkout);
			git(work, ["checkout-index", "--all"], checkout);
			await validateTree(work);
		} catch (error) {
			await rm(work, { recursive: true, force: true });
			throw error;
		}
		return tree;
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}
