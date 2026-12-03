import assert from "node:assert/strict";
import test from "node:test";
import enableCodexFast from "../config/pi/extensions/openai-codex-fast.ts";

type RequestHook = (event: { payload: unknown }, ctx: { model?: { provider: string } }) => unknown;

function requestHook(): RequestHook {
	let hook: RequestHook | undefined;
	enableCodexFast({
		on(event, handler) {
			assert.equal(event, "before_provider_request");
			assert.equal(hook, undefined);
			hook = handler as RequestHook;
			return () => {};
		},
	} as Parameters<typeof enableCodexFast>[0]);
	assert.ok(hook);
	return hook;
}

test("Codex Fast sets priority without mutating the payload or changing thinking", () => {
	const hook = requestHook();
	for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		const payload = Object.freeze({
			model: "gpt-6-astra", reasoning: Object.freeze({ effort }),
			input: [{ role: "user", content: "hello" }], service_tier: "auto",
		});
		assert.deepEqual(hook({ payload }, { model: { provider: "openai-codex" } }), {
			...payload, service_tier: "priority",
		});
		assert.equal(payload.service_tier, "auto");
	}
	assert.deepEqual(hook({ payload: {} }, { model: { provider: "openai-codex" } }), { service_tier: "priority" });
});

test("Codex Fast leaves other providers and non-object payloads unchanged", () => {
	const hook = requestHook();
	const payload = Object.freeze({ model: "gpt-6-astra", reasoning: { effort: "high" } });
	for (const provider of ["deepseek", "anthropic", "openai", "azure", "openrouter"]) {
		assert.equal(hook({ payload }, { model: { provider } }), undefined);
	}
	assert.equal(hook({ payload }, {}), undefined);
	for (const value of [undefined, null, "payload", 1, true, []]) {
		assert.equal(hook({ payload: value }, { model: { provider: "openai-codex" } }), undefined);
	}
});
