import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { AnswerInfo } from "./answer.ts";
import type { collectUsage } from "./collect.ts";
import { json, THINKING_LEVELS } from "./common.ts";
import type { prepareRun } from "./run.ts";

type Prepared = Awaited<ReturnType<typeof prepareRun>>;
type UsageReport = Awaited<ReturnType<typeof collectUsage>>;

// usage.json keys end in ":<level>". The model ID itself can contain colons.
function observedModels(usage?: UsageReport) {
	const actualModels = Object.keys(usage?.actualModels ?? {}).sort();
	const only = actualModels.length === 1 ? actualModels[0] : undefined;
	const name = only?.slice(0, only.lastIndexOf(":"));
	const level = only?.slice(only.lastIndexOf(":") + 1);
	const actualModel = name && !name.startsWith("unknown/") && !name.endsWith("/unknown") ? name : null;
	const actualThinking = THINKING_LEVELS.find((value) => value === level) ?? null;
	return { actualModels, actualModel, actualThinking };
}

/** Keep the CLI and disk summaries identical. Never inline prompts, credentials or session bodies. */
export async function writeResult(
	{ runDir, meta }: Prepared,
	answer: AnswerInfo | { status: "not-run" },
	usage?: UsageReport,
) {
	const artifact = (file: string) => existsSync(join(runDir, file)) ? file : null;
	const { cost, ...tokens } = usage?.total ?? {};
	const result = {
		schemaVersion: 1,
		runId: basename(runDir), runDir, status: meta.status,
		round: meta.round,
		task: meta.task, role: meta.role, interactive: meta.interactive,
		model: meta.model, requestedThinking: meta.thinking, ...observedModels(usage),
		piVersion: meta.piVersion, imageId: meta.imageId, baselineTree: meta.baselineTree,
		durationMs: meta.durationMs, exitCode: meta.exitCode, signal: meta.signal,
		usage: usage ? { ...tokens, estimatedCostUsd: cost } : null,
		answer, errors: meta.errors, cleanup: meta.cleanup,
		artifacts: {
			answer: answer.status === "ok" ? "answer.md" : null, meta: "meta.json", prompt: "prompt.md",
			command: artifact("command.json"), usage: artifact("usage.json"), diff: artifact("diff.patch"),
			sessions: "sessions/",
		},
	};
	await json(join(runDir, "result.json"), result);
	return result;
}
