import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BASE_IMAGE, copyTree, git, inside, json, PI_VERSION, ROOT, safeSegment, shellCommand, treeHash } from "./common.ts";
import type { RunOptions } from "./common.ts";
import { cleanupUnchanged, fingerprintWorkspace } from "./cleanup.ts";
import { collect } from "./collect.ts";
import { authFile, inspectImage } from "./image.ts";
import { previewOfox } from "./models.ts";
import { OFOX } from "./ofox.ts";
import { containerEnv, providerEnvNames } from "./providers.ts";
import { writeResult } from "./result.ts";
import { loadRoles, piArgs, prepareRole, subagentModels } from "./roles.ts";
import { planCases } from "./suites.ts";
import { materializeGitSource, parseGitSource } from "./sources.ts";
import type { GitSource } from "./sources.ts";

export interface ContainerConfig {
	runDir: string;
	image: string;
	pi: string[];
	interactive: boolean;
	hidePiLead?: boolean;
	fixedCatalog?: boolean;
	authPath?: string;
	envNames: string[];
	name: string;
}

export function dockerArgs(config: ContainerConfig): string[] {
	const args = ["run", "--rm", "--init", "--name", config.name, "--add-host", "host.docker.internal:host-gateway"];
	if (config.interactive) args.push("-it");
	for (const [host, container] of [["workspace", "workspace"], ["agent", "agent"], ["sessions", "sessions"]]) {
		const source = join(config.runDir, host);
		if (source.includes(":")) throw new Error("挂载路径不能包含冒号");
		args.push("-v", `${source}:/${container}:rw`);
	}
	if (config.authPath) {
		if (config.authPath.includes(":")) throw new Error("auth.json 路径不能包含冒号");
		args.push("-v", `${config.authPath}:/agent/auth.json:rw`);
	}
	if (config.hidePiLead) args.push("--tmpfs", "/opt/pi-lead:ro,size=64k");
	args.push("-e", "PI_CODING_AGENT_DIR=/agent");
	if (config.fixedCatalog) args.push("-e", "PI_OFFLINE=1");
	for (const name of config.envNames) args.push("-e", name);
	args.push(config.image, "pi", ...config.pi);
	return args;
}

