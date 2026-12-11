import type { Message, TranscriptContext } from "@earendil-works/pi-ai";

// VS Code's Copilot Chat names 5 MB as Copilot's request body limit, and Copilot answers a larger body with 413.
// Pi reads a 413 as a full context and compacts, which keeps the recent messages and their images, so the next
// request is as large. The estimate below counts the context's JSON, not the wire body, so the trim starts with a
// margin under the limit.
export const COPILOT_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
export const TRIM_ABOVE_BYTES = 4.5 * 1024 * 1024;
// VS Code gives tool images half the body limit. A trim leaves out images until the rest fit this.
export const IMAGE_BUDGET_BYTES = 2.5 * 1024 * 1024;

// Roughly what a note costs in place of an image.
const NOTE_BYTES = 300;

type Image = { message: number; block: number; bytes: number; seen: boolean; dropped: boolean };

/**
 * The context with the oldest images the model has already seen left out, when the request would pass Copilot's
 * body limit. An image counts as seen once an assistant message that did not fail or abort follows it. Each decision depends only on the
 * messages before it, so an image left out once stays out, and images leave in batches: the requests between two
 * trims keep the same prefix and the prompt cache. When text alone keeps the request
 * over the limit, every seen image leaves. Images the model has not seen are always sent. The session keeps
 * every image: only the request changes. Returns the same object when nothing is left out.
 */
export function withinBodyLimit(context: TranscriptContext): TranscriptContext {
	const images: Image[] = [];
	let bytes = 0;
	let imageBytes = 0;
	context.messages.forEach((message, index) => {
		// A failed or aborted turn, such as Copilot's 413, may never have reached the model.
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
			for (const image of images) image.seen = true;
		}
		// The body goes out as UTF-8, where a character outside ASCII takes two to four bytes.
		bytes += Buffer.byteLength(JSON.stringify(message), "utf8");
		if (message.role === "user" || message.role === "toolResult") {
			if (Array.isArray(message.content)) {
				message.content.forEach((item, block) => {
					if (item.type !== "image") return;
					images.push({ message: index, block, bytes: item.data.length, seen: false, dropped: false });
					imageBytes += item.data.length;
				});
			}
		}
		if (bytes <= TRIM_ABOVE_BYTES) return;
		for (const image of images) {
			// Text can fill the request on its own, so a trim goes on past the budget while the request is too large.
			if (imageBytes <= IMAGE_BUDGET_BYTES && bytes <= TRIM_ABOVE_BYTES) break;
			if (!image.seen || image.dropped) continue;
			image.dropped = true;
			bytes -= image.bytes - NOTE_BYTES;
			imageBytes -= image.bytes;
		}
	});
	const dropped = images.filter((image) => image.dropped);
	if (dropped.length === 0) return context;

	const paths = toolCallPaths(context.messages);
	const messages = context.messages.map((message, index): Message => {
		if (message.role !== "user" && message.role !== "toolResult") return message;
		const blocks = new Set(dropped.filter((image) => image.message === index).map((image) => image.block));
		if (blocks.size === 0 || !Array.isArray(message.content)) return message;
		const path = message.role === "toolResult" ? paths.get(message.toolCallId) : undefined;
		const text =
			"[Image left out of this request to stay under GitHub Copilot's request size limit. " +
			`You saw it earlier in this conversation.${path ? ` Read ${path} again if you need it.` : ""}]`;
		const content = message.content.map((item, block) =>
			blocks.has(block) ? { type: "text" as const, text } : item,
		);
		return { ...message, content } as Message;
	});
	return { ...context, messages };
}

// The `path` argument of each tool call, by call ID, so a note can name the file to read again.
function toolCallPaths(messages: readonly Message[]): Map<string, string> {
	const paths = new Map<string, string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const item of message.content) {
			if (item.type === "toolCall" && typeof item.arguments.path === "string") paths.set(item.id, item.arguments.path);
		}
	}
	return paths;
}
