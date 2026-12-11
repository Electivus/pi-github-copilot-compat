import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Context, Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { IMAGE_BUDGET_BYTES, TRIM_ABOVE_BYTES, withinBodyLimit } from "./images.ts";

const MiB = 1024 * 1024;

// An image whose base64 is `bytes` long, marked so a test can tell which one it is.
const image = (tag: string, bytes: number) => ({
	type: "image" as const,
	mimeType: "image/png",
	data: tag.padEnd(bytes, "A"),
});

const user = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 0 });

const reply = (toolCall?: { id: string; path: string }, failed?: "error" | "aborted"): AssistantMessage => ({
	role: "assistant",
	content: toolCall
		? [{ type: "toolCall", id: toolCall.id, name: "read", arguments: { path: toolCall.path } }]
		: [{ type: "text", text: "ok" }],
	api: "openai-completions",
	provider: "github-copilot-compat",
	model: "gpt-6-luna",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: failed ?? (toolCall ? "toolUse" : "stop"),
	timestamp: 0,
});

const screenshot = (id: string, tag: string, bytes: number): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [image(tag, bytes)],
	isError: false,
	timestamp: 0,
});

const transcript = (messages: Message[]) => normalizeContext({ systemPrompt: "You help.", messages } satisfies Context);

const imageTags = (messages: readonly Message[]) =>
	messages.flatMap((message) =>
		message.role !== "assistant" && message.role !== "system" && Array.isArray(message.content)
			? message.content.flatMap((item) => (item.type === "image" ? [item.data.slice(0, 2)] : []))
			: [],
	);

const imageBytes = (messages: readonly Message[]) =>
	messages.reduce(
		(sum, message) =>
			sum +
			(message.role !== "assistant" && message.role !== "system" && Array.isArray(message.content)
				? message.content.reduce((total, item) => total + (item.type === "image" ? item.data.length : 0), 0)
				: 0),
		0,
	);

// A session that reads one 1 MiB screenshot per turn.
function session(turns: number): Message[] {
	const messages: Message[] = [user("Look at the screenshots")];
	for (let turn = 0; turn < turns; turn++) {
		const id = `call-${turn}`;
		messages.push(reply({ id, path: `shot-${turn}.png` }), screenshot(id, `i${turn}`, MiB));
	}
	return messages;
}

test("a request under the limit goes unchanged", () => {
	const context = transcript(session(3));
	assert.equal(withinBodyLimit(context), context);
});

test("past the limit, the oldest images the model has seen leave until the rest fit the image budget", () => {
	const context = transcript(session(6));
	assert.ok(JSON.stringify(context).length > TRIM_ABOVE_BYTES);
	const sent = withinBodyLimit(context);
	assert.ok(JSON.stringify(sent).length <= TRIM_ABOVE_BYTES);
	// The request with i4 passed the limit: i0 to i2 left, so the images fit the budget then.
	assert.deepEqual(imageTags(sent.messages), ["i3", "i4", "i5"]);
	assert.ok(imageBytes(sent.messages) - MiB <= IMAGE_BUDGET_BYTES);
	// The session keeps every image.
	assert.equal(imageTags(context.messages).length, 6);

	const note = sent.messages.find(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === "call-0",
	);
	assert.deepEqual(note?.content, [
		{
			type: "text",
			text:
				"[Image left out of this request to stay under GitHub Copilot's request size limit. " +
				"You saw it earlier in this conversation. Read shot-0.png again if you need it.]",
		},
	]);
});

test("an image left out stays out, and images leave in batches so most requests keep the prefix", () => {
	const sent = (turns: number) => withinBodyLimit(transcript(session(turns))).messages;
	const notes = (messages: readonly Message[]) =>
		messages.flatMap((message, index) =>
			message.role === "toolResult" && message.content.every((item) => item.type === "text") ? [index] : [],
		);
	const trims: number[] = [];
	for (let turns = 2; turns <= 16; turns++) {
		const before = sent(turns - 1);
		const after = sent(turns);
		for (const index of notes(before)) assert.ok(notes(after).includes(index), `turn ${turns}: ${index}`);
		if (before.some((message, index) => JSON.stringify(message) !== JSON.stringify(after[index]))) trims.push(turns);
	}
	// With 1 MiB per turn, a trim leaves three images out at a time, so one request in three rewrites the prefix.
	assert.deepEqual(trims, [5, 8, 11, 14]);
});

test("when text fills the request, seen images leave past the image budget", () => {
	const context = transcript([
		user([{ type: "text", text: "This one" }, image("p1", 2 * MiB)]),
		reply(),
		user("x".repeat(4 * MiB)),
	]);
	const sent = withinBodyLimit(context);
	assert.deepEqual(imageTags(sent.messages), []);
	assert.ok(JSON.stringify(sent.messages).length < JSON.stringify(context.messages).length - MiB);
});

test("the size counts UTF-8 bytes, so text outside ASCII starts a trim", () => {
	// 800,000 characters that take three bytes each: 2.3 MiB of UTF-8, 0.8 MiB of UTF-16 code units.
	const context = transcript([
		user([{ type: "text", text: "This one" }, image("p1", 3 * MiB)]),
		reply(),
		user("\u754c".repeat(800_000)),
	]);
	assert.deepEqual(imageTags(withinBodyLimit(context).messages), []);
});

test("a failed or aborted turn does not count as having seen an image", () => {
	for (const failed of ["error", "aborted"] as const) {
		const context = transcript([
			user([{ type: "text", text: "This one" }, image("p1", 3 * MiB)]),
			reply(undefined, failed),
			user("x".repeat(2 * MiB)),
		]);
		assert.equal(withinBodyLimit(context), context, failed);
	}
});

test("images the model has not seen are sent even past the limit", () => {
	const context = transcript([
		user("Earlier"),
		user([{ type: "text", text: "Compare these" }, image("u1", 2 * MiB), image("u2", 2 * MiB), image("u3", 2 * MiB)]),
	]);
	assert.equal(withinBodyLimit(context), context);
});

test("a pasted image the model has seen leaves with a note that names no file", () => {
	const context = transcript([
		user([{ type: "text", text: "This one" }, image("p1", 3 * MiB)]),
		reply(),
		user([{ type: "text", text: "And this one" }, image("p2", 2 * MiB)]),
	]);
	const sent = withinBodyLimit(context);
	assert.deepEqual(imageTags(sent.messages), ["p2"]);
	const first = sent.messages.find((message) => message.role === "user");
	assert.deepEqual(first?.content, [
		{ type: "text", text: "This one" },
		{
			type: "text",
			text:
				"[Image left out of this request to stay under GitHub Copilot's request size limit. " +
				"You saw it earlier in this conversation.]",
		},
	]);
});
