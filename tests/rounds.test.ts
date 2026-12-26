import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { PI_VERSION, ROOT } from "../src/common.ts";

const model = "ofox.ai/google/gemini-test";
const other = "builtin/other";

async function fixture(t: TestContext) {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const root = await mkdtemp(join(ROOT, "runs/test-rounds-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const path of ["src", "config/pi", "vendor/pi-lead", "tasks/_smoke", "package.json"]) {
		await cp(join(ROOT, path), join(root, path), { recursive: true });
	}
	const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	await symlink(git, join(root, "git"));
	await mkdir(join(root, "suites"));
	const file = join(root, "suites/compare.json");
	await writeFile(file, JSON.stringify({ models: [
		{ model, thinking: ["high", "low"] }, { model: other, thinking: ["off"] },
	] }));
	await mkdir(join(root, ".pi/agent"), { recursive: true });
	await writeFile(join(root, ".pi/agent/models.json"), "must-not-be-used");
	await writeFile(join(root, "offline.mjs"), `
		import { appendFileSync } from "node:fs";
		globalThis.fetch = async (url, options) => {
			appendFileSync("fetch.log", url + "\\n");
			if (process.env.FAIL_FETCH || options.headers) throw Error("sensitive-value");
			if (url.includes("/gemini/")) return Response.json({ models: [{ name: "models/google/gemini-test" }] });
			if (url.includes("/anthropic/")) return Response.json({ data: [] });
			return Response.json({ data: [{
				id: "google/gemini-test", context_length: 8192, top_provider: { max_completion_tokens: 2048 },
				architecture: { input_modalities: ["text"], output_modalities: ["text"] },
				supported_parameters: ["reasoning"], supported_endpoints: ["/v1/chat/completions"]
			}] });
		};
	`);
	const { sha256 } = JSON.parse(await readFile(join(root, "vendor/pi-lead/VENDOR.json"), "utf8"));
	await writeFile(join(root, "docker"), `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const mount = suffix => args.find(arg => arg.endsWith(suffix)).slice(0, -suffix.length);
const next = key => args[args.indexOf(key) + 1];
if (args[0] === "image") console.log("sha256:fake");
else if (args[0] === "rm") process.exit(0);
else if (args.includes("--input-type=module")) {
	const config = JSON.parse(readFileSync(mount(":/agent/models.json:ro")));
	if (args.includes("OFOX_API_KEY") !== Boolean(config.providers["ofox.ai"])) process.exit(13);
	const info = { available: true, reasoning: false, thinkingLevels: ["off"], contextWindow: 8192, maxTokens: 2048 };
	const result = [{ ...info, model: "${other}" }];
	if (args.includes("profiles")) result.push({ ...info, model: "google/gemini-test", reasoning: true, thinkingLevelMap: { off: null, low: "low", high: "high" } });
	if (config.providers["ofox.ai"]) {
		const m = config.providers["ofox.ai"].models[0];
		if (m.thinkingLevelMap?.low !== "low" || m.api !== "google-generative-ai") process.exit(12);
		result.push({ ...info, model: "ofox.ai/" + m.id, reasoning: true, thinkingLevels: ["low", "high"] });
	}
	console.log(JSON.stringify(result));
} else if (args.includes("--entrypoint")) console.log(JSON.stringify({ pi: "${PI_VERSION}", vendor: "${sha256}" }));
else {
	if (process.env.FAIL_RUN) process.exit(17);
	if (!args.includes("PI_OFFLINE=1") || !args.includes("sha256:fake")) process.exit(18);
	const [provider, ...parts] = next("--model").split("/");
	const message = { role: "assistant", provider, model: parts.join("/"), thinkingLevel: process.env.ACTUAL || next("--thinking"),
		stopReason: "stop", content: "Answer", usage: { input: 9 } };
	writeFileSync(mount(":/sessions:rw") + "/main.jsonl", JSON.stringify({ type: "message", message }));
}
`, { mode: 0o700 });
	function cli(args: string[], code = 0, env = {}) {
		const prefix = args[0] === "run" && args[1] === "--task" ? [] : ["suite"];
		const child = spawnSync(process.execPath, ["--import", "./offline.mjs", "src/cli.ts", ...prefix, ...args, "--json"], {
			cwd: root, encoding: "utf8", env: { HOME: root, PATH: root, OFOX_API_KEY: "sensitive-value", ...env },
		});
		assert.doesNotMatch(child.stdout + child.stderr, /sensitive-value/);
		assert.equal(child.status, code, child.stderr + child.stdout);
		return JSON.parse(child.stdout);
	}
	return { root, cli, file, start: ["start", "compare", "--task", "_smoke", "--role", "plain"] };
}

test("rounds sync once, pin the original suite and config, and keep dry runs out of progress", async t => {
	const { root, file, cli, start } = await fixture(t);
	assert.deepEqual(cli(["list"]).suites, ["compare"]);
	assert.equal(cli(["show", "compare"]).suite.models[0].model, model);
	const { roundId, roundDir, cases } = cli(start);
	assert.equal(cases.length, 3);
	await writeFile(file, "{}");
	const config = await readFile(join(roundDir, "models.json"), "utf8");
	assert.doesNotMatch(config, /must-not-be-used|sensitive-value/);
	assert.ok(JSON.parse(config).providers["openai-codex"]);
	assert.equal(JSON.parse(config).providers["ofox.ai"].apiKey, "$OFOX_API_KEY");
	const dry = cli(["run", roundId, "1", "--dry-run"], 0, { FAIL_FETCH: "1" });
	assert.equal(dry.round.id, roundId);
	assert.equal(dry.round.index, 1);
	assert.equal(dry.status, "dry-run");
	const command = await readFile(join(dry.runDir, "command.json"), "utf8");
	assert.match(command, /OFOX_API_KEY/);
	assert.doesNotMatch(command, /sensitive-value/);
	const native = cli(["run", roundId, "3", "--dry-run"]);
	assert.doesNotMatch(await readFile(join(native.runDir, "command.json"), "utf8"), /OFOX_API_KEY/);
	assert.equal(await readFile(join(dry.runDir, "agent/models.json"), "utf8"), config);
	assert.deepEqual(cli(["status", roundId]).attempts, []);
	const result = cli(["run", roundId, "1"]);
	assert.equal(result.actualModel, model);
	assert.equal(result.actualThinking, "low");
	assert.equal(result.status, "completed");
	assert.equal(cli(["status", roundId]).cases[0].runId, result.runId);
	assert.equal((await readFile(join(root, "fetch.log"), "utf8")).trim().split("\n").length, 3);
	await writeFile(join(roundDir, "models.json"), "{}");
	assert.match(cli(["run", roundId, "2"], 1).errors[0], /快照被修改/);
});

test("a standalone lead with only OFOX children syncs once and validates their selected levels", async t => {
	const { root, cli } = await fixture(t);
	const args = ["run", "--task", "_smoke", "--role", "lead", "--model", other, "--thinking", "off",
		"--dry-run", "--scout-model", model, "--scout-thinking", "low", "--worker-model", model, "--worker-thinking"];
	const result = cli([...args, "high"]);
	assert.equal(result.status, "dry-run");
	assert.equal((await readFile(join(root, "fetch.log"), "utf8")).trim().split("\n").length, 3);
	assert.match(await readFile(join(result.runDir, "agent/models.json"), "utf8"), /google\/gemini-test/);
	assert.match(cli([...args, "max"], 1).errors[0], /不支持 max/);
});

test("round preflight rejects invalid suites and leaves no stale plan after sync failure", async t => {
	const { root, file, cli, start } = await fixture(t);
	assert.match(cli(start, 1, { FAIL_FETCH: "1" }).errors[0], /OFOX/);
	await writeFile(file, JSON.stringify({ models: [{ model, thinking: ["max"] }] }));
	assert.match(cli(start, 1).errors[0], /不支持 max/);
	assert.deepEqual(await readdir(join(root, "runs/rounds")), []);
	await writeFile(file, JSON.stringify({ models: [{ model: other, thinking: ["off"] }] }));
	const native = cli(start, 0, { FAIL_FETCH: "1" });
	assert.equal(native.ofox, undefined);
	assert.equal(native.cases.length, 1);
	await writeFile(join(native.roundDir, "plan.json"), "{}");
	assert.match(cli(["status", native.roundId], 1).errors[0], /计划被修改/);
	assert.match(cli(["status", "../escape"], 1).errors[0], /ID 无效/);
});

test("stop-on-correct requires an explicit review, only skips higher levels of the same model and never reruns completed items", async t => {
	const { cli, start } = await fixture(t);
	const { roundId } = cli([...start, "--stop-on-correct"]);
	assert.match(cli(["run", roundId, "2"], 1).errors[0], /blocked/);
	const { runId } = cli(["run", roundId, "1"]);
	assert.match(cli(["run", roundId, "1"], 1).errors[0], /awaiting-review/);
	assert.match(cli(["run", roundId, "2"], 1).errors[0], /blocked/);
	const review = ["review", roundId, runId, "--verdict", "correct", "--reason", "Checked source evidence"];
	const status = cli(review);
	assert.deepEqual(status.cases.map((c: any) => c.status), ["reviewed", "skipped", "pending"]);
	assert.equal(status.attempts[0].review.reason, "Checked source evidence");
	assert.match(cli(review, 1).errors[0], /已记录/);
	assert.match(cli(["run", roundId, "2"], 1).errors[0], /skipped/);
	assert.equal(cli(["run", roundId, "3"]).actualModel, other);
});

test("failed runs remain retryable and a different actual thinking level cannot trigger skipping", async t => {
	const { cli, start } = await fixture(t);
	const { roundId } = cli([...start, "--stop-on-correct"]);
	const failed = cli(["run", roundId, "1"], 17, { FAIL_RUN: "1" });
	assert.equal(failed.status, "failed");
	const verdict = ["--verdict", "correct", "--reason", "Evidence"];
	assert.match(cli(["review", roundId, failed.runId, ...verdict], 1).errors[0], /已完成/);
	const { runId } = cli(["run", roundId, "1"], 0, { ACTUAL: "high" });
	const status = cli(["review", roundId, runId, ...verdict]);
	assert.equal(status.cases[0].verified, false);
	assert.equal(status.cases[1].status, "pending");
	assert.equal(status.attempts.length, 2);
});