export async function initializeWorkspace(
	repo: string | GitSource | null, runDir: string, { root = ROOT, dryRun = false } = {},
): Promise<string> {
	const workspace = join(runDir, "workspace");
	let expectedTree: string | undefined;
	if (typeof repo === "string") {
		if (!(await lstat(repo)).isDirectory()) throw new Error("repo/ 必须是目录，不能是符号链接");
		await copyTree(repo, workspace);
	} else if (repo === null) {
		await mkdir(workspace);
	} else {
		expectedTree = await materializeGitSource(repo, join(root, ".cache/sources"), workspace);
	}
	git(workspace, ["init", "--template=", "--initial-branch=main"]);
	git(workspace, ["config", "--local", "core.ignorecase", "false"]);
	git(workspace, ["config", "user.name", "my-bench"]);
	git(workspace, ["config", "user.email", "bench@localhost"]);
	// The remote tree can contain tracked files that also match its .gitignore.
	git(workspace, expectedTree ? ["add", "-f", "-A"] : ["add", "-A"]);
	if (expectedTree && git(workspace, ["write-tree"]) !== expectedTree) {
		throw new Error("工作区与题源提交的目录内容不一致，已停止运行");
	}
	git(workspace, ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Benchmark baseline"]);
	const baseline = git(workspace, ["rev-parse", "HEAD"]);
	// Kept outside the mounted workspace: the model cannot replace our diff's Git config/hooks.
	if (!dryRun) await cp(join(workspace, ".git"), join(runDir, "baseline.git"), { recursive: true });
	return baseline;
}

async function executeDocker(args: string[], interactive: boolean, runDir: string, containerName: string, jsonOutput = false) {
	const stdout = interactive ? undefined : await open(join(runDir, "events.jsonl"), "w", 0o600);
	const stderr = interactive ? undefined : await open(join(runDir, "stderr.log"), "w", 0o600);
	let receivedSignal: NodeJS.Signals | undefined;
	let stopping: Promise<void> | undefined;
	const stop = (signal: NodeJS.Signals) => {
		receivedSignal = signal;
		// Wait for container shutdown, not merely for the Docker client to exit.
		stopping ??= new Promise<void>((resolve) => {
			const stopper = spawn("docker", ["stop", "-t", "10", containerName], { stdio: "ignore" });
			stopper.once("error", () => resolve());
			stopper.once("close", () => resolve());
		});
	};
	const onInterrupt = () => stop("SIGINT");
	const onTerminate = () => stop("SIGTERM");
	process.on("SIGINT", onInterrupt);
	process.on("SIGTERM", onTerminate);
	try {
		return await new Promise<{ exitCode: number; signal: string | null }>((resolve, reject) => {
			// Keep the TUI on the terminal when stdout is reserved for a JSON document.
			const child = spawn("docker", args, {
				stdio: interactive ? ["inherit", jsonOutput ? 2 : 1, 2] : ["ignore", stdout!.fd, stderr!.fd],
				env: containerEnv(process.env),
			});
			child.on("error", reject);
			child.on("close", (code, signal) => resolve({ exitCode: code ?? (receivedSignal === "SIGINT" ? 130 : 1), signal: receivedSignal ?? signal }));
		});
	} finally {
		await stopping;
		process.off("SIGINT", onInterrupt);
		process.off("SIGTERM", onTerminate);
		await stdout?.close();
		await stderr?.close();
		// A disconnected/killed client can leave a container alive despite --rm.
		try { execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore", timeout: 30_000 }); }
		catch { /* Normally already removed by docker run --rm. */ }
	}
}

export async function readRunInputs(options: Pick<RunOptions, "task" | "role">, root = ROOT) {
	if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(options.task)) throw new Error("task 必须是 tasks/ 下的单个目录名");
	const taskDir = join(root, "tasks", options.task);
	if (!inside(join(root, "tasks"), await realpath(taskDir))) throw new Error("题目目录不能指向 tasks/ 外部");
	for (const file of ["task.json", "prompt.md"]) {
		if (!(await lstat(join(taskDir, file))).isFile()) throw new Error(`${file} 必须是普通文件`);
	}
	const task = JSON.parse(await readFile(join(taskDir, "task.json"), "utf8"));
	if (!task || typeof task !== "object" || Array.isArray(task) || Object.keys(task).some((key) => !["image", "repo", "cleanup"].includes(key))) throw new Error("task.json 只能包含 image、repo、cleanup 字段");
	if (task.image !== undefined && (typeof task.image !== "string" || !task.image.trim() || task.image.startsWith("-") || /\s/.test(task.image))) throw new Error("task.json.image 无效");
	const repo = task.repo === undefined ? join(taskDir, "repo") : task.repo === null ? null : parseGitSource(task.repo);
	const policy = task.cleanup === undefined ? "keep" : task.cleanup;
	if (policy !== "keep" && policy !== "if-unchanged") throw new Error("task.json.cleanup 必须为 keep 或 if-unchanged");
	const prompt = await readFile(join(taskDir, "prompt.md"), "utf8");
	if (!prompt.trim()) throw new Error("prompt.md 不能为空");
	const vendorDir = join(root, "vendor/pi-lead");
	const vendor = JSON.parse(await readFile(join(vendorDir, "VENDOR.json"), "utf8"));
	if (await treeHash(vendorDir) !== vendor.sha256) throw new Error("vendor/pi-lead 内容与 VENDOR.json 不符，请通过同步脚本更新");
	const role = (await loadRoles(vendorDir)).get(options.role);
	if (!role) throw new Error(`未知角色：${options.role}`);
	return { task, repo, policy, prompt, vendor, role, image: task.image ?? BASE_IMAGE };
}

export interface RunSnapshot {
	round: { id: string; suite: string; index: number; modelsSha256: string };
	models: string;
	imageId: string;
	inputHash: string;
	baselineTree?: string;
}

export async function inputHash({ task, prompt, role, vendor }: Awaited<ReturnType<typeof readRunInputs>>) {
	const extensions = await treeHash(join(ROOT, "config/pi/extensions"));
	return createHash("sha256").update(JSON.stringify([task, prompt, role, vendor.sha256, PI_VERSION, extensions])).digest("hex");
}

export async function prepareRun(options: RunOptions, root = ROOT, snapshot?: RunSnapshot) {
	const inputs = await readRunInputs(options, root);
	if (snapshot && snapshot.inputHash !== await inputHash(inputs)) throw new Error("题目或运行环境已变化，请重新开始一轮评测");
	const { repo, policy, prompt, vendor, role, image } = inputs;
	if (options.interactive && !role.interactive && role.name !== "plain") throw new Error(`${role.name} 角色仅支持单次模式，不能使用 --interactive`);
	if (!role.subagents && [options.scoutModel, options.workerModel, options.scoutThinking, options.workerThinking].some(Boolean)) throw new Error("子 agent 参数只适用于 lead 角色");
	const interactive = Boolean(options.interactive || role.interactive);
	const hidePiLead = !role.subagents;
	// An explicit OFOX run outside a suite is a single experiment, even when only a child uses OFOX.
	const selections = [options, ...Object.values(subagentModels(role, options))].filter(s => s.model.startsWith(OFOX + "/"));
	let imageId = snapshot?.imageId;
	let modelsConfig = snapshot?.models;
	let ofox;
	if (!snapshot && selections.length) {
		imageId = inspectImage(image, vendor.sha256);
		const preview = await previewOfox(imageId);
		planCases({ name: "run", models: selections.map(s => ({ model: s.model, thinking: [s.thinking] })) }, preview.models);
		modelsConfig = preview.config;
		ofox = preview.ofox;
	}
	// 北京时间固定为 UTC+8，不依赖宿主机时区；目录名保留时区偏移。
	const timestamp = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString()
		.replace(/[:.]/g, "-").replace(/Z$/, "+0800");
	const modelName = options.model.slice(options.model.indexOf("/") + 1);
	const id = `${safeSegment(options.task)}_${safeSegment(modelName)}_${options.thinking}_${safeSegment(options.role)}_${timestamp}_${randomUUID().slice(0, 8)}`;
	const runDir = join(root, "runs", id);
	await mkdir(runDir, { recursive: true, mode: 0o700 });
	for (const name of ["agent", "sessions"]) await mkdir(join(runDir, name), { mode: 0o700 });
	const baseline = await initializeWorkspace(repo, runDir, { root, dryRun: options.dryRun });
	const workspace = join(runDir, "workspace");
	const baselineTree = git(workspace, ["rev-parse", "HEAD^{tree}"]);
	if (snapshot?.baselineTree && baselineTree !== snapshot.baselineTree) throw new Error("题源初始树与本轮已有运行不一致");
	const shouldCheck = policy === "if-unchanged" && !options.dryRun;
	const initialFingerprint = shouldCheck ? await fingerprintWorkspace(workspace).catch(() => undefined) : undefined;
	// Runner-owned defaults only; never copy the host's pi configuration.
	await copyTree(join(ROOT, "config/pi"), join(runDir, "agent"));
	if (modelsConfig) await writeFile(join(runDir, "agent/models.json"), modelsConfig);
	await prepareRole(join(runDir, "agent"), role, options);
	await writeFile(join(runDir, "prompt.md"), prompt, { mode: 0o600 });
	const config: ContainerConfig = {
		runDir, image: imageId ?? image, interactive, hidePiLead, pi: piArgs(role, options, prompt), fixedCatalog: Boolean(modelsConfig),
		authPath: await authFile(), envNames: providerEnvNames(process.env, selections.length > 0), name: `my-bench-${randomUUID()}`,
	};
	const meta = {
		task: options.task, role: options.role, model: options.model, thinking: options.thinking, interactive,
		repo: typeof repo === "string" ? undefined : repo, baselineTree,
		cleanup: { policy, status: shouldCheck ? "pending" : "kept", reason: options.dryRun ? "dry-run" : shouldCheck ? "" : "按配置保留" },
		piVersion: PI_VERSION, piLead: vendor, image, imageId: imageId ?? null, baseline,
		round: snapshot?.round, ofox,
		subagents: role.subagents ? JSON.parse(await readFile(join(runDir, "agent/lead.json"), "utf8")).agents : undefined,
		roleSource: role.source, roleTools: role.tools, envNames: config.envNames, authMounted: Boolean(config.authPath),
		createdAt: new Date().toISOString(), startedAt: null as string | null, endedAt: null as string | null,
		durationMs: null as number | null, exitCode: null as number | null, signal: null as string | null,
		status: options.dryRun ? "dry-run" : "prepared", errors: [] as string[],
	};
	return { runDir, baseline, config, meta, initialFingerprint };
}

export async function finishRun(prepared: Awaited<ReturnType<typeof prepareRun>>, log = console.log) {
	const { runDir, baseline, meta, initialFingerprint } = prepared;
	let collected: Awaited<ReturnType<typeof collect>> | undefined;
	try {
		collected = await collect(runDir, baseline);
		const { usage, errors } = collected;
		meta.errors.push(...errors);
		if (usage.failures.length) meta.errors.push(`会话中记录 ${usage.failures.length} 个模型/子 agent 失败，见 usage.json`);
		if (usage.warnings.length) meta.errors.push(`会话收集有 ${usage.warnings.length} 个警告，见 usage.json`);
		log(`usage 合计：${JSON.stringify(usage.total)}`);
	} catch (error) { meta.errors.push(`收集失败：${(error as Error).message}`); }
	meta.status = meta.exitCode === 0 && !meta.errors.length ? "completed" : "failed";
	if (meta.cleanup.status === "pending") {
		// Persist the run record before discarding any reproducible files.
		await json(join(runDir, "meta.json"), meta);
		const outcome = await cleanupUnchanged(runDir, initialFingerprint, meta.status === "completed");
		Object.assign(meta.cleanup, outcome);
		if (outcome.status === "failed") {
			meta.errors.push(outcome.reason);
			meta.status = "failed";
		}
		log(`工作区${outcome.status === "removed" ? "已精简" : outcome.status === "kept" ? "已保留" : "精简失败"}：${outcome.reason}`);
	}
	await json(join(runDir, "meta.json"), meta);
	return writeResult(prepared, collected?.answer ?? { status: "invalid", reason: "会话收集失败" }, collected?.usage);
}

export async function withRunLock<T>(action: () => Promise<T>): Promise<T> {
	await mkdir(join(ROOT, "runs"), { recursive: true, mode: 0o700 });
	const lockPath = join(ROOT, "runs/.run.lock");
	const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "EEXIST") throw new Error("已有运行锁 runs/.run.lock；不要并发刷新 OAuth。确认无运行后可手动删除旧锁。");
		throw error;
	});
	try {
		await lock.writeFile(`${process.pid}\n`);
		return await action();
	} finally {
		await lock.close();
		await rm(lockPath, { force: true });
	}
}

