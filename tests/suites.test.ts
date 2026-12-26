import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ROOT } from "../src/common.ts";
import { listSuites, loadSuite, parseSuite, planCases } from "../src/suites.ts";

const row = { model: "ofox.ai/team/m:v1", thinking: ["high", "off"] };
const other = { model: "provider/m", thinking: ["low"] };
const suite = parseSuite("group-1", { models: [row, other] });
const info = { available: true, model: row.model, reasoning: true, thinkingLevels: ["off", "high"] as ("high" | "off")[], contextWindow: 1024, maxTokens: 512 };

test("named suites preserve model order and sort thinking from low to high", () => {
	assert.deepEqual(planCases(suite, [info, { ...info, model: other.model, thinkingLevels: ["low"] }]), [
		{ index: 1, model: row.model, thinking: "off" },
		{ index: 2, model: row.model, thinking: "high" },
		{ index: 3, model: other.model, thinking: "low" },
	]);
	assert.deepEqual(parseSuite("another", { models: [{ ...row, thinking: ["low"] }] }).models[0].thinking, ["low"]);
});

test("suite validation reports all errors without fuzzy matches or level substitutions", () => {
	assert.throws(() => planCases(suite, [{ ...info, available: false, thinkingLevels: ["off"] }, { ...info, model: "provider/m2" }]),
		/缺少本地认证.*不支持 high.*provider\/m 不在/s);
	for (const bad of [null, {}, { models: [] }, { models: [row, row] }, { models: [row], extra: true },
		...["m", "", "p/", "p/*", "p/m v1"].map(model => ({ models: [{ ...row, model }] })),
		...[["off", "off"], ["wrong"], "high", [], null].map(thinking => ({ models: [{ ...row, thinking }] })),
		{ models: [null] }, { models: [{ ...row, key: "secret" }] }]) {
		assert.throws(() => parseSuite("test", bad));
	}
});

test("list and show read only named regular files in suites/", async t => {
	await mkdir(join(ROOT, "runs"), { recursive: true });
	const root = await mkdtemp(join(ROOT, "runs/test-suites-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "suites");
	await mkdir(dir);
	await writeFile(join(dir, "first.json"), JSON.stringify({ models: [row] }));
	await symlink("first.json", join(dir, "link.json"));
	assert.deepEqual(await listSuites(root), ["first"]);
	assert.equal((await loadSuite("first", root)).models[0].model, row.model);
	await assert.rejects(loadSuite("../bad", root), /无效/);
	await assert.rejects(loadSuite("link", root), /普通文件/);
});
