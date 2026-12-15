import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { parseCli } from "../src/cli.ts";
import { BASE_IMAGE, copyTree, PI_VERSION, ROOT, safeSegment, shellCommand, treeHash } from "../src/common.ts";
import type { RunOptions } from "../src/common.ts";
import { containerEnv, providerEnvNames, rewriteProxyUrl } from "../src/providers.ts";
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

test("base image tag and Dockerfile pin match the runner's Pi version", async () => {
	const dockerfile = await readFile(join(ROOT, "images/base/Dockerfile"), "utf8");
	const installedVersion = dockerfile.match(/^RUN .*@earendil-works\/pi-coding-agent@(\S+)/m)?.[1];
	assert.equal(installedVersion, PI_VERSION);
	assert.equal(BASE_IMAGE, `my-bench/base:pi-${PI_VERSION}`);
});

test("CLI validates required arguments, model provider and thinking", () => {
	assert.equal(parseCli(argv)?.thinking, "off");
	assert.equal(parseCli(["--help"]), undefined);
	assert.throws(() => parseCli(["run"]));
	assert.throws(() => parseCli([...argv.slice(0, -2), "--thinking", "banana"]));
	assert.throws(() => parseCli([...argv, "--unknown"]));
	assert.throws(() => parseCli(["run", "--task", "x", "--role", "plain", "--model", "no-provider", "--thinking", "low"]));
	assert.equal(parseCli([...argv, "--scout-thinking", "max"])?.scoutThinking, "max");
});

