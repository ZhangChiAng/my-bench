import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, lstat, readdir, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PI_VERSION = "1.10.0";
export const BASE_IMAGE = `my-bench/base:pi-${PI_VERSION}`;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = typeof THINKING_LEVELS[number];

export interface RunOptions {
	task: string;
	role: string;
	model: string;
	thinking: Thinking;
	scoutModel?: string;
	workerModel?: string;
	scoutThinking?: Thinking;
	workerThinking?: Thinking;
	dryRun?: boolean;
	json?: boolean;
	interactive?: boolean;
}

export function assertNode22(): void {
	if (Number(process.versions.node.split(".")[0]) !== 22) {
		throw new Error(`需要 Node 22（原生执行 TypeScript）；当前为 ${process.version}。`);
	}
}

export async function json(path: string, value: unknown): Promise<void> {
	await writeFile(path, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
}

export function safeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9_.-]+/g, "-").slice(0, 90) || "unknown";
}

export function inside(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Never follow task/vendor symlinks out to other host files. */
export async function validateTree(root: string): Promise<void> {
	const canonicalRoot = await realpath(root);
	async function visit(path: string): Promise<void> {
		const stat = await lstat(path);
		if (stat.isSymbolicLink()) {
			const target = await readlink(path);
			if (isAbsolute(target) || !inside(canonicalRoot, await realpath(path))) {
				throw new Error(`不允许指向目录外的符号链接：${path}`);
			}
		} else if (stat.isDirectory()) {
			for (const entry of await readdir(path)) {
				if (entry !== ".git") await visit(join(path, entry));
			}
		} else if (!stat.isFile()) {
			throw new Error(`不支持特殊文件：${path}`);
		}
	}
	await visit(root);
}

export async function copyTree(source: string, target: string): Promise<void> {
	await validateTree(source);
	await cp(source, target, {
		recursive: true,
		verbatimSymlinks: true,
		filter: (path) => !relative(source, path).split(sep).includes(".git"),
	});
}

export async function treeHash(root: string, excluded = new Set(["VENDOR.md", "VENDOR.json"])): Promise<string> {
	const hash = createHash("sha256");
	async function visit(path: string): Promise<void> {
		for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
			const full = join(path, entry.name);
			const name = relative(root, full).split(sep).join("/");
			if (excluded.has(name)) continue;
			if (entry.isDirectory()) await visit(full);
			else {
				hash.update(`${name}\0${entry.isSymbolicLink() ? "link" : "file"}\0`);
				hash.update(entry.isSymbolicLink() ? await readlink(full) : await readFile(full));
				hash.update("\0");
			}
		}
	}
	await visit(root);
	return hash.digest("hex");
}

/** Ignore host Git config/environment; hooks/filters must never execute on the host. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", ...extra };
}

export function git(cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
		cwd,
		env: gitEnv(extra),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 32 * 1024 * 1024,
	}).trim();
}

export function shellCommand(command: string, args: string[]): string {
	return [command, ...args].map((arg) => /^[\w./:=,@+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`).join(" ");
}
