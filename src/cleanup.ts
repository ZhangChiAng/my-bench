import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readlink, rm } from "node:fs/promises";
import { join, sep } from "node:path";

/** Include .git, ignored files and empty directories. Never follow a workspace link. */
export async function fingerprintWorkspace(workspace: string): Promise<string> {
	const hash = createHash("sha256");
	const root = Buffer.from(workspace);
	const separator = Buffer.from(sep);
	async function visit(path: Buffer): Promise<void> {
		const stat = await lstat(path);
		if (path === root && !stat.isDirectory()) throw new Error("workspace 必须是普通目录");
		// Raw path bytes avoid collisions for filenames that are not valid UTF-8.
		hash.update(path.subarray(root.length)).update(`\0${stat.mode}:${stat.uid}:${stat.gid}\0`);
		if (stat.isDirectory()) {
			const entries = await readdir(path, { encoding: "buffer" });
			for (const name of entries.sort(Buffer.compare)) await visit(Buffer.concat([path, separator, name]));
		} else if (stat.isSymbolicLink()) {
			hash.update(await readlink(path, { encoding: "buffer" })).update("\0");
		} else if (stat.isFile()) {
			hash.update(`${stat.size}\0`);
			const stream = createReadStream(path);
			for await (const chunk of stream) hash.update(chunk);
			if (stream.bytesRead !== stat.size) throw new Error("校验期间文件大小发生变化");
		} else {
			throw new Error("workspace 中包含特殊文件");
		}
	}
	await visit(root);
	return hash.digest("hex");
}

export async function cleanupUnchanged(
	runDir: string, initialFingerprint: string | undefined, completed: boolean,
): Promise<{ status: "removed" | "kept" | "failed"; reason: string }> {
	if (!completed) return { status: "kept", reason: "运行或收集未成功完成" };
	if (!initialFingerprint) return { status: "kept", reason: "缺少初始工作区指纹" };
	const workspace = join(runDir, "workspace");
	const baseline = join(runDir, "baseline.git");
	try {
		if (!(await lstat(runDir)).isDirectory() || !(await lstat(baseline)).isDirectory()) {
			return { status: "kept", reason: "运行目录或 baseline.git 异常" };
		}
		const patch = await lstat(join(runDir, "diff.patch"));
		if (!patch.isFile() || patch.size !== 0) return { status: "kept", reason: "diff.patch 异常或有改动" };
		if (await fingerprintWorkspace(workspace) !== initialFingerprint) {
			return { status: "kept", reason: "工作区或 Git 数据有变化" };
		}
	} catch (error) {
		return { status: "kept", reason: `无法确认工作区未改变：${(error as Error).message}` };
	}
	try {
		await rm(workspace, { recursive: true });
		await rm(baseline, { recursive: true });
		return { status: "removed", reason: "工作区未改变" };
	} catch (error) {
		return { status: "failed", reason: `清理工作区失败：${(error as Error).message}` };
	}
}