test("CLI accepts --interactive but rejects --no-interactive", () => {
	assert.equal(parseCli([...argv, "--interactive"])?.interactive, true);
	assert.equal(parseCli(argv)?.interactive, undefined);
	assert.throws(() => parseCli([...argv, "--no-interactive"]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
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

test("Docker binds exactly permitted directories/auth, masks pi-lead and passes only env names", () => {
	const args = dockerArgs({ runDir: "/repo with space/runs/one", image: "image:tag", pi: ["-ne"], interactive: true, hidePiLead: true, authPath: "/home/me/.pi/agent/auth.json", envNames: ["OPENAI_API_KEY", "HTTP_PROXY", "https_proxy", "NO_PROXY"], name: "bench-test" });
	assert.deepEqual(args.slice(args.indexOf("--name"), args.indexOf("--name") + 4), ["--name", "bench-test", "--add-host", "host.docker.internal:host-gateway"]);
	const mounts = args.flatMap((value, i) => value === "-v" ? [args[i + 1]] : []);
	assert.equal(mounts.length, 4);
	assert.deepEqual(mounts.map((mount) => mount.split(":").slice(1).join(":")), ["/workspace:rw", "/agent:rw", "/sessions:rw", "/agent/auth.json:rw"]);
	assert.deepEqual(args.slice(args.lastIndexOf("-v") + 2, args.indexOf("-e")), ["--tmpfs", "/opt/pi-lead:ro,size=64k"]);
	assert.ok(args.includes("-it"));
	assert.deepEqual(args.flatMap((value, i) => value === "-e" ? [args[i + 1]] : []), ["PI_CODING_AGENT_DIR=/agent", "OPENAI_API_KEY", "HTTP_PROXY", "https_proxy", "NO_PROXY"]);
	assert.deepEqual(args.slice(-3), ["image:tag", "pi", "-ne"]);
	const noAuth = dockerArgs({ runDir: "/runs/one", image: "image", pi: [], interactive: false, envNames: [], name: "test" });
	assert.equal(noAuth.filter((a) => a === "-v").length, 3);
	assert.ok(!noAuth.includes("-it"));
	assert.ok(!noAuth.includes("--tmpfs"));
});

test("environment whitelist forwards proxy names but excludes empty, unrelated and file-based variables", () => {
	const proxyNames = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];
	assert.deepEqual(providerEnvNames({
		OPENAI_API_KEY: "secret", GEMINI_API_KEY: "", EVIL_API_KEY: "secret",
		GOOGLE_APPLICATION_CREDENTIALS: "/host/key", AWS_PROFILE: "default", AWS_SHARED_CREDENTIALS_FILE: "/host/credentials",
		...Object.fromEntries(proxyNames.map((name) => [name, "proxy-config"])),
	}), ["OPENAI_API_KEY", ...proxyNames]);
	assert.deepEqual(providerEnvNames({ HTTP_PROXY: "", HTTPS_PROXY: undefined, http_proxy: "", NO_PROXY: "", no_proxy: undefined }), []);
});

test("proxy URLs rewrite loopback hosts while preserving scheme, credentials, port and path", () => {
	for (const [value, expected] of [
		["http://127.0.0.1:7897", "http://host.docker.internal:7897"],
		["http://user:pass@localhost:7897/p", "http://user:pass@host.docker.internal:7897/p"],
		["http://[::1]:7897", "http://host.docker.internal:7897"],
		["socks5://[::1]:1080", "socks5://host.docker.internal:1080"],
		["127.0.0.1:7897", "host.docker.internal:7897"],
		["localhost:7897", "host.docker.internal:7897"],
		["[::1]:7897", "host.docker.internal:7897"],
		["LOCALHOST:7897", "host.docker.internal:7897"],
		["HTTP://LOCALHOST:80", "HTTP://host.docker.internal:80"],
		["https://u%40ser:p%3Ass@LOCALHOST:443/p?q=localhost#part", "https://u%40ser:p%3Ass@host.docker.internal:443/p?q=localhost#part"],
		["http://localhost/p", "http://host.docker.internal/p"],
	]) {
		assert.equal(rewriteProxyUrl(value), expected, value);
	}
});

test("proxy rewriting leaves non-loopback authorities and other URL parts untouched", () => {
	for (const value of [
		"http://proxy.example.com:8080", "proxy.example.com:8080", "http://localhost.example.com:7897",
		"http://127.0.0.10:7897", "http://[::2]:7897", "http://proxy.example.com/localhost?q=127.0.0.1",
		"http://localhost:7897@proxy.example.com:8080/p", "http://127.0.0.1@proxy.example.com:8080", "",
	]) {
		assert.equal(rewriteProxyUrl(value), value);
	}
});

test("containerEnv copies the environment and rewrites only proxy URLs, not NO_PROXY", () => {
	const env = Object.freeze({
		HTTP_PROXY: "http://127.0.0.1:7897",
		HTTPS_PROXY: "http://user:pass@localhost:7897/p",
		ALL_PROXY: "http://[::1]:7897",
		http_proxy: "127.0.0.1:7897",
		https_proxy: "localhost:7897",
		all_proxy: "[::1]:7897",
		NO_PROXY: "localhost,127.0.0.1,[::1]",
		no_proxy: "localhost",
		OPENAI_API_KEY: "secret",
		OTHER_URL: "http://localhost:7897",
	});
	const result = containerEnv(env);
	assert.notEqual(result, env);
	assert.deepEqual(result, {
		...env,
		HTTP_PROXY: "http://host.docker.internal:7897",
		HTTPS_PROXY: "http://user:pass@host.docker.internal:7897/p",
		ALL_PROXY: "http://host.docker.internal:7897",
		http_proxy: "host.docker.internal:7897",
		https_proxy: "host.docker.internal:7897",
		all_proxy: "host.docker.internal:7897",
	});
	const unchanged = { HTTP_PROXY: "", HTTPS_PROXY: undefined, ALL_PROXY: "http://proxy.example.com:8080" };
	assert.deepEqual(containerEnv(unchanged), unchanged);
	assert.deepEqual(containerEnv({}), {});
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
	assert.match(basename(first.runDir), /^_smoke_model_off_worker_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}\+0800_[0-9a-f]{8}$/);
	assert.equal(first.meta.model, "provider/model");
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

test("prepareRun derives default interactivity and pi-lead visibility from the role", async (t) => {
	const root = await temp(t);
	await copyTree(join(ROOT, "vendor/pi-lead"), join(root, "vendor/pi-lead"));
	await copyTree(join(ROOT, "tasks/_smoke"), join(root, "tasks/_smoke"));
	for (const role of ["plain", "lead", "scout", "worker"]) {
		const { runDir, config, meta } = await prepareRun({ ...options, role, dryRun: true }, root);
		assert.equal(config.image, BASE_IMAGE);
		assert.equal(meta.image, BASE_IMAGE);
		assert.equal(meta.piVersion, PI_VERSION);
		assert.deepEqual(JSON.parse(await readFile(join(runDir, "agent/models.json"), "utf8")), {
			providers: { "openai-codex": { modelOverrides: { "gpt-6-astra": { contextWindow: 872000 } } } },
		});
		assert.equal(await readFile(join(runDir, "agent/extensions/openai-codex-fast.ts"), "utf8"),
			await readFile(join(ROOT, "config/pi/extensions/openai-codex-fast.ts"), "utf8"));
		const interactive = role === "lead";
		assert.equal(config.interactive, interactive);
		assert.equal(meta.interactive, interactive);
		const args = dockerArgs(config);
		assert.equal(args.includes("-it"), interactive);
		assert.equal(config.pi.includes("-p"), !interactive);
		assert.equal(config.pi.includes("--mode"), !interactive);
		assert.equal(config.hidePiLead, role !== "lead");
		assert.equal(args.includes("--tmpfs"), role !== "lead");
		if (config.hidePiLead) assert.equal(args[args.indexOf("--tmpfs") + 1], "/opt/pi-lead:ro,size=64k");
	}
});

test("prepareRun allows interactive plain but rejects scout/worker interactivity", async (t) => {
	const root = await temp(t);
	await copyTree(join(ROOT, "vendor/pi-lead"), join(root, "vendor/pi-lead"));
	await copyTree(join(ROOT, "tasks/_smoke"), join(root, "tasks/_smoke"));
	const { config, meta } = await prepareRun({ ...parseCli([...argv, "--interactive"])!, dryRun: true }, root);
	assert.equal(config.interactive, true);
	assert.equal(meta.interactive, true);
	assert.ok(dockerArgs(config).includes("-it"));
	assert.ok(!config.pi.includes("-p"));
	assert.ok(!config.pi.includes("--mode"));
	assert.equal(config.hidePiLead, true);
	assert.ok(dockerArgs(config).includes("/opt/pi-lead:ro,size=64k"));
	for (const role of ["scout", "worker"]) {
		await assert.rejects(prepareRun({ ...options, role, interactive: true, dryRun: true }, root), /仅支持单次模式/);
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
