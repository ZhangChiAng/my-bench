export const PROXY_URL_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const;
export const PROXY_ENV = [...PROXY_URL_ENV, "NO_PROXY", "no_proxy"] as const;

// pi 1.7.0 docs/providers.md. Only names go into argv/metadata; never credential values.
// File/profile based credentials are intentionally excluded: no extra host mounts.
export const PROVIDER_ENV = [
	"ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANT_LING_API_KEY",
	"OPENAI_API_KEY", "OFOX_API_KEY", "DEEPSEEK_API_KEY", "NVIDIA_API_KEY", "GEMINI_API_KEY",
	"COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "MISTRAL_API_KEY", "GROQ_API_KEY",
	"CEREBRAS_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "AI_GATEWAY_API_KEY",
	"ZAI_API_KEY", "ZAI_CODING_CN_API_KEY", "OPENCODE_API_KEY", "RADIUS_API_KEY",
	"TYPESAFE_API_KEY", "HF_TOKEN", "FIREWORKS_API_KEY", "TOGETHER_API_KEY", "BASETEN_API_KEY",
	"KIMI_API_KEY", "META_API_KEY", "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "MOONSHOT_API_KEY",
	"QWEN_TOKEN_PLAN_TEAM_API_KEY", "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
	"QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY", "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
	"XIAOMI_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY", "XIAOMI_TOKEN_PLAN_AMS_API_KEY", "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
	"AZURE_OPENAI_API_KEY", "AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_RESOURCE_NAME",
	"AZURE_OPENAI_DEPLOYMENT_NAME_MAP", "AZURE_OPENAI_API_VERSION",
	"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
	"AWS_REGION", "AWS_DEFAULT_REGION",
	"CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID",
	"GOOGLE_CLOUD_API_KEY", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
	...PROXY_ENV,
] as const;

export function providerEnvNames(env: NodeJS.ProcessEnv = process.env, withOfox = false): string[] {
	return PROVIDER_ENV.filter(name => Boolean(env[name]) && (name !== "OFOX_API_KEY" || withOfox));
}

export function rewriteProxyUrl(value: string): string {
	// Match the full authority so credentials/path text stays intact, without URL normalization.
	return value.replace(
		/^((?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/?#]*@)?)(?:127\.0\.0\.1|localhost|\[::1\])(:\d+)?(?=[/?#]|$)/i,
		"$1host.docker.internal$2",
	);
}

export function containerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const result = { ...env };
	for (const name of PROXY_URL_ENV) {
		const value = env[name];
		if (value) result[name] = rewriteProxyUrl(value);
	}
	return result;
}
