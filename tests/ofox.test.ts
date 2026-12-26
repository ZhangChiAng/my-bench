import assert from "node:assert/strict";
import test from "node:test";
import { fetchOfox, ofoxProvider } from "../src/ofox.ts";

const entry = {
	id: "demo/model", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
	context_length: 60000, top_provider: { max_completion_tokens: 9900 },
	pricing: { prompt: "0.000003", completion: "0.000010", input_cache_write_5m: "0.000005" },
	supported_endpoints: ["/v1/chat/completions", "/v1/responses"], supported_parameters: ["reasoning", "tools"],
};

const catalog = { gemini: new Set(["models/google/gemini-a"]), anthropic: new Set(["anthropic/claude-5.5"]) };

test("public OFOX catalogs use fixed origins, omit credentials and respect native protocol membership", async () => {
	const calls: string[] = [];
	const request: typeof fetch = async (url, options) => {
		calls.push(String(url));
		assert.equal(options?.redirect, "error");
		assert.equal(options?.headers, undefined);
		assert.ok(options?.signal);
		if (String(url).includes("/gemini/")) return Response.json({ models: [{ name: "models/google/gemini-a" }] });
		if (String(url).includes("/anthropic/")) return Response.json({ data: [{ id: "anthropic/claude-5.5" }] });
		return Response.json({ data: ["google/gemini-a", "anthropic/claude-5.5", "openai/gpt", "demo/model", "google/b"].map(id =>
			({ ...entry, id, baseUrl: "https://other.invalid", headers: { secret: "secret-value" }, apiKey: "!command" })) });
	};
	const provider = ofoxProvider(await fetchOfox(request), [
		{ model: "anthropic/claude-5-5", reasoning: true, adaptive: true, thinkingLevelMap: { max: "max", off: null } },
	]);
	assert.equal(calls.length, 3);
	assert.ok(calls.every(u => u.startsWith("https://api.ofox.io/")));
	assert.equal(provider.apiKey, "$OFOX_API_KEY");
	assert.doesNotMatch(JSON.stringify(provider), /other.invalid|secret-value|!command/);
	const [claude, demo, googleB, googleA, gpt] = provider.models;
	assert.equal(claude.api, "anthropic-messages");
	assert.deepEqual(claude.thinkingLevelMap, { max: "max", off: null });
	assert.equal(googleA.api, "google-generative-ai");
	assert.equal(googleB.api, "openai-completions");
	assert.equal(gpt.api, "openai-responses");
	assert.deepEqual(demo.cost, { input: 3, output: 10, cacheRead: 0, cacheWrite: 5 });
	assert.deepEqual(demo.input, ["text", "image"]);
	assert.equal(demo.maxTokens, 9900);
});

test("OFOX filters deprecated, non-chat and incomplete entries and keeps the exact public id", () => {
	const rows = [
		{ ...entry, id: "deepseek/deepseek-v4.1-flash" },
		{ ...entry, id: "demo/old", is_deprecated: true },
		{ ...entry, id: "demo/embed", supported_endpoints: ["/v1/embeddings"] },
		{ ...entry, id: "demo/image", architecture: { ...entry.architecture, output_modalities: ["image"] } },
		{ ...entry, id: "demo/incomplete", context_length: 0 },
		{ ...entry, id: "demo/code", supported_endpoints: ["/v1/responses"] },
	];
	const provider = ofoxProvider({ ...catalog, rows }, [
		{ model: "deepseek/deepseek-flash", reasoning: true, thinkingLevelMap: { low: "low", medium: null } },
	]);
	assert.deepEqual(provider.models.map(m => m.id), ["deepseek/deepseek-v4.1-flash", "demo/code"]);
	assert.equal(provider.models[0].thinkingLevelMap?.medium, null);
	assert.equal(provider.models[1].api, "openai-responses");
});

test("live OFOX capabilities constrain pi defaults and binary reasoning switches", () => {
	const rows = [
		{ ...entry, supported_parameters: ["tools"] },
		{ ...entry, id: "moonshotai/kimi-k2.7-code" },
	];
	const [simple, toggle] = ofoxProvider({ ...catalog, rows }, [
		{ model: entry.id, reasoning: true, thinkingLevelMap: { max: "max" } },
		{ model: rows[1].id, reasoning: true, thinkingLevelMap: { off: null } },
	]).models;
	assert.equal(simple.reasoning, false);
	assert.equal(simple.thinkingLevelMap, undefined);
	assert.equal(toggle.thinkingLevelMap?.off, null);
	assert.equal(toggle.thinkingLevelMap?.low, null);
});

test("OFOX refuses empty, malformed, duplicate and failed catalogs without returning transport secrets", async () => {
	for (const rows of [[], [entry, entry], [entry, { ...entry, id: "demo/MODEL" }], [{ ...entry, id: "a/../b" }], [{ ...entry, pricing: { ...entry.pricing, prompt: "-2" } }]]) {
		assert.throws(() => ofoxProvider({ ...catalog, rows }, []), /OFOX/);
	}
	for (const response of [new Response("private", { status: 403 }), new Response("private"), Response.json({ data: [] })]) {
		await assert.rejects(fetchOfox(async () => response.clone()), error => {
			assert.match(String(error), /OFOX/);
			assert.doesNotMatch(String(error), /private/);
			return true;
		});
	}
});
