import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";

export function requestText(message: UserMessage): string {
	const text = typeof message.content === "string" ? message.content :
		message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
	return parseSkillBlock(text)?.userMessage ?? text;
}

// User messages only, most recent first. Do not retain a second session transcript.
export function* priorRequests(messages: readonly Message[], count: number) {
	for (let i = messages.findLastIndex((m) => m.role === "user") - 1; i >= 0 && count > 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		count--;
		yield requestText(message);
	}
}

// Pi expands templates in place without marking the arguments. Keep both ends of long prose.
export function excerpt(text: string, limit: number, unit: "codePoint" | "utf16"): string {
	if (text.length <= limit) return text;
	const points = unit === "codePoint" ? Array.from(text) : undefined;
	if (points && points.length <= limit) return text;
	const slice = (start: number, end?: number) => points
		? points.slice(start, end).join("")
		: text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
	if (!/\s/u.test(text)) return slice(0, limit);
	const gap = "\n…\n";
	const head = Math.floor((limit - gap.length) / 2);
	return slice(0, head) + gap + slice(head + gap.length - limit);
}
