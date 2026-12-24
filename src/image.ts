import { execFileSync } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PI_VERSION } from "./common.ts";

export async function authFile(): Promise<string | undefined> {
	const path = join(homedir(), ".pi/agent/auth.json");
	try {
		const stat = await lstat(path);
		if (!stat.isFile()) throw new Error("auth.json 必须是普通文件（不自动创建或跟随符号链接）");
		return path;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function dockerOutput(args: string[]): string {
	return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }).trim();
}

/** Check the image snapshot before any provider request, including repository-specific images. */
export function inspectImage(image: string, sha256: string): string {
	const id = dockerOutput(["image", "inspect", "--format", "{{.Id}}", image]);
	const probe = `const fs=require('node:fs'); console.log(JSON.stringify({pi:require('/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json').version,vendor:JSON.parse(fs.readFileSync('/opt/pi-lead/VENDOR.json','utf8')).sha256}));`;
	const info = JSON.parse(dockerOutput(["run", "--rm", "--network", "none", "--entrypoint", "node", id, "-e", probe]));
	if (info.pi !== PI_VERSION || info.vendor !== sha256) throw new Error("镜像中的 pi/pi-lead 与本仓库不一致，请重建基础镜像和题源镜像");
	return id;
}
