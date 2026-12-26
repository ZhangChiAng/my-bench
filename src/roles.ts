import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunOptions } from "./common.ts";
import { json } from "./common.ts";

export interface Role {
	name: string;
	args: string[];
	interactive: boolean;
	prompt?: string;
	tools?: string[];
	source?: string;
	subagents?: string[];
}

/** Built-in modes; all agents/*.md definitions are discovered as standalone roles. */
const MODES: Role[] = [
	{ name: "plain", args: ["-ne"], interactive: false },
	{ name: "lead", args: ["-ne", "-e", "/opt/pi-lead", "--lead"], interactive: true, subagents: ["scout", "worker"] },
];

function scalar(value: string): string {
	return value.trim().replace(/^(?:"(.*)"|'(.*)')$/, "$1$2");
}

/** Dependency-free subset used by the vendored files: scalar name, CSV/inline/block tools. */
export function parseAgent(markdown: string): { name: string; prompt: string; tools?: string[] } {
	const match = markdown.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
	if (!match) throw new Error("角色缺少 YAML frontmatter");
	const lines = match[1].split(/\r?\n/);
	const names = lines.filter((line) => /^name:/.test(line));
	const name = names.length === 1 ? scalar(names[0].slice(5)) : "";
	if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name)) throw new Error("角色 name 缺失或无效");
	const toolLines = lines.map((line, i) => /^tools:/.test(line) ? i : -1).filter((i) => i >= 0);
	if (toolLines.length > 1) throw new Error(`角色 ${name} 重复定义 tools`);
	let tools: string[] | undefined;
	if (toolLines.length) {
		const index = toolLines[0];
		let raw = lines[index].slice(6).trim();
		if (!raw) {
			const items: string[] = [];
			for (const line of lines.slice(index + 1)) {
				const item = line.match(/^\s+-\s+(.+)$/);
				if (!item) break;
				items.push(item[1]);
			}
			raw = items.join(",");
		}
		raw = scalar(raw);
		if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);
		tools = raw.split(",").map(scalar).filter(Boolean);
		if (tools.some((tool) => !/^[a-zA-Z_][a-zA-Z0-9_.*-]*$/.test(tool))) {
			throw new Error(`角色 ${name} 的 tools 格式不支持；请使用工具名 CSV 或列表`);
		}
		// pi-lead treats missing/empty tools as pi defaults, not as --no-tools.
		if (!tools.length) tools = undefined;
	}
	return { name, tools, prompt: match[2].trim() };
}

export async function loadRoles(vendorDir: string): Promise<Map<string, Role>> {
	const roles = new Map(MODES.map((role) => [role.name, { ...role }]));
	for (const file of (await readdir(join(vendorDir, "agents"))).sort()) {
		if (!file.endsWith(".md")) continue;
		const source = `agents/${file}`;
		const agent = parseAgent(await readFile(join(vendorDir, source), "utf8"));
		if (roles.has(agent.name)) throw new Error(`角色名冲突：${agent.name}`);
		roles.set(agent.name, { ...agent, args: ["-ne"], interactive: false, source });
	}
	return roles;
}

export function subagentModels(role: Role, options: RunOptions) {
	return Object.fromEntries((role.subagents ?? []).map(name => [name, {
		model: (name === "scout" ? options.scoutModel : name === "worker" ? options.workerModel : undefined) ?? options.model,
		thinking: (name === "scout" ? options.scoutThinking : name === "worker" ? options.workerThinking : undefined) ?? options.thinking,
	}]));
}

export async function prepareRole(agentDir: string, role: Role, options: RunOptions): Promise<void> {
	if (role.prompt !== undefined) await writeFile(join(agentDir, "role-prompt.md"), `${role.prompt}\n`);
	if (role.subagents) {
		await json(join(agentDir, "lead.json"), { agents: subagentModels(role, options) });
	}
}

export function piArgs(role: Role, options: RunOptions, prompt: string): string[] {
	const args = ["-ns", "-np", "-a", "--model", options.model, "--thinking", options.thinking, "--session-dir", "/sessions", ...role.args];
	// -ne still blocks other extensions; lead's children discover this via /agent/extensions.
	args.push("-e", "/agent/extensions/openai-codex-fast.ts");
	if (role.tools) args.push("--tools", role.tools.join(","));
	if (role.prompt !== undefined) args.push("--append-system-prompt", "/agent/role-prompt.md");
	const interactive = Boolean(options.interactive || role.interactive);
	if (!interactive) args.push("-p", "--mode", "json");
	args.push("--", prompt);
	return args;
}
