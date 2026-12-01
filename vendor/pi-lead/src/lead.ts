/**
 * Lead 模式
 *
 * `/lead`（或启动时加 `--lead`）切换 lead 模式。开启时，主 agent 只保留 `subagent` 工具，
 * 并以独立的 <plan_format> 提示词段落获得规划输出格式。关闭时，`subagent` 工具不启用，
 * 并恢复之前的工具集。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PLAN_FORMAT = fs.readFileSync(
	path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plan-format.md"),
	"utf8",
);

const MODE_NAME = "lead";
const TOOL_NAME = "subagent";

/** 注册到 subagent 工具上，指导 lead 如何分派 scout 和 worker。 */
export const LEAD_PROMPT_GUIDELINES = [
	"Your context window is the most expensive resource in this session and should stay focused on the conversation with the user. Use subagent to delegate hands-on work so that only distilled results, not raw tool output, enter your context.",
	'Use subagent with agent "scout" for all read-only work: locating, reading, and tracing code, and read-only commands such as git log. Run independent scouts in parallel.',
	'Use subagent with agent "worker" for all work that changes files or system state: file edits, builds and tests, other commands.',
	'Make plans yourself from scout findings and discuss them with the user. Use subagent with agent "worker" only after the user approves the plan.',
	"Tasks sent via subagent run without this conversation's context: include the relevant background, decisions, and file paths, and state what the result should contain.",
];

interface LeadState {
	enabled: boolean;
	toolsBefore?: string[];
}

export function registerLeadMode(pi: ExtensionAPI): void {
	let enabled = false;
	let toolsBefore: string[] | undefined;

	pi.registerFlag(MODE_NAME, {
		description: "Start in lead mode (main agent plans and delegates to subagents)",
		type: "boolean",
		default: false,
	});

	function updateStatus(ctx: ExtensionContext): void {
		ctx.ui.setStatus(MODE_NAME, enabled ? ctx.ui.theme.fg("accent", "lead") : undefined);
	}

	function enableLeadTools(): void {
		if (toolsBefore === undefined) {
			toolsBefore = pi.getActiveTools().filter((name) => name !== TOOL_NAME);
		}
		pi.setActiveTools([TOOL_NAME]);
	}

	function restoreTools(): void {
		pi.setActiveTools(toolsBefore ?? pi.getActiveTools().filter((name) => name !== TOOL_NAME));
		toolsBefore = undefined;
	}

	function persistState(): void {
		pi.appendEntry<LeadState>(MODE_NAME, { enabled, toolsBefore });
	}

	function setLeadMode(next: boolean, ctx: ExtensionContext): void {
		if (next === enabled) {
			ctx.ui.notify(`Lead mode is already ${enabled ? "on" : "off"}.`, "info");
			return;
		}
		enabled = next;
		if (enabled) {
			enableLeadTools();
			ctx.ui.notify("Lead mode on. Main agent plans and delegates via subagent.", "info");
		} else {
			restoreTools();
			ctx.ui.notify("Lead mode off. Previous tools restored.", "info");
		}
		updateStatus(ctx);
		persistState();
	}

	pi.registerCommand(MODE_NAME, {
		description: "Toggle lead mode: main agent plans and delegates to subagents (on|off)",
		getArgumentCompletions: (prefix: string) => {
			const items = ["on", "off"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "") setLeadMode(!enabled, ctx);
			else if (arg === "on") setLeadMode(true, ctx);
			else if (arg === "off") setLeadMode(false, ctx);
			else ctx.ui.notify(`Usage: /${MODE_NAME} [on|off]`, "warning");
		},
	});

	// 在启动、reload、恢复会话和 fork 时恢复状态。subagent 进程以 --no-session
	// 运行且不带 --lead，因此永远不会进入 lead 模式。
	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag(MODE_NAME) === true) {
			enabled = true;
		}

		const entry = ctx.sessionManager
			.getEntries()
			.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === MODE_NAME)
			.pop() as { data?: LeadState } | undefined;
		if (entry?.data) {
			enabled = entry.data.enabled ?? enabled;
			toolsBefore = entry.data.toolsBefore ?? toolsBefore;
		}

		if (enabled) {
			enableLeadTools();
		}
		updateStatus(ctx);
	});

	pi.on("before_agent_start", (event) => {
		if (!enabled) return;
		event.systemPromptOptions.sections.plan_format = PLAN_FORMAT;
	});
}
