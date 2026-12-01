/**
 * pi-lead 的配置
 *
 * agent 定义随包发布（`<包目录>/agents/*.md`）。
 * 每台机器各自的模型和思考级别来自 `~/.pi/agent/lead.json`。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";

export const PACKAGE_AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");

export function getConfigPath(): string {
	return path.join(getAgentDir(), "lead.json");
}

interface AgentOverride {
	model?: string;
	thinking?: string;
}

/**
 * 从 lead.json 读取每个 agent 的覆盖配置。文件不存在表示没有覆盖；
 * 文件无法读取或格式错误时抛错，由调用方报告。
 */
function loadOverrides(): Record<string, AgentOverride> {
	const configPath = getConfigPath();
	let raw: string;
	try {
		raw = fs.readFileSync(configPath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Cannot read ${configPath}: ${(error as Error).message}`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`Invalid JSON in ${configPath}: ${(error as Error).message}`);
	}

	const agents = (parsed as { agents?: unknown } | null)?.agents;
	if (!agents || typeof agents !== "object") return {};

	const overrides: Record<string, AgentOverride> = {};
	for (const [name, value] of Object.entries(agents as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const { model, thinking } = value as { model?: unknown; thinking?: unknown };
		overrides[name] = {
			model: typeof model === "string" && model.trim() ? model.trim() : undefined,
			thinking: typeof thinking === "string" && thinking.trim() ? thinking.trim() : undefined,
		};
	}
	return overrides;
}

/** 给 agent 应用 lead.json 的覆盖配置。每次调用都会重新读取该文件。 */
export function applyOverrides(agents: AgentConfig[]): AgentConfig[] {
	const overrides = loadOverrides();
	return agents.map((agent) => {
		const override = overrides[agent.name];
		if (!override) return agent;
		return {
			...agent,
			model: override.model ?? agent.model,
			thinking: override.thinking ?? agent.thinking,
		};
	});
}
