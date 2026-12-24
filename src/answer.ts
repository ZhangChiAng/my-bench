import { writeFile } from "node:fs/promises";
import { join } from "node:path";

type Source = { status: "ok"; session: string; entryId: string | null; line: number };
type Unavailable = { status: "missing" | "ambiguous" | "invalid"; reason: string };
export type AnswerInfo = Source | Unavailable;
type Answer = (Source & { text: string }) | Unavailable;

// pi TextSignatureV1 distinguishes progress updates from the final response.
// Other providers may use an opaque signature or omit it entirely.
function isCommentary(signature: unknown): boolean {
	if (typeof signature !== "string" || !signature.startsWith("{")) return false;
	try {
		const parsed = JSON.parse(signature);
		return parsed.v === 1 && parsed.phase === "commentary";
	} catch { return false; }
}

function answerText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content) || content.some((part) => part?.type === "toolCall")) return "";
	return content
		.filter((part) => part?.type === "text" && typeof part.text === "string" && !isCommentary(part.textSignature))
		.map((part) => part.text).join("\n");
}

/** Follow the same stream as usage collection. Never guess the active branch or fall back to an earlier turn. */
export class AnswerCollector {
	private previousId: string | null = null;
	private answer: Answer = { status: "missing", reason: "没有主会话消息" };

	observe(entry: Record<string, unknown>, session: string, line: number) {
		if (this.answer.status === "invalid" || this.answer.status === "ambiguous") return;
		if (typeof entry.type !== "string") {
			this.answer = { status: "invalid", reason: `${session}:${line}: 无效会话记录` };
			return;
		}
		if (entry.type === "session") return;
		if (entry.parentId !== undefined && entry.parentId !== this.previousId) {
			this.answer = { status: "ambiguous", reason: `${session}:${line}: 会话有分支或缺失父记录` };
			return;
		}
		this.previousId = typeof entry.id === "string" ? entry.id : null;
		if (entry.type !== "message") return;
		const message = entry.message as Record<string, unknown> | undefined;
		const text = message?.role === "assistant" && message.stopReason === "stop" ? answerText(message.content) : "";
		this.answer = text.trim()
			? { status: "ok", text, session, entryId: this.previousId, line }
			: { status: "missing", reason: "主会话未以完整的助手文本回答收尾" };
	}

	finish(sessionCount: number): Answer {
		if (sessionCount > 1) return { status: "ambiguous", reason: "存在多个会话文件，无法确定主会话" };
		return this.answer;
	}
}

export async function saveAnswer(runDir: string, answer: Answer): Promise<AnswerInfo> {
	if (answer.status !== "ok") return answer;
	const { text, ...source } = answer;
	await writeFile(join(runDir, "answer.md"), text, { mode: 0o600 });
	return source;
}
