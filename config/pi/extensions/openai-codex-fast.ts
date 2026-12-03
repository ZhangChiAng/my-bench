import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Request Fast service for Codex without changing the selected thinking level. */
export default function enableCodexFast(pi: ExtensionAPI): void {
	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.provider !== "openai-codex") return;
		const payload = event.payload;
		if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
		return { ...payload, service_tier: "priority" };
	});
}