export async function run(options: RunOptions) {
	return options.dryRun ? runOnce(options) : withRunLock(() => runOnce(options));
}

/** Caller holds the run lock for the entire operation, including round bookkeeping. */
export async function runOnce(options: RunOptions, snapshot?: RunSnapshot) {
	const log = options.json ? console.error : console.log;
	const terminal = options.json ? process.stderr : process.stdout;
	if (!options.dryRun && (options.interactive || options.role === "lead") && (!process.stdin.isTTY || !terminal.isTTY)) throw new Error("交互模式需要真实终端；请在终端中运行");
	const prepared = await prepareRun(options, ROOT, snapshot);
	const { runDir, config, meta } = prepared;
	await json(join(runDir, "meta.json"), meta);
	log(`产物目录：${runDir}`);
	if (options.dryRun) {
		const args = dockerArgs(config);
		await json(join(runDir, "command.json"), { command: "docker", args });
		if (!options.json) log(shellCommand("docker", args));
		return await writeResult(prepared, { status: "not-run" });
	}
	meta.startedAt = new Date().toISOString();
	const started = performance.now();
	try {
		if (snapshot || !meta.imageId) meta.imageId = inspectImage(config.image, meta.piLead.sha256);
		if (snapshot && meta.imageId !== snapshot.imageId) throw new Error("实际镜像与本轮快照不一致");
		config.image = meta.imageId;
		const args = dockerArgs(config);
		await json(join(runDir, "command.json"), { command: "docker", args });
		meta.status = "running";
		await json(join(runDir, "meta.json"), meta);
		if (!options.json) log(shellCommand("docker", args));
		const outcome = await executeDocker(args, config.interactive, runDir, config.name, options.json);
		meta.exitCode = outcome.exitCode;
		meta.signal = outcome.signal;
		if (outcome.signal) meta.errors.push(`运行被信号中断：${outcome.signal}`);
	} catch (error) {
		meta.errors.push((error as Error).message);
	}
	meta.endedAt = new Date().toISOString();
	meta.durationMs = Math.round(performance.now() - started);
	const summary = await finishRun(prepared, log);
	log(`容器退出码：${meta.exitCode ?? "未启动"}；状态：${meta.status}`);
	for (const error of meta.errors) console.error(error);
	return summary;
}
