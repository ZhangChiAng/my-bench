import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { json, PI_VERSION, ROOT } from "./common.ts";
import { inspectImage } from "./image.ts";
import { snapshotModels } from "./models.ts";
import { OFOX } from "./ofox.ts";
import { inputHash, readRunInputs, runOnce, withRunLock } from "./run.ts";
import { loadSuite, planCases } from "./suites.ts";

const ROUNDS = join(ROOT, "runs/rounds");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export async function startRound(name: string, task: string, role: string, stopOnCorrect = false) {
	const suite = await loadSuite(name);
	const inputs = await readRunInputs({ task, role });
	const imageId = inspectImage(inputs.image, inputs.vendor.sha256);
	await mkdir(ROUNDS, { recursive: true, mode: 0o700 });
	const temp = await mkdtemp(join(ROUNDS, ".prepare-"));
	try {
		const withOfox = suite.models.some(m => m.model.startsWith(OFOX + "/"));
		const { models, ofox } = await snapshotModels(imageId, temp, withOfox);
		const cases = planCases(suite, models);
		const plan = {
			schemaVersion: 1, createdAt: new Date().toISOString(), suite, task, role, stopOnCorrect,
			piVersion: PI_VERSION, imageId, inputHash: await inputHash(inputs),
			modelsSha256: digest(await readFile(join(temp, "models.json"), "utf8")), ofox,
			catalog: models.filter(m => suite.models.some(entry => entry.model === m.model)), cases,
		};
		await json(join(temp, "plan.json"), plan);
		const roundId = digest(await readFile(join(temp, "plan.json"), "utf8")).slice(0, 24);
		const roundDir = join(ROUNDS, roundId);
		await json(join(temp, "progress.json"), []);
		await rename(temp, roundDir);
		return { roundId, roundDir, ...plan };
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}

type Plan = Omit<Awaited<ReturnType<typeof startRound>>, "roundId" | "roundDir">;
type Result = Awaited<ReturnType<typeof runOnce>>;
const VERDICTS = ["correct", "incorrect", "uncertain"] as const;
type Attempt = Pick<Result, "runId" | "status" | "actualModel" | "actualThinking" | "baselineTree"> & {
	index: number;
	answerStatus: Result["answer"]["status"];
	review?: { verdict: typeof VERDICTS[number]; reason: string; reviewedAt: string };
};

async function loadRound(roundId: string) {
	if (!/^[0-9a-f]{24}$/.test(roundId)) throw new Error("轮次 ID 无效");
	const dir = join(ROUNDS, roundId);
	if (!(await lstat(dir)).isDirectory()) throw new Error("轮次必须是普通目录");
	async function read(name: string) {
		const file = join(dir, name);
		if (!(await lstat(file)).isFile()) throw new Error("轮次文件异常");
		return readFile(file, "utf8");
	}
	const raw = await read("plan.json");
	if (digest(raw).slice(0, 24) !== roundId) throw new Error("评测计划被修改");
	const plan: Plan = JSON.parse(raw);
	const models = await read("models.json");
	if (digest(models) !== plan.modelsSha256) throw new Error("模型快照被修改");
	const attempts: Attempt[] = JSON.parse(await read("progress.json"));
	return { dir, plan, models, attempts };
}

// All changes to progress are serialized by the same lock as ordinary runs.
async function saveAttempts(dir: string, attempts: Attempt[]) {
	await json(join(dir, "progress.tmp"), attempts);
	await rename(join(dir, "progress.tmp"), join(dir, "progress.json"));
}

// Only an explicit external review of the requested configuration may stop testing this model.
function caseStates(plan: Plan, attempts: Attempt[]) {
	const stopped = new Set<string>();
	const waiting = new Set<string>();
	return plan.cases.map(c => {
		const last = attempts.findLast(a => a.index === c.index);
		if (!last) {
			if (plan.stopOnCorrect && stopped.has(c.model)) return { ...c, status: "skipped" };
			if (plan.stopOnCorrect && waiting.has(c.model)) return { ...c, status: "blocked" };
			waiting.add(c.model);
			return { ...c, status: "pending" };
		}
		const verified = last.status === "completed" && last.answerStatus === "ok"
			&& last.actualModel === c.model && last.actualThinking === c.thinking;
		if (verified && last.review?.verdict === "correct") stopped.add(c.model);
		if (last.status === "completed" && !last.review) waiting.add(c.model);
		const status = last.status === "failed" ? "failed" : last.review ? "reviewed" : "awaiting-review";
		return { ...c, status, runId: last.runId, verified, verdict: last.review?.verdict };
	});
}

export async function roundStatus(roundId: string) {
	const { dir, plan, attempts } = await loadRound(roundId);
	const cases = caseStates(plan, attempts);
	return { ...plan, roundId, roundDir: dir, cases, attempts };
}

export async function recordReview(roundId: string, runId: string, value: string, reason: string) {
	const verdict = VERDICTS.find(v => v === value);
	if (!verdict || !reason.trim()) throw new Error("请提供 correct、incorrect 或 uncertain 和非空评审依据");
	return withRunLock(async () => {
		const { dir, attempts } = await loadRound(roundId);
		const attempt = attempts.find(a => a.runId === runId);
		if (!attempt || attempt.status !== "completed") throw new Error("只能评审本轮已完成的运行");
		if (attempt.review) throw new Error("已记录该运行的评审");
		attempt.review = { verdict, reason, reviewedAt: new Date().toISOString() };
		await saveAttempts(dir, attempts);
		return roundStatus(roundId);
	});
}

export async function runCase(roundId: string, index: number, flags: { json?: boolean; dryRun?: boolean }) {
	const execute = async () => {
		const { plan, models, dir, attempts } = await loadRound(roundId);
		const item = caseStates(plan, attempts).find(c => c.index === index);
		if (!item) throw new Error("评测序号无效");
		if (!flags.dryRun && !["pending", "failed"].includes(item.status)) {
			throw new Error(`该配置当前为 ${item.status}，请用 suite status 查看记录`);
		}
		const { task, role, imageId, inputHash, modelsSha256 } = plan;
		const result = await runOnce({ task, role, model: item.model, thinking: item.thinking, ...flags }, {
			round: { id: roundId, suite: plan.suite.name, index, modelsSha256 },
			imageId, inputHash, models, baselineTree: attempts[0]?.baselineTree,
		});
		if (!flags.dryRun) {
			const { runId, status, actualModel, actualThinking, baselineTree } = result;
			attempts.push({ index, runId, status, actualModel, actualThinking, baselineTree, answerStatus: result.answer.status });
			await saveAttempts(dir, attempts);
		}
		return result;
	};
	return flags.dryRun ? execute() : withRunLock(execute);
}
