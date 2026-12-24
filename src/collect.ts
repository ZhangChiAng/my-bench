import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { open, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { AnswerCollector, saveAnswer } from "./answer.ts";
import { git, gitEnv, json } from "./common.ts";

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: number;
	turns: number;
}

export function zeroUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, turns: 0 };
}

function object(value: unknown): Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function number(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeUsage(value: unknown, turns = 0): Usage {
	const raw = object(value);
	const input = number(raw.input);
	const output = number(raw.output);
	const cacheRead = number(raw.cacheRead);
	const cacheWrite = number(raw.cacheWrite);
	return {
		input, output, cacheRead, cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: typeof raw.cost === "number" ? number(raw.cost) : number(object(raw.cost).total),
		turns: typeof raw.turns === "number" ? number(raw.turns) : turns,
	};
}

function add(total: Usage, usage: Usage): void {
	for (const key of Object.keys(total) as (keyof Usage)[]) total[key] += usage[key];
}

async function sessionFiles(dir: string): Promise<string[]> {
	const paths: string[] = [];
	for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) paths.push(...await sessionFiles(path));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) paths.push(path);
	}
	return paths;
}

// Split only on LF, not Unicode separators; large sessions are read incrementally.
async function* lines(path: string): AsyncGenerator<string> {
	let pending = "";
	for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
		const parts = (chunk as string).split("\n");
		parts[0] = pending + parts[0];
		pending = parts.pop()!;
		for (const part of parts) yield part;
	}
	if (pending) yield pending;
}

export async function collectSessions(sessionsDir: string) {
	const answers = new AnswerCollector();
	const main = zeroUsage();
	const overhead = zeroUsage();
	const subagentTotal = zeroUsage();
	const byAgent: Record<string, Usage> = Object.create(null);
	const actualModels: Record<string, Usage> = Object.create(null);
	const calls: Record<string, unknown>[] = [];
	const warnings: string[] = [];
	const failures: Record<string, unknown>[] = [];
	const files = await sessionFiles(sessionsDir);
	const seen = new Set<string>();
	let duplicatesSkipped = 0;
	for (const file of files) {
		const session = relative(sessionsDir, file);
		let lineNumber = 0;
		for await (const line of lines(file)) {
			lineNumber++;
			if (!line.trim()) continue;
			let entry: Record<string, any>;
			try { entry = object(JSON.parse(line)); }
			catch {
				answers.observe({}, session, lineNumber);
				warnings.push(`${session}:${lineNumber}: 无效 JSON（可能被中断），已跳过`);
				continue;
			}
			if (files.length === 1) answers.observe(entry, session, lineNumber);
			// /fork may copy earlier entries into another file; count each persisted call once.
			if (entry.type !== "session" && entry.id && entry.timestamp) {
				const key = `${entry.id}:${entry.timestamp}`;
				if (seen.has(key)) { duplicatesSkipped++; continue; }
				seen.add(key);
			}
			if (["usage", "compaction", "branch_summary"].includes(entry.type) && entry.usage) {
				add(overhead, normalizeUsage(entry.usage));
			}
			if (entry.type !== "message") continue;
			const message = object(entry.message);
			if (message.role === "assistant") {
				if (!message.usage) warnings.push(`${session}:${lineNumber}: assistant 缺少 usage`);
				const usage = normalizeUsage(message.usage, 1);
				add(main, usage);
				const key = `${message.provider ?? "unknown"}/${message.model ?? "unknown"}:${message.thinkingLevel ?? "unknown"}`;
				add(actualModels[key] ??= zeroUsage(), usage);
				if (["error", "aborted"].includes(message.stopReason)) {
					failures.push({ session, entryId: entry.id, stopReason: message.stopReason });
				}
			}
			if (message.role !== "toolResult" || message.toolName !== "subagent") continue;
			const details = object(message.details);
			const results = details.results;
			if (message.isError || details.isError) failures.push({ session, entryId: entry.id, toolCallId: message.toolCallId, toolName: "subagent" });
			if (!Array.isArray(results)) {
				warnings.push(`${session}:${lineNumber}: subagent 没有 details.results`);
				continue;
			}
			for (const [index, value] of results.entries()) {
				const result = object(value);
				const name = typeof result.agent === "string" ? result.agent : "unknown";
				const usage = normalizeUsage(result.usage);
				if (!result.usage) warnings.push(`${session}:${lineNumber}: subagent ${name} 缺少 usage`);
				add(subagentTotal, usage);
				add(byAgent[name] ??= zeroUsage(), usage);
				const call = {
					session, entryId: entry.id, toolCallId: message.toolCallId, index,
					agent: name, model: result.model, status: result.status, exitCode: result.exitCode, usage,
				};
				calls.push(call);
				if (["failed", "aborted"].includes(result.status) || (typeof result.exitCode === "number" && result.exitCode !== 0)) failures.push(call);
				// result.messages contains the same child usage: do NOT sum those again.
			}
		}
	}
	if (!files.length) warnings.push("没有会话 JSONL；usage 为 0 不代表运行成功");
	const total = zeroUsage();
	add(total, main);
	add(total, subagentTotal);
	add(total, overhead);
	const usage = {
		main, subagents: { total: subagentTotal, byAgent, calls }, overhead, total, actualModels,
		sessions: files.map((file) => relative(sessionsDir, file)), duplicatesSkipped, warnings, failures,
	};
	return { usage, answer: answers.finish(files.length) };
}

export async function collectUsage(sessionsDir: string) {
	return (await collectSessions(sessionsDir)).usage;
}

/** Trusted, unmounted Git metadata + temporary index: never trust agent-edited .git/config. */
export async function collectDiff(runDir: string, baseline: string): Promise<void> {
	const workspace = join(runDir, "workspace");
	const index = join(runDir, "collect.index");
	const env = gitEnv({ GIT_DIR: join(runDir, "baseline.git"), GIT_WORK_TREE: workspace, GIT_INDEX_FILE: index });
	await rm(index, { force: true });
	try {
		git(workspace, ["read-tree", baseline], env);
		git(workspace, ["add", "-A", "--", "."], env);
		const patch = await open(join(runDir, "diff.patch"), "w", 0o600);
		try {
			execFileSync("git", ["-c", "core.fsmonitor=false", "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", baseline, "--"], {
				cwd: workspace, env, stdio: ["ignore", patch.fd, "pipe"],
			});
		} finally { await patch.close(); }
	} finally {
		await rm(index, { force: true });
		await rm(`${index}.lock`, { force: true });
	}
}

export async function collect(runDir: string, baseline: string) {
	const errors: string[] = [];
	try { await collectDiff(runDir, baseline); }
	catch (error) { errors.push(`diff 收集失败：${(error as Error).message}`); }
	const { usage, answer } = await collectSessions(join(runDir, "sessions"));
	await json(join(runDir, "usage.json"), usage);
	const source = await saveAnswer(runDir, answer).catch((error: Error) => {
		errors.push(`回答收集失败：${error.message}`);
		return { status: "invalid" as const, reason: "无法保存回答" };
	});
	return { usage, answer: source, errors };
}
