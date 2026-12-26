import type { Thinking } from "./common.ts";

export const OFOX = "ofox.ai";
const ORIGIN = "https://api.ofox.io";
const CHAT = "/v1/chat/completions";
const RESPONSES = "/v1/responses";

interface Entry {
	id: string;
	architecture: { input_modalities: string[]; output_modalities: string[] };
	context_length?: number;
	top_provider?: { context_length?: number; max_completion_tokens?: number };
	pricing?: Record<string, string>;
	is_deprecated?: boolean;
	supported_endpoints: string[];
	supported_parameters: string[];
}

export interface Profile {
	model: string;
	reasoning: boolean;
	thinkingLevelMap?: Partial<Record<Thinking, string | null>>;
	adaptive?: boolean;
	noTemperature?: boolean;
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(s => typeof s === "string");
}

// Public catalog requests never receive pi credentials, provider headers or user-supplied URLs.
async function readPublic(path: string, request: typeof fetch) {
	try {
		const response = await request(ORIGIN + path, { signal: AbortSignal.timeout(20_000), redirect: "error" });
		if (!response.ok || !response.body) throw new Error();
		const chunks = [];
		let bytes = 0;
		for await (const chunk of response.body) {
			bytes += chunk.length;
			if (bytes > 8 * 1024 * 1024) throw new Error();
			chunks.push(chunk);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new Error(`OFOX 公开目录 ${path} 读取失败，检查网络或稍后重试`);
	}
}

export async function fetchOfox(request = fetch) {
	const [main, google, anthropic] = await Promise.all([
		readPublic("/v1/models", request),
		readPublic("/gemini/v1beta/models", request),
		readPublic("/anthropic/v1/models", request),
	]);
	if (!Array.isArray(main?.data) || !main.data.length || !Array.isArray(google?.models)
		|| !Array.isArray(anthropic?.data) || anthropic.has_more || google.nextPageToken || main.has_more) {
		throw new Error("OFOX 模型目录为空或不完整");
	}
	const gemini = google.models.map((m: any) => m?.name);
	const claude = anthropic.data.map((m: any) => m?.id);
	if (!strings(gemini) || !strings(claude)) throw new Error("OFOX 协议目录格式无效");
	return { rows: main.data as Entry[], gemini: new Set(gemini), anthropic: new Set(claude) };
}

type Catalog = Awaited<ReturnType<typeof fetchOfox>>;

// Map only the profile, never the requested OFOX model ID or the URL used for inference.
function profileId(id: string) {
	if (id.startsWith("anthropic/")) return id.replaceAll(".", "-");
	if (/^(deepseek|ofox)\/deepseek-v4\.1-flash(-\d+)?$/.test(id)) return "deepseek/deepseek-flash";
	return id.replace(/^(?:z-ai|ofox)\/glm-/, "zai/glm-").replace(/^ofox\/kimi-/, "moonshotai/kimi-");
}

function protocol(row: Entry, catalog: Catalog, profile?: Profile) {
	const id = row.id;
	if (id.startsWith("google/") && catalog.gemini.has("models/" + id)) {
		return { api: "google-generative-ai", baseUrl: ORIGIN + "/gemini/v1beta" };
	}
	if (/^(anthropic|minimax)\//.test(id) && catalog.anthropic.has(id)) {
		return {
			api: "anthropic-messages", baseUrl: ORIGIN + "/anthropic",
			compat: { forceAdaptiveThinking: profile?.adaptive, supportsTemperature: profile?.noTemperature ? false : undefined },
		};
	}
	if (!row.supported_endpoints.includes(CHAT) || (id.startsWith("openai/") && row.supported_endpoints.includes(RESPONSES))) {
		return { api: "openai-responses" };
	}
	const format = /\/(deepseek-|kimi-k2)/.test(id) ? "deepseek" : id.includes("/glm-") ? "zai"
		: id.startsWith("qwen/") ? "qwen" : undefined;
	return {
		api: "openai-completions",
		compat: { maxTokensField: "max_tokens", thinkingFormat: format, supportsReasoningEffort: format === "qwen" ? false : undefined },
	};
}

function perMillion(raw = "0") {
	const price = Number(raw) * 1_000_000;
	if (!Number.isFinite(price) || price < 0) throw new Error("OFOX 模型价格无效");
	return Number(price.toPrecision(12));
}

export function ofoxProvider(catalog: Catalog, profiles: Profile[]) {
	const byId = new Map(profiles.map(p => [p.model, p]));
	const seen = new Set<string>();
	const models = [];
	for (const row of catalog.rows) {
		if (!row || typeof row.id !== "string" || !strings(row.supported_endpoints)
			|| !strings(row.architecture?.input_modalities) || !strings(row.architecture?.output_modalities)) {
			throw new Error("OFOX 模型目录格式无效");
		}
		const { id, architecture, pricing } = row;
		if (row.is_deprecated || !architecture.input_modalities.includes("text") || !architecture.output_modalities.includes("text")
			|| !row.supported_endpoints.some(e => e === CHAT || e === RESPONSES)) continue;
		// pi resolves names case-insensitively. Ambiguous IDs must not silently select a sibling.
		if (!/^[\w-]+\/[\w][\w.:-]*$/.test(id) || seen.has(id.toLowerCase()) || !strings(row.supported_parameters)) {
			throw new Error("OFOX 聊天模型 ID 重复或元数据无效");
		}
		seen.add(id.toLowerCase());
		const contextWindow = row.context_length || row.top_provider?.context_length;
		const maxTokens = row.top_provider?.max_completion_tokens;
		if (!contextWindow || !maxTokens || !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens)
			|| contextWindow < 1 || maxTokens < 1) continue;
		const profile = byId.get(profileId(id));
		// An older pi profile must not restore a capability removed by the gateway.
		const reasoning = profile?.reasoning !== false && row.supported_parameters.some(p => p === "reasoning" || p === "reasoning_effort");
		// A boolean reasoning switch doesn't advertise distinct effort levels.
		const toggleOnly = /^(qwen\/|.*\/kimi-k2)/.test(id);
		const thinkingLevelMap = toggleOnly
			? { ...profile?.thinkingLevelMap, minimal: null, low: null, medium: null, xhigh: null, max: null }
			: profile?.thinkingLevelMap;
		models.push({
			id, ...protocol(row, catalog, profile), contextWindow, maxTokens, reasoning,
			thinkingLevelMap: reasoning ? thinkingLevelMap : undefined,
			input: architecture.input_modalities.includes("image") ? ["text", "image"] : ["text"],
			cost: {
				input: perMillion(pricing?.prompt), output: perMillion(pricing?.completion),
				cacheRead: perMillion(pricing?.input_cache_read),
				cacheWrite: perMillion(pricing?.input_cache_write_5m ?? pricing?.input_cache_write),
			},
		});
	}
	if (!models.length) throw new Error("OFOX 没有可用的文本模型定义");
	models.sort((a, b) => a.id.localeCompare(b.id, "en"));
	return { baseUrl: ORIGIN + "/v1", api: "openai-completions", apiKey: "$OFOX_API_KEY", models };
}
