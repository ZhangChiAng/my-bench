import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PI_VERSION, ROOT } from "../src/common.ts";

test("run --json prints just the saved result and preserves exit codes", async (t) => {
	// Isolate the lock, auth directory and executable search path from the real checkout.
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const root = await mkdtemp(join(ROOT, "runs/test-cli-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const path of ["src", "config/pi", "vendor/pi-lead", "tasks/_smoke", "package.json"]) {
		await cp(join(ROOT, path), join(root, path), { recursive: true });
	}
	const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	await symlink(git, join(root, "git"));
	const { sha256 } = JSON.parse(await readFile(join(root, "vendor/pi-lead/VENDOR.json"), "utf8"));
	const message = {
		role: "assistant", provider: "fake", model: "m", thinkingLevel: "medium", stopReason: "stop",
		content: [{ type: "text", text: "Final answer" }], usage: { input: 3, output: 2 },
	};
	await writeFile(join(root, "docker"), `#!/bin/sh
case "$*" in
  "image inspect "*) echo sha256:fake ;;
  "rm "*) exit 0 ;;
  "run "*--entrypoint*) echo '${JSON.stringify({ pi: PI_VERSION, vendor: sha256 })}' ;;
  "run "*)
    if [ "$FAKE_EXIT" != 0 ]; then exit "$FAKE_EXIT"; fi
    for arg do
      case "$arg" in
        *:/sessions:rw)
          echo '${JSON.stringify({ type: "message", id: "a", message })}' > "\${arg%:/sessions:rw}/main.jsonl"
          echo "event output"
          exit 0 ;;
      esac
    done
    exit 99 ;;
  *) exit 98 ;;
esac
`, { mode: 0o700 });

	function invoke(args: string[], exitCode = 0, dockerExit = 0) {
		const script = 'import { main } from "./src/cli.ts"; process.exitCode = await main(process.argv.slice(1));';
		const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, "--", "run", ...args, "--json"], {
			cwd: root, encoding: "utf8", env: { HOME: root, PATH: root, FAKE_EXIT: String(dockerExit) },
		});
		assert.equal(child.status, exitCode, child.stderr + child.stdout);
		return JSON.parse(child.stdout);
	}
	const args = ["--task", "_smoke", "--role", "plain", "--model", "fake/m", "--thinking", "low"];
	const valid = invoke(args);
	const dry = invoke([...args, "--dry-run"]);
	const failed = invoke(args, 17, 17);
	for (const result of [valid, dry, failed]) {
		assert.equal(result.runDir, join(root, "runs", result.runId));
		assert.deepEqual(result, JSON.parse(await readFile(join(result.runDir, "result.json"), "utf8")));
		assert.equal(result.requestedThinking, "low");
	}
	assert.equal(valid.status, "completed");
	assert.equal(valid.actualModel, "fake/m");
	assert.equal(valid.actualThinking, "medium");
	assert.equal(valid.usage.totalTokens, 5);
	assert.equal(valid.answer.status, "ok");
	assert.equal(valid.artifacts.answer, "answer.md");
	assert.equal((await readFile(join(valid.runDir, "answer.md"), "utf8")).trim(), "Final answer");
	assert.equal(dry.status, "dry-run");
	assert.equal(dry.usage, null);
	assert.equal(dry.artifacts.answer, null);
	assert.equal(failed.status, "failed");
	assert.equal(failed.exitCode, 17);
	assert.equal(failed.artifacts.answer, null);
	assert.equal(invoke([], 1).status, "failed");
});
