import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { assertNode22, THINKING_LEVELS } from "./common.ts";
import type { RunOptions, Thinking } from "./common.ts";
import { run } from "./run.ts";

const HELP = `用法：
  node src/cli.ts run --task <id> --role <role> --model <provider/id> --thinking <level>
    [--dry-run] [--interactive] [--json]
    [--scout-model <provider/id> --worker-model <provider/id>]
    [--scout-thinking <level> --worker-thinking <level>]

角色：plain、lead，以及 vendor/pi-lead/agents/*.md（目前 scout、worker）。
lead 固定交互 TUI；plain 默认单次 JSON，可用 --interactive 进入交互 TUI；scout/worker 固定单次 JSON。
交互模式需要真实终端；--dry-run 只准备产物并打印 Docker 命令。
thinking: ${THINKING_LEVELS.join(" | ")}
`;

function model(value: string | undefined, required = false): string | undefined {
	if (value === undefined && !required) return undefined;
	if (!value || !/^[a-zA-Z0-9_.-]+\/[^\s]+$/.test(value)) throw new Error("model 必须为 provider/id");
	return value;
}

function thinking(value: string | undefined, required = false): Thinking | undefined {
	if (value === undefined && !required) return undefined;
	if (!THINKING_LEVELS.includes(value as Thinking)) throw new Error(`thinking 必须为：${THINKING_LEVELS.join(", ")}`);
	return value as Thinking;
}

export function parseCli(argv: string[]): RunOptions | undefined {
	const { values, positionals } = parseArgs({
		args: argv, allowPositionals: true, strict: true,
		options: {
			task: { type: "string" }, role: { type: "string" }, model: { type: "string" }, thinking: { type: "string" },
			"dry-run": { type: "boolean" }, interactive: { type: "boolean" }, json: { type: "boolean" },
			"scout-model": { type: "string" }, "worker-model": { type: "string" },
			"scout-thinking": { type: "string" }, "worker-thinking": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help || !argv.length) return undefined;
	if (positionals.length !== 1 || positionals[0] !== "run") throw new Error("只支持 run 命令；用 --help 查看用法");
	if (!values.task || !values.role) throw new Error("必须指定 --task 和 --role");
	return {
		task: values.task, role: values.role, model: model(values.model, true)!, thinking: thinking(values.thinking, true)!,
		scoutModel: model(values["scout-model"]), workerModel: model(values["worker-model"]),
		scoutThinking: thinking(values["scout-thinking"]), workerThinking: thinking(values["worker-thinking"]),
		dryRun: values["dry-run"], interactive: values.interactive, json: values.json,
	};
}

const direct = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

export async function main(argv: string[]): Promise<number> {
	const json = argv.includes("--json");
	try {
		if (direct) assertNode22();
		const options = parseCli(argv);
		if (options) {
			const result = await run(options);
			if (json) console.log(JSON.stringify(result));
			return result.exitCode || (result.status === "failed" ? 1 : 0);
		}
		console.log(json ? JSON.stringify({ schemaVersion: 1, help: HELP }) : HELP);
		return 0;
	} catch (error) {
		const message = (error as Error).message;
		if (json) console.log(JSON.stringify({ schemaVersion: 1, status: "failed", runId: null, errors: [message] }));
		else console.error(`错误：${message}`);
		return 1;
	}
}

if (direct) process.exitCode = await main(process.argv.slice(2));
