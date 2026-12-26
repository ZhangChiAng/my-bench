import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseModelsCli } from "../src/cli.ts";
import { PI_VERSION, ROOT } from "../src/common.ts";
import type { ModelInfo } from "../src/models.ts";

test("model CLI accepts exact nested IDs and rejects invalid combinations", () => {
	assert.deepEqual(parseModelsCli(["show", "provider/team/model:v2", "--json"]), { model: "provider/team/model:v2" });
	assert.deepEqual(parseModelsCli(["list", "--all", "--provider", "a"]), { all: true, provider: "a" });
	assert.deepEqual(parseModelsCli(["show", "ofox.ai/a/b", "--with-ofox"]), { model: "ofox.ai/a/b", withOfox: true });
	for (const args of [[], ["show"], ["show", "m"], ["show", "p/m", "--all"], ["list", "--provider", "a/b"], ["list", "--thinking", "low"]]) {
		assert.throws(() => parseModelsCli(args));
	}
});

test("model query runs the offline probe, forwards names only and filters by exact IDs", async (t) => {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const dir = await mkdtemp(join(ROOT, "runs/test-models-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const vendor = JSON.parse(await readFile(join(ROOT, "vendor/pi-lead/VENDOR.json"), "utf8"));
	// This process sees only the fixture Docker command and a disposable home.
	function query(args: string[], exitCode = 0) {
		const script = 'import { main } from "./src/cli.ts"; process.exitCode = await main(process.argv.slice(1));';
		const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, "--", "models", ...args, "--json"], {
			cwd: ROOT, encoding: "utf8", env: { PATH: dir, HOME: dir, OPENAI_API_KEY: "secret-value", OFOX_API_KEY: "secret-value", EXTRA_KEY: "private" },
		});
		assert.equal(child.status, exitCode, child.stderr + child.stdout);
		assert.doesNotMatch(child.stderr + child.stdout, /secret-value/);
		return JSON.parse(child.stdout);
	}
	await writeFile(join(dir, "docker"), `#!/bin/sh
if [ "$1" = image ]; then echo sha256:fixture; exit; fi
case " $* " in
	*" --input-type=module "*) ;;
	*) echo '{"pi":"${PI_VERSION}","vendor":"${vendor.sha256}"}'; exit ;;
esac
cd "$HOME" || exit 1
printf '%s\\n' "$@" > args
while [ "$1" != "--input-type=module" ]; do shift; done
exec "${process.execPath}" "$@"
`, { mode: 0o700 });
	// Execute the actual JS probe against pi's module layout, without installing pi.
	await mkdir(join(dir, "dist/core"), { recursive: true });
	await mkdir(join(dir, "node_modules/@earendil-works/pi-ai"), { recursive: true });
	await writeFile(join(dir, "node_modules/@earendil-works/pi-ai/index.js"),
		"exports.getSupportedThinkingLevels = m => m.reasoning ? ['low', 'max'] : ['off'];");
	await writeFile(join(dir, "dist/core/auth-storage.js"), "export class ReadOnlyAuthStorage {}");
	await writeFile(join(dir, "dist/core/model-runtime.js"), `
		import { ReadOnlyAuthStorage } from "./auth-storage.js";
		const first = { provider: "a", id: "nested/one", reasoning: true, contextWindow: 872000, maxTokens: 4096,
			headers: { Authorization: process.env.OPENAI_API_KEY } };
		export class ModelRuntime {
			static async create(opts) {
				if (!(opts.credentials instanceof ReadOnlyAuthStorage) || opts.allowModelNetwork !== false) throw Error();
				return new ModelRuntime();
			}
			getModels() { return [{ ...first, provider: "ab", id: "two", reasoning: false }, first]; }
			getAvailableSnapshot() { return [{ ...first }]; }
			getError() {}
		}
	`);
	assert.deepEqual(query(["list"]), {
		schemaVersion: 1, piVersion: PI_VERSION, imageId: "sha256:fixture",
		models: [{ model: "a/nested/one", available: true, reasoning: true, thinkingLevels: ["low", "max"], contextWindow: 872000, maxTokens: 4096 }],
	});
	const args = (await readFile(join(dir, "args"), "utf8")).split("\n");
	assert.equal(args[args.indexOf("--network") + 1], "none");
	assert.ok(args.includes("PI_OFFLINE=1") && args.includes("PI_CODING_AGENT_DIR=/agent"));
	assert.ok(args.includes("OPENAI_API_KEY") && !args.includes("OFOX_API_KEY") && !args.includes("EXTRA_KEY"));
	assert.ok(!args.join(" ").includes("secret-value"));
	assert.deepEqual(args.flatMap((arg, i) => arg === "-v" ? [args[i + 1]] : []), [`${join(ROOT, "config/pi/models.json")}:/agent/models.json:ro`]);
	await mkdir(join(dir, ".pi/agent"), { recursive: true });
	await writeFile(join(dir, ".pi/agent/auth.json"), "{}");
	const all: ModelInfo[] = query(["list", "--all"]).models;
	assert.deepEqual(all.map(m => m.model), ["a/nested/one", "ab/two"]);
	assert.ok((await readFile(join(dir, "args"), "utf8")).includes(`${join(dir, ".pi/agent/auth.json")}:/agent/auth.json:ro`));
	assert.deepEqual(query(["list", "--all", "--provider", "a"]).models, [all[0]]);
	assert.deepEqual(query(["show", "ab/two"]).models, [{ ...all[0], model: "ab/two", available: false, reasoning: false, thinkingLevels: ["off"] }]);
	assert.match(query(["show", "ab/tw"], 1).errors[0], /没有匹配项/);

	await writeFile(join(dir, "dist/core/auth-storage.js"), "throw Error(process.env.OPENAI_API_KEY); export class ReadOnlyAuthStorage {}");
	const failure = query(["list"], 1).errors[0];
	assert.match(failure, /离线查询/);
	assert.doesNotMatch(failure, /secret-value/);
});
