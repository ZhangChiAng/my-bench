import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { assertNode22, copyTree, git, inside, json, ROOT, treeHash } from "../src/common.ts";

assertNode22();
const source = resolve(process.argv[2] ?? join(homedir(), "Dev/pi-lead"));
const target = join(ROOT, "vendor/pi-lead");
const staging = join(ROOT, "vendor/.pi-lead-sync");
if (inside(target, source) || inside(source, target)) throw new Error("来源和目标目录不能重叠");
const pkg = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
if (!Array.isArray(pkg.files) || pkg.files.some((p: unknown) => typeof p !== "string")) {
	throw new Error("package.json.files 必须是路径白名单");
}
const files: string[] = [...new Set<string>(["package.json", ...pkg.files])];
for (const file of files) {
	if (isAbsolute(file) || !inside(source, resolve(source, file)) || /[*?!\[\]{}]/.test(file)) {
		throw new Error(`不支持的 files 白名单项：${file}（只接受包内实际路径）`);
	}
}
const commit = git(source, ["rev-parse", "HEAD"]);
const status = git(source, ["status", "--porcelain=v1", "--untracked-files=all"]);
const syncedAt = new Date().toISOString();
await mkdir(join(ROOT, "vendor"), { recursive: true });
await rm(staging, { recursive: true, force: true });
await mkdir(staging);
try {
	for (const file of files) {
		await mkdir(resolve(staging, file, ".."), { recursive: true });
		await copyTree(join(source, file), join(staging, file));
	}
	const snapshot = { source, commit, dirty: Boolean(status), status: status.split("\n").filter(Boolean), syncedAt, files, sha256: await treeHash(staging) };
	await json(join(staging, "VENDOR.json"), snapshot);
	await writeFile(join(staging, "VENDOR.md"), `# pi-lead 副本来源\n\n- 来源：\`${source}\`\n- Commit：\`${commit}\`\n- 同步时间（UTC）：${syncedAt}\n- 工作区：${status ? "有未提交改动（副本包含同步时白名单内的工作区内容）" : "干净"}\n- 内容 SHA-256：\`${snapshot.sha256}\`\n- 复制范围：package.json 本身及其 files 白名单；不复制 .git、node_modules 或本机配置。\n\n${status ? `\`\`\`text\n${status}\n\`\`\`\n\n` : ""}使用 \`node scripts/sync-pi-lead.ts\` 手动更新，之后重建基础镜像。机器可读信息见 VENDOR.json。\n`);
	await rm(target, { recursive: true, force: true });
	await rename(staging, target);
	console.log(`已同步 ${target}\ncommit=${commit} dirty=${snapshot.dirty} sha256=${snapshot.sha256}`);
} finally {
	await rm(staging, { recursive: true, force: true });
}
