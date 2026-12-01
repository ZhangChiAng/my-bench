// 包入口。放在包根目录，这样从本地路径加载时，pi 会把扩展标记为
// "pi-lead"（目录名）而不是 "src"。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagent from "./src/index.ts";
import { registerLeadMode } from "./src/lead.ts";

export default function (pi: ExtensionAPI) {
	registerSubagent(pi);
	registerLeadMode(pi);
}
