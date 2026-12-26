import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ROOT, THINKING_LEVELS } from "./common.ts";
import type { Thinking } from "./common.ts";
import type { ModelInfo } from "./models.ts";

export interface SuiteModel {
	model: string;
	thinking: Thinking[];
}

export interface Suite {
	name: string;
	models: SuiteModel[];
}

const NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/;

export function parseSuite(name: string, value: unknown): Suite {
	if (!NAME.test(name)) throw new Error("清单名称只能使用字母、数字、下划线和非首位的连字符");
	if (!value || typeof value !== "object" || !("models" in value) || Object.keys(value).length !== 1
		|| !Array.isArray(value.models) || !value.models.length) {
		throw new Error(`清单 ${name} 只能包含非空的 models 数组`);
	}
	const seen = new Set<string>();
	const models = value.models.map((row, i) => {
		const label = `${name}.models[${i}]`;
		if (!row || typeof row !== "object" || Object.keys(row).some(k => !["model", "thinking"].includes(k))
			|| typeof row.model !== "string" || !/^[\w.-]+\/[\w.:-]+(?:\/[\w.:-]+)*$/.test(row.model)) {
			throw new Error(`${label} 需要完整的 provider/id 和 thinking，不支持其他字段`);
		}
		if (seen.has(row.model)) throw new Error(`${label} 重复指定模型 ${row.model}`);
		seen.add(row.model);
		const levels = row.thinking;
		if (!Array.isArray(levels) || !levels.length || levels.some(level => !THINKING_LEVELS.includes(level))
			|| new Set(levels).size !== levels.length) {
			throw new Error(`${label}.thinking 必须是非空、无重复的推理档位数组`);
		}
		// Keep model order, but always try cheaper levels first within a model.
		return { model: row.model, thinking: THINKING_LEVELS.filter(level => levels.includes(level)) };
	});
	return { name, models };
}

export async function loadSuite(name: string, root = ROOT) {
	if (!NAME.test(name)) throw new Error("清单名称无效");
	const file = join(root, "suites", name + ".json");
	if (!(await lstat(file)).isFile()) throw new Error("清单必须是普通文件");
	const text = await readFile(file, "utf8");
	let value: unknown;
	try { value = JSON.parse(text); }
	catch { throw new Error(`清单 ${name} 不是有效的 JSON`); }
	return parseSuite(name, value);
}

export async function listSuites(root = ROOT) {
	const files = await readdir(join(root, "suites"), { withFileTypes: true });
	return files.filter(f => f.isFile() && f.name.endsWith(".json")).map(f => f.name.slice(0, -5)).filter(n => NAME.test(n)).sort();
}

export function planCases(suite: Suite, catalog: ModelInfo[]) {
	const index = new Map(catalog.map(info => [info.model, info]));
	const errors: string[] = [];
	const cases = [];
	for (const { model, thinking } of suite.models) {
		const info = index.get(model);
		if (!info) {
			errors.push(`${model} 不在当前目录中`);
			continue;
		}
		if (!info.available) errors.push(`${model} 缺少本地认证`);
		for (const level of thinking) {
			if (!info.thinkingLevels.includes(level)) {
				errors.push(`${model} 不支持 ${level}，可选 ${info.thinkingLevels.join(", ")}`);
			}
			cases.push({ index: cases.length + 1, model, thinking: level });
		}
	}
	if (errors.length) throw new Error("清单校验失败\n" + errors.join("\n"));
	return cases;
}
