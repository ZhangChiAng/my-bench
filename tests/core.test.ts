import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { parseCli } from "../src/cli.ts";
import { copyTree, ROOT, safeSegment, shellCommand, treeHash } from "../src/common.ts";
import type { RunOptions } from "../src/common.ts";
import { providerEnvNames } from "../src/providers.ts";
import { loadRoles, parseAgent, piArgs, prepareRole } from "../src/roles.ts";
import { dockerArgs, prepareRun } from "../src/run.ts";

const options: RunOptions = { task: "_smoke", role: "plain", model: "provider/model", thinking: "off" };
const argv = ["run", "--task", "_smoke", "--role", "plain", "--model", "provider/model", "--thinking", "off"];

async function temp(t: TestContext): Promise<string> {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const dir = await mkdtemp(join(ROOT, "runs/test-core-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("CLI validates required arguments, model provider and thinking", () => {
	assert.equal(parseCli(argv)?.thinking, "off");
	assert.equal(parseCli(["--help"]), undefined);
	assert.throws(() => parseCli(["run"]));
	assert.throws(() => parseCli([...argv.slice(0, -2), "--thinking", "banana"]));
	assert.throws(() => parseCli([...argv, "--unknown"]));
	assert.throws(() => parseCli(["run", "--task", "x", "--role", "plain", "--model", "no-provider", "--thinking", "low"]));
	assert.equal(parseCli([...argv, "--scout-thinking", "max"])?.scoutThinking, "max");
});

test("CLI rejects removed interactivity flags", () => {
	for (const flag of ["--interactive", "--no-interactive"]) {
		assert.throws(() => parseCli([...argv, flag]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
	}
	assert.equal(Object.hasOwn(parseCli(argv)!, "interactive"), false);
});

test("frontmatter supports CSV, quoted inline list and block list", () => {
	for (const tools of ["read, bash", "[read, 'bash']", '"read, bash"', "\n  - read\n  - bash"]) {
		const parsed = parseAgent(`---\nname: scout\ndescription: test\ntools: ${tools}\n---\n\nBody\n`);
		assert.deepEqual(parsed, { name: "scout", tools: ["read", "bash"], prompt: "Body" });
	}
	assert.equal(parseAgent("---\r\nname: worker\r\n---\r\nbody").tools, undefined);
	assert.equal(parseAgent("---\nname: worker\ntools: []\n---\nbody").tools, undefined);
	assert.throws(() => parseAgent("no frontmatter"));
	assert.throws(() => parseAgent("---\nname: a\ntools: { read: true }\n---\n"));
	assert.throws(() => parseAgent("---\nname: a\ntools: read\ntools: bash\n---\n"));
});

test("vendored roles preserve tools, prompt and role-defined interactivity", async () => {
	const roles = await loadRoles(join(ROOT, "vendor/pi-lead"));
	assert.deepEqual([...roles.keys()].sort(), ["lead", "plain", "scout", "worker"]);
	assert.deepEqual(roles.get("scout")!.tools, ["read", "grep", "find", "ls", "bash"]);
	assert.equal(roles.get("worker")!.tools, undefined);
	for (const role of roles.values()) {
		assert.equal(role.interactive, role.name === "lead");
		const args = piArgs(role, { ...options, role: role.name }, "-prompt\nquoted ' text");
		assert.ok(args.includes("-ns") && args.includes("-np") && args.includes("-a"));
		assert.ok(!args.includes("-nc"));
		assert.ok(args.includes("-ne"));
		assert.deepEqual(args.flatMap((arg, i) => arg === "-e" ? [args[i + 1]] : []), [
			...(role.name === "lead" ? ["/opt/pi-lead"] : []), "/agent/extensions/openai-codex-fast.ts",
		]);
		assert.equal(args[args.indexOf("--thinking") + 1], options.thinking);
		assert.equal(args.includes("--lead"), role.name === "lead");
		assert.equal(args.includes("-p"), role.name !== "lead");
		assert.equal(args.includes("--mode"), role.name !== "lead");
		if (!role.interactive) assert.deepEqual(args.slice(args.indexOf("-p"), -2), ["-p", "--mode", "json"]);
		assert.equal(args.at(-2), "--");
		assert.equal(args.at(-1), "-prompt\nquoted ' text");
	}
});

test("new role is discovered from agents metadata without hard-coded name", async (t) => {
	const dir = await temp(t);
	await mkdir(join(dir, "agents"));
	await writeFile(join(dir, "agents/custom.md"), "---\nname: reviewer\ntools: read, grep\n---\nReview only.\n");
	const role = (await loadRoles(dir)).get("reviewer")!;
	assert.equal(role.prompt, "Review only.");
	assert.deepEqual(role.tools, ["read", "grep"]);
});

test("lead.json uses fallback and independent subagent overrides", async (t) => {
	const dir = await temp(t);
	const role = (await loadRoles(join(ROOT, "vendor/pi-lead"))).get("lead")!;
	await prepareRole(dir, role, { ...options, scoutModel: "other/scout", workerThinking: "high" });
	assert.deepEqual(JSON.parse(await readFile(join(dir, "lead.json"), "utf8")), { agents: {
		scout: { model: "other/scout", thinking: "off" },
		worker: { model: "provider/model", thinking: "high" },
	} });
});

test("Docker binds exactly permitted directories/auth and passes only env names", () => {
	const args = dockerArgs({ runDir: "/repo with space/runs/one", image: "image:tag", pi: ["-ne"], interactive: true, authPath: "/home/me/.pi/agent/auth.json", envNames: ["OPENAI_API_KEY"], name: "bench-test" });
	const mounts = args.flatMap((value, i) => value === "-v" ? [args[i + 1]] : []);
	assert.equal(mounts.length, 4);
	assert.deepEqual(mounts.map((mount) => mount.split(":").slice(1).join(":")), ["/workspace:rw", "/agent:rw", "/sessions:rw", "/agent/auth.json:rw"]);
	assert.ok(args.includes("-it"));
	assert.ok(args.includes("OPENAI_API_KEY"));
	assert.ok(!args.some((arg) => arg.startsWith("OPENAI_API_KEY=")));
	assert.deepEqual(args.slice(-3), ["image:tag", "pi", "-ne"]);
	const noAuth = dockerArgs({ runDir: "/runs/one", image: "image", pi: [], interactive: false, envNames: [], name: "test" });
	assert.equal(noAuth.filter((a) => a === "-v").length, 3);
	assert.ok(!noAuth.includes("-it"));
});

test("environment whitelist excludes unrelated keys and file-based credentials", () => {
	assert.deepEqual(providerEnvNames({ OPENAI_API_KEY: "secret", GEMINI_API_KEY: "", EVIL_API_KEY: "secret", GOOGLE_APPLICATION_CREDENTIALS: "/host/key" }), ["OPENAI_API_KEY"]);
});

test("command quoting and safe run directory segments", () => {
	assert.equal(safeSegment("provider/name:high"), "provider-name-high");
	assert.equal(shellCommand("docker", ["-e", "OPENAI_API_KEY", "a'b", "x\ny"]), "docker -e OPENAI_API_KEY 'a'\\''b' 'x\ny'");
});

test("copy excludes nested .git, preserves internal symlinks and rejects host escapes", async (t) => {
	const dir = await temp(t);
	const source = join(dir, "source");
	await mkdir(join(source, "nested/.git"), { recursive: true });
	await writeFile(join(source, "data"), "hello");
	await symlink("data", join(source, "link"));
	await copyTree(source, join(dir, "target"));
	assert.equal(await readFile(join(dir, "target/link"), "utf8"), "hello");
	await assert.rejects(readFile(join(dir, "target/nested/.git")));
	await symlink("/etc/passwd", join(source, "escape"));
	await assert.rejects(copyTree(source, join(dir, "bad")), /符号链接/);
});

test("prepareRun copies task, freezes config and creates independent workspaces", async (t) => {
	const root = await temp(t);
	await copyTree(join(ROOT, "vendor/pi-lead"), join(root, "vendor/pi-lead"));
	await copyTree(join(ROOT, "tasks/_smoke"), join(root, "tasks/_smoke"));
	await writeFile(join(root, "tasks/_smoke/task.json"), JSON.stringify({ image: "custom/image:local" }));
	const first = await prepareRun({ ...options, role: "worker", dryRun: true }, root);
	const second = await prepareRun({ ...options, role: "worker", dryRun: true }, root);
	assert.notEqual(first.runDir, second.runDir);
	assert.equal(first.config.image, "custom/image:local");
	assert.equal(first.meta.status, "dry-run");
	assert.equal(first.meta.exitCode, null);
	assert.ok(first.config.pi.includes("/agent/role-prompt.md"));
	assert.ok(!first.config.pi.includes("-nc"));
	assert.match(await readFile(join(first.runDir, "workspace/AGENTS.md"), "utf8"), /Smoke OK/);
	assert.match(await readFile(join(first.runDir, "agent/role-prompt.md"), "utf8"), /worker agent/);
	for (const file of ["models.json", "extensions/openai-codex-fast.ts"]) {
		const original = await readFile(join(ROOT, "config/pi", file), "utf8");
		assert.equal(await readFile(join(first.runDir, "agent", file), "utf8"), original);
		await writeFile(join(first.runDir, "agent", file), "modified");
		assert.equal(await readFile(join(second.runDir, "agent", file), "utf8"), original);
		assert.equal(await readFile(join(ROOT, "config/pi", file), "utf8"), original);
	}
	await writeFile(join(first.runDir, "workspace/greeting.txt"), "modified");
	assert.equal(await readFile(join(second.runDir, "workspace/greeting.txt"), "utf8"), "Hello from my-bench.\n");
	assert.equal(await readFile(join(root, "tasks/_smoke/repo/greeting.txt"), "utf8"), "Hello from my-bench.\n");
	await assert.rejects(prepareRun({ ...options, task: "../escape" }, root), /目录名/);
	await assert.rejects(prepareRun({ ...options, scoutModel: "other/model" }, root), /只适用于 lead/);
	await assert.rejects(prepareRun({ ...options, role: "unknown" }, root), /未知角色/);
	await writeFile(join(root, "vendor/pi-lead/agents/scout.md"), "tampered");
	await assert.rejects(prepareRun(options, root), /不符/);
});

test("prepareRun derives container and metadata interactivity from the role", async (t) => {
	const root = await temp(t);
	await copyTree(join(ROOT, "vendor/pi-lead"), join(root, "vendor/pi-lead"));
	await copyTree(join(ROOT, "tasks/_smoke"), join(root, "tasks/_smoke"));
	for (const role of ["plain", "lead", "scout", "worker"]) {
		const { runDir, config, meta } = await prepareRun({ ...options, role, dryRun: true }, root);
		assert.deepEqual(JSON.parse(await readFile(join(runDir, "agent/models.json"), "utf8")), {
			providers: { "openai-codex": { modelOverrides: { "gpt-6-astra": { contextWindow: 872000 } } } },
		});
		assert.equal(await readFile(join(runDir, "agent/extensions/openai-codex-fast.ts"), "utf8"),
			await readFile(join(ROOT, "config/pi/extensions/openai-codex-fast.ts"), "utf8"));
		const interactive = role === "lead";
		assert.equal(config.interactive, interactive);
		assert.equal(meta.interactive, interactive);
		assert.equal(dockerArgs(config).includes("-it"), interactive);
		assert.equal(config.pi.includes("-p"), !interactive);
		assert.equal(config.pi.includes("--mode"), !interactive);
	}
});

test("mixed-provider lead shares GPT defaults with Codex subagents", async (t) => {
	const root = await temp(t);
	await copyTree(join(ROOT, "vendor/pi-lead"), join(root, "vendor/pi-lead"));
	await copyTree(join(ROOT, "tasks/_smoke"), join(root, "tasks/_smoke"));
	const { runDir, config, meta } = await prepareRun({
		...options, role: "lead", model: "deepseek/deepseek-flash", thinking: "high",
		workerModel: "openai-codex/gpt-6-astra", workerThinking: "max", dryRun: true,
	}, root);
	assert.deepEqual(meta.subagents, {
		scout: { model: "deepseek/deepseek-flash", thinking: "high" },
		worker: { model: "openai-codex/gpt-6-astra", thinking: "max" },
	});
	assert.ok(dockerArgs(config).includes("PI_CODING_AGENT_DIR=/agent"));
	assert.ok(config.pi.includes("/agent/extensions/openai-codex-fast.ts"));
	const models = JSON.parse(await readFile(join(runDir, "agent/models.json"), "utf8"));
	assert.equal(models.providers["openai-codex"].modelOverrides["gpt-6-astra"].contextWindow, 872000);
});

test("snapshot hash excludes provenance but detects payload changes", async (t) => {
	const dir = await temp(t);
	await writeFile(join(dir, "a"), "one");
	const hash = await treeHash(dir);
	await writeFile(join(dir, "VENDOR.md"), "provenance");
	assert.equal(await treeHash(dir), hash);
	await writeFile(join(dir, "a"), "two");
	assert.notEqual(await treeHash(dir), hash);
});
