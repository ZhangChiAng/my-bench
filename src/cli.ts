import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { assertNode22, THINKING_LEVELS } from "./common.ts";
import type { RunOptions, Thinking } from "./common.ts";
import { queryModels } from "./models.ts";
import { recordReview, roundStatus, runCase, startRound } from "./rounds.ts";
import { run } from "./run.ts";
import { listSuites, loadSuite } from "./suites.ts";

const HELP = `用法：
  node src/cli.ts suite list [--json]
  node src/cli.ts suite show <name> [--json]
  node src/cli.ts suite start <name> --task <id> --role <role> [--stop-on-correct] [--json]
  node src/cli.ts suite status <roundId> [--json]
  node src/cli.ts suite run <roundId> <index> [--dry-run] [--json]
  node src/cli.ts suite review <roundId> <runId> --verdict <correct|incorrect|uncertain> --reason <依据> [--json]
  node src/cli.ts models list [--provider <provider>] [--all] [--with-ofox] [--json]
  node src/cli.ts models show <provider/id> [--with-ofox] [--json]
  node src/cli.ts run --task <id> --role <role> --model <provider/id> --thinking <level>
    [--dry-run] [--interactive] [--json]
    [--scout-model <provider/id> --worker-model <provider/id>]
    [--scout-thinking <level> --worker-thinking <level>]

suite start 校验清单并固定本轮模型和镜像，含 OFOX 时自动联网同步，不调用模型。
suite run 每次只执行一个配置，序号从 1 开始，复用本轮快照。
suite review 记录外层评审。--stop-on-correct 仅在核对通过且评审正确时跳过同一模型更高档。
models 默认使用基础镜像离线查询。--with-ofox 额外联网获取 OFOX 的公开目录。
list 默认列出本地有认证配置的模型，--all 包含未配置的模型。
show 按完整 ID 查询推理档位。--json 只向 stdout 写入一个 JSON 对象。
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
	if (positionals.length !== 1 || positionals[0] !== "run") throw new Error("需要 run、models list 或 models show 命令；用 --help 查看用法");
	if (!values.task || !values.role) throw new Error("必须指定 --task 和 --role");
	return {
		task: values.task, role: values.role, model: model(values.model, true)!, thinking: thinking(values.thinking, true)!,
		scoutModel: model(values["scout-model"]), workerModel: model(values["worker-model"]),
		scoutThinking: thinking(values["scout-thinking"]), workerThinking: thinking(values["worker-thinking"]),
		dryRun: values["dry-run"], interactive: values.interactive, json: values.json,
	};
}

export function parseModelsCli(argv: string[]) {
	const { values, positionals } = parseArgs({
		args: argv, allowPositionals: true, strict: true,
		options: {
			all: { type: "boolean" }, provider: { type: "string" }, json: { type: "boolean" }, "with-ofox": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) return undefined;
	if (positionals[0] === "list" && positionals.length === 1) {
		if (values.provider !== undefined && !/^[a-zA-Z0-9_.-]+$/.test(values.provider)) throw new Error("provider 无效");
		return { provider: values.provider, all: values.all, ...(values["with-ofox"] && { withOfox: true }) };
	}
	if (positionals[0] === "show" && positionals.length === 2 && !values.all && values.provider === undefined) {
		return { model: model(positionals[1], true), ...(values["with-ofox"] && { withOfox: true }) };
	}
	throw new Error("用法：models list [--provider <provider>] [--all] 或 models show <provider/id>");
}

const direct = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

async function suiteCommand(argv: string[]) {
	const [command, ...args] = argv;
	const { values, positionals } = parseArgs({
		args, allowPositionals: true, strict: true,
		options: {
			json: { type: "boolean" },
			...(command === "start" && { task: { type: "string" }, role: { type: "string" }, "stop-on-correct": { type: "boolean" } }),
			...(command === "run" && { "dry-run": { type: "boolean" } }),
			...(command === "review" && { verdict: { type: "string" }, reason: { type: "string" } }),
		},
	});
	const [id, target] = positionals;
	if (command === "list" && !positionals.length) return { schemaVersion: 1, suites: await listSuites() };
	if (command === "show" && positionals.length === 1) return { schemaVersion: 1, suite: await loadSuite(id) };
	if (command === "start" && positionals.length === 1 && values.task && values.role) {
		return startRound(id, values.task, values.role, values["stop-on-correct"]);
	}
	if (command === "status" && positionals.length === 1) return roundStatus(id);
	if (command === "run" && positionals.length === 2 && /^[1-9]\d*$/.test(target)) {
		return runCase(id, Number(target), { json: values.json, dryRun: values["dry-run"] });
	}
	if (command === "review" && positionals.length === 2 && values.verdict && values.reason) {
		return recordReview(id, target, values.verdict, values.reason);
	}
	throw new Error("suite 命令或参数无效，用 --help 查看用法");
}

export async function main(argv: string[]): Promise<number> {
	const json = argv.includes("--json");
	try {
		if (direct) assertNode22();
		if (argv[0] === "suite") {
			if (!argv.includes("--help") && !argv.includes("-h")) {
				const result = await suiteCommand(argv.slice(1));
				if (json) console.log(JSON.stringify(result));
				else if (!("exitCode" in result)) console.log(JSON.stringify(result, null, 2));
				return "exitCode" in result ? result.exitCode || (result.status === "failed" ? 1 : 0) : 0;
			}
		} else if (argv[0] === "models") {
			const options = parseModelsCli(argv.slice(1));
			if (options) {
				const result = await queryModels(options);
				if (json) console.log(JSON.stringify(result));
				else if (!result.models.length) console.log("没有匹配的模型。可用 models list --all 查看完整目录。");
				else {
					console.log("模型\t本地可用\t推理档位\t上下文\t最大输出");
					for (const m of result.models) {
						console.log([m.model, m.available ? "是" : "否", m.thinkingLevels.join(", "), m.contextWindow, m.maxTokens].join("\t"));
					}
				}
				return 0;
			}
		} else {
			const options = parseCli(argv);
			if (options) {
				const result = await run(options);
				if (json) console.log(JSON.stringify(result));
				return result.exitCode || (result.status === "failed" ? 1 : 0);
			}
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
