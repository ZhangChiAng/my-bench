import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { BASE_IMAGE, json, PI_VERSION, ROOT, THINKING_LEVELS } from "./common.ts";
import type { Thinking } from "./common.ts";
import { authFile, inspectImage } from "./image.ts";
import { fetchOfox, OFOX, ofoxProvider } from "./ofox.ts";
import type { Profile } from "./ofox.ts";
import { providerEnvNames } from "./providers.ts";

export interface ModelInfo {
	model: string;
	available: boolean;
	reasoning: boolean;
	thinkingLevels: Thinking[];
	contextWindow: number;
	maxTokens: number;
}

// Run in the pinned npm package directory so Node resolves pi's own pi-ai.
// Availability is a local credential check. Never emit provider config or headers.
const DEFAULT_CONFIG = join(ROOT, "config/pi/models.json");
const PROBE = `
import { ModelRuntime } from "./dist/core/model-runtime.js";
import { ReadOnlyAuthStorage } from "./dist/core/auth-storage.js";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";

const signal = AbortSignal.timeout(15000);
const runtime = await ModelRuntime.create({ credentials: new ReadOnlyAuthStorage(), allowModelNetwork: false, signal });
signal.throwIfAborted();
if (runtime.getError()) throw new Error("pi model configuration error");
const key = m => m.provider + "/" + m.id;
const available = new Set(runtime.getAvailableSnapshot().map(key));
console.log(JSON.stringify(runtime.getModels().map(m => ({
	model: key(m),
	available: available.has(key(m)),
	reasoning: m.reasoning,
	thinkingLevels: getSupportedThinkingLevels(m),
	contextWindow: m.contextWindow,
	maxTokens: m.maxTokens,
	...(process.argv[1] === "profiles" ? {
		thinkingLevelMap: m.thinkingLevelMap,
		adaptive: m.compat?.forceAdaptiveThinking,
		noTemperature: m.compat?.supportsTemperature === false,
	} : {}),
}))));
`;

async function catalog(imageId: string, config = DEFAULT_CONFIG, { profiles = false, withOfox = false } = {}): Promise<(ModelInfo & Profile)[]> {
	if (!(await lstat(config)).isFile()) throw new Error("config/pi/models.json 必须是普通文件");
	// The first pass only needs the pinned image's metadata, never account information.
	const auth = profiles ? undefined : await authFile();
	if (config.includes(":") || auth?.includes(":")) throw new Error("挂载路径不能包含冒号");
	const args = [
		"run", "--rm", "--network", "none", "--entrypoint", "node",
		"-w", "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent",
		"-e", "PI_OFFLINE=1", "-e", "PI_CODING_AGENT_DIR=/agent",
		"-v", `${config}:/agent/models.json:ro`,
	];
	if (auth) args.push("-v", `${auth}:/agent/auth.json:ro`);
	if (!profiles) for (const name of providerEnvNames(process.env, withOfox)) args.push("-e", name);
	args.push(imageId, "--input-type=module", "-e", PROBE);
	if (profiles) args.push("profiles");
	try {
		const output = execFileSync("docker", args, {
			encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
		});
		const models: ModelInfo[] = JSON.parse(output);
		if (!Array.isArray(models) || !models.every(m =>
			typeof m.model === "string" && typeof m.available === "boolean" && typeof m.reasoning === "boolean"
			&& Number.isFinite(m.contextWindow) && Number.isFinite(m.maxTokens)
			&& Array.isArray(m.thinkingLevels) && m.thinkingLevels.every(level => THINKING_LEVELS.includes(level))
		)) throw new Error();
		return models;
	} catch {
		// Both Docker errors and JSON parse errors can contain fragments of credentials.
		throw new Error("离线查询 pi 模型目录失败，请检查基础镜像、config/pi/models.json 和认证配置");
	}
}

/** Generate one isolated pi config, then let that same image resolve credentials and thinking levels offline. */
export async function snapshotModels(imageId: string, dir: string, withOfox: boolean, request = fetch) {
	if (!(await lstat(DEFAULT_CONFIG)).isFile()) throw new Error("config/pi/models.json 必须是普通文件");
	const file = join(dir, "models.json");
	let ofox;
	if (withOfox) {
		const source = await fetchOfox(request);
		const provider = ofoxProvider(source, await catalog(imageId, DEFAULT_CONFIG, { profiles: true }));
		const defaults = JSON.parse(await readFile(DEFAULT_CONFIG, "utf8"));
		defaults.providers[OFOX] = provider;
		await json(file, defaults);
		ofox = { syncedAt: new Date().toISOString(), count: provider.models.length };
	} else {
		await copyFile(DEFAULT_CONFIG, file);
	}
	const models = await catalog(imageId, file, { withOfox });
	return { models, ofox };
}

export async function previewOfox(imageId: string) {
	const root = join(ROOT, "runs");
	await mkdir(root, { recursive: true, mode: 0o700 });
	const dir = await mkdtemp(join(root, ".preview-"));
	try {
		const result = await snapshotModels(imageId, dir, true);
		return { ...result, config: await readFile(join(dir, "models.json"), "utf8") };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function queryModels(options: { all?: boolean; provider?: string; model?: string; withOfox?: boolean }) {
	const vendor = JSON.parse(await readFile(join(ROOT, "vendor/pi-lead/VENDOR.json"), "utf8"));
	const imageId = inspectImage(BASE_IMAGE, vendor.sha256);
	const models = (options.withOfox ? (await previewOfox(imageId)).models : await catalog(imageId))
		.filter(m => !options.provider || m.model.startsWith(`${options.provider}/`))
		.filter(m => options.model ? m.model === options.model : options.all || m.available)
		.sort((a, b) => a.model.localeCompare(b.model, "en"));
	if (options.model && !models.length) throw new Error(`pi 模型目录中没有匹配项：${options.model}`);
	return { schemaVersion: 1, piVersion: PI_VERSION, imageId, models };
}
