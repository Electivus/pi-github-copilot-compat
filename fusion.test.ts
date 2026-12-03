import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	type AssistantMessage,
	type Context,
	createModels,
	type ImageContent,
	InMemoryCredentialStore,
	type OAuthCredential,
	type Provider,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createFusionRouter } from "./fusion.ts";
import extension, { createCopilotCompatProvider } from "./index.ts";

const catalogHost = "api.business.githubcopilot.test";
const token = `tid=fake;proxy-ep=${catalogHost.replace("api.", "proxy.")};`;
const other = "gpt-6-luna";
const routed = "gpt-6.1-sol";
const unreachable = "mai-code-2-flash";
const day = 24 * 60 * 60 * 1_000;

type Frame = { model: string; input: { type?: string; encrypted_content?: string }[] };

function fakeCredential(overrides?: Partial<OAuthCredential>): OAuthCredential {
	return {
		type: "oauth",
		access: token,
		refresh: "fake-github-token",
		expires: Date.now() + 7 * day,
		availableModelIds: [other, routed, unreachable, "claude-sonnet-4.6"],
		chatCompletionsModelIds: ["claude-sonnet-4.6"],
		webSocketModelIds: [other, routed],
		...overrides,
	};
}

function selection(modelId: string, sessionToken: string, expiresAt = Date.now() + day) {
	return Response.json({
		selected_model: { id: modelId },
		session_token: sessionToken,
		expires_at: expiresAt / 1_000,
		selection_reason: "fake",
	});
}

type CompactableProvider = { provider: Provider; compact(sessionId: string): void };

function viaRouter(): CompactableProvider {
	const router = createFusionRouter();
	return { provider: createCopilotCompatProvider(router), compact: (sessionId) => router.compacted(sessionId) };
}

function viaExtension(): CompactableProvider {
	type CompactHandler = (event: { type: "session_compact" }, ctx: { sessionManager: { getSessionId(): string } }) => void;
	let provider: Provider | undefined;
	const onCompact: CompactHandler[] = [];
	const pi = {
		registerProvider(registered: Provider) {
			provider = registered;
		},
		on(event: string, handler: CompactHandler) {
			if (event === "session_compact") onCompact.push(handler);
		},
	};
	extension(pi as ExtensionAPI);
	assert.ok(provider);
	return {
		provider,
		compact: (sessionId) => {
			for (const handler of onCompact) {
				handler({ type: "session_compact" }, { sessionManager: { getSessionId: () => sessionId } });
			}
		},
	};
}

async function harness(t: TestContext, { credential = fakeCredential(), entry = viaRouter() } = {}) {
	const { provider, compact } = entry;
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider(provider);
	await credentials.modify(provider.id, async () => credential);

	const routing: { headers: Headers; body: unknown }[] = [];
	const answers: (() => Response | Promise<Response>)[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.method, "POST");
		assert.equal(request.url, `https://${catalogHost}/auto`);
		routing.push({ headers: request.headers, body: await request.json() });
		const answer = answers.shift();
		assert.ok(answer, "Unexpected routing call");
		const { signal } = request;
		const aborted = new Promise<never>((_, reject) => {
			if (signal.aborted) reject(signal.reason);
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
		return Promise.race([answer(), aborted]);
	};

	const sockets: { headers: Headers; frames: Frame[] }[] = [];
	let replies = 0;
	class FixtureSocket extends EventTarget {
		private readonly frames: Frame[] = [];

		constructor(url: string | URL, options: { headers: HeadersInit }) {
			super();
			assert.equal(String(url), `wss://${catalogHost}/responses`);
			sockets.push({ headers: new Headers(options.headers), frames: this.frames });
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			this.frames.push(JSON.parse(frame));
			const n = ++replies;
			const reasoning = { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: `fake-encrypted-${n}` };
			const answer = {
				type: "message",
				id: `msg_${n}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok", annotations: [] }],
			};
			queueMicrotask(() => {
				for (const event of [
					{ type: "response.output_item.done", output_index: 0, item: reasoning },
					{ type: "response.output_item.done", output_index: 1, item: answer },
					{ type: "response.completed", response: { status: "completed", output: [reasoning, answer] } },
				]) {
					this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
				}
			});
		}

		close() {}
	}
	const nativeSocket = globalThis.WebSocket;
	Object.defineProperty(globalThis, "WebSocket", { value: FixtureSocket });
	t.after(() => Object.defineProperty(globalThis, "WebSocket", { value: nativeSocket }));

	const fusion = models.getModel(provider.id, "fusion");
	assert.ok(fusion);
	const ask = (context: Context, sessionId?: string, signal = AbortSignal.timeout(5_000)) =>
		models.completeSimple(fusion, context, { fetch, sessionId, signal });
	const runs = () => sockets.map(({ headers, frames }) => [frames[0]?.model, headers.get("Copilot-Session-Token")]);
	return {
		provider,
		compact,
		runs,
		models,
		fetch,
		ask,
		routing,
		answers,
		sockets,
	};
}

const userAsks = (text: string): Context => ({ messages: [{ role: "user", content: text, timestamp: 0 }] });

test("fusion routes through /auto and runs the routed model over the WebSocket with the session token", async (t) => {
	const { ask, routing, answers, sockets, provider } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	const reply = await ask(userAsks("Fix the race in the three services"), "session");

	assert.equal(routing.length, 1);
	assert.deepEqual(routing[0].body, { prompt: "Fix the race in the three services", tier: "balance", fusion: true });
	const { headers } = routing[0];
	assert.equal(headers.get("Authorization"), `Bearer ${token}`);
	assert.equal(headers.get("Content-Type"), "application/json");
	assert.equal(headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assert.equal(headers.get("Copilot-Integration-Id"), "vscode-chat");
	assert.ok(headers.has("Editor-Version"));

	assert.equal(sockets.length, 1);
	assert.equal(sockets[0].headers.get("Copilot-Session-Token"), "fake-session-token");
	assert.equal(sockets[0].headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assert.equal(sockets[0].frames[0].model, routed);
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");
	assert.equal(reply.provider, provider.id);
	assert.equal(reply.model, `${routed}-ws`);
});

test("a plain -ws model still handshakes at 2025-05-01 with no session token", async (t) => {
	const { models, provider, fetch, sockets, routing } = await harness(t);
	const model = models.getModel(provider.id, `${routed}-ws`);
	assert.ok(model);
	const reply = await models.completeSimple(model, userAsks("Hello"), { fetch, sessionId: "session" });
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");
	assert.equal(routing.length, 0);
	assert.equal(sockets[0].headers.get("X-GitHub-Api-Version"), "2025-05-01");
	assert.equal(sockets[0].headers.has("Copilot-Session-Token"), false);
});

test("a session routes once, concurrent first requests share the call, and an expired token routes again", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { ask, routing, answers, sockets } = await harness(t);
	answers.push(() => selection(routed, "first-token"));
	await ask(userAsks("First"), "one");
	await ask(userAsks("Second"), "one");
	assert.equal(routing.length, 1);
	assert.deepEqual(
		sockets.map(({ headers }) => headers.get("Copilot-Session-Token")),
		["first-token", "first-token"],
	);

	answers.push(() => selection(routed, "concurrent-token"));
	const replies = await Promise.all([ask(userAsks("A"), "two"), ask(userAsks("B"), "two")]);
	assert.deepEqual(
		replies.map(({ stopReason }) => stopReason),
		["stop", "stop"],
	);
	assert.equal(routing.length, 2);

	t.mock.timers.tick(day);
	answers.push(() => selection(routed, "renewed-token"));
	await ask(userAsks("Third"), "one");
	assert.equal(routing.length, 3);
	assert.equal(sockets.at(-1)?.headers.get("Copilot-Session-Token"), "renewed-token");
});

test("a model the provider cannot reach ends the turn with an error that names it and routes again next time", async (t) => {
	const { ask, routing, answers, sockets } = await harness(t);
	answers.push(() => selection(unreachable, "unusable-token"));
	const failed = await ask(userAsks("hi"), "session");
	assert.equal(failed.stopReason, "error");
	assert.match(failed.errorMessage ?? "", /Copilot Fusion picked mai-code-2-flash, which this provider cannot reach/);
	assert.match(failed.errorMessage ?? "", /Pick another model/);
	assert.equal(sockets.length, 0);

	answers.push(() => selection(routed, "fake-session-token"));
	const reply = await ask(userAsks("Fix the race in the three services"), "session");
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");
	assert.equal(routing.length, 2);
	assert.equal(reply.model, `${routed}-ws`);
	assert.equal(sockets[0].headers.get("Copilot-Session-Token"), "fake-session-token");
});

for (const [description, answer] of [
	["a 403", () => new Response("private fake denial", { status: 403 })],
	["a malformed body", () => Response.json({ selected_model: { id: routed }, session_token: 7, expires_at: "soon" })],
] as const) {
	test(`routing that fails with ${description} ends the turn with an error and routes again next time`, async (t) => {
		const { ask, routing, answers, sockets } = await harness(t);
		answers.push(answer);
		const failed = await ask(userAsks("Hello"), "session");
		assert.equal(failed.stopReason, "error");
		assert.match(failed.errorMessage ?? "", /Fusion routing/);
		assert.doesNotMatch(failed.errorMessage ?? "", /private fake denial/);
		assert.equal(sockets.length, 0);

		answers.push(() => selection(routed, "fake-session-token"));
		const reply = await ask(userAsks("Hello"), "session");
		assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");
		assert.equal(routing.length, 2);
		assert.equal(sockets.length, 1);
	});
}

test("the second request of a session sends back the first reply's reasoning", async (t) => {
	const { ask, answers, sockets } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	const context = userAsks("Hello");
	const reply: AssistantMessage = await ask(context, "session");
	context.messages.push(reply, { role: "user", content: "Again", timestamp: 1 });
	await ask(context, "session");
	const replayed = sockets[1].frames[0].input.filter(({ type }) => type === "reasoning");
	assert.deepEqual(
		replayed.map(({ encrypted_content }) => encrypted_content),
		["fake-encrypted-1"],
	);
});

test("the picker offers fusion only with a WebSocket model, at the smallest WebSocket context window", async (t) => {
	const { models, provider } = await harness(t, {
		credential: fakeCredential({
			contextWindows: {
				[other]: { full: 922_000, recommended: 272_000 },
				[routed]: { full: 922_000, recommended: 50_000 },
			},
		}),
	});
	await models.refresh({ allowNetwork: false });
	const fusion = (await models.getAvailable(provider.id)).find(({ id }) => id === "fusion");
	assert.equal(fusion?.name, "Copilot Fusion (Standard)");
	assert.equal(fusion?.api, "openai-responses");
	assert.equal(fusion?.reasoning, true);
	assert.equal(fusion?.contextWindow, 50_000);
	assert.equal(fusion?.maxTokens, 50_000);
	assert.equal(models.getModel(provider.id, "fusion")?.contextWindow, 50_000);

	const credentials = new InMemoryCredentialStore();
	const chatOnly = createModels({ credentials });
	chatOnly.setProvider(provider);
	await credentials.modify(provider.id, async () => fakeCredential({ webSocketModelIds: [] }));
	const offered = (await chatOnly.getAvailable(provider.id)).map(({ id }) => id);
	assert.deepEqual(offered, ["claude-sonnet-4.6"]);
});

test("the routing prompt is the last user message's text, capped at 2,000 characters, with has_image", async (t) => {
	const { ask, routing, answers } = await harness(t);
	const long = `${"a".repeat(1_999)}😀${"b".repeat(100)}`;
	const image: ImageContent = { type: "image", data: "AAAA", mimeType: "image/png" };
	answers.push(() => selection(routed, "fake-session-token"));
	await ask({
		messages: [
			{ role: "user", content: "Earlier", timestamp: 0 },
			{ role: "user", content: [{ type: "text", text: long }, image], timestamp: 1 },
		],
	});
	assert.deepEqual(routing[0].body, {
		prompt: `${"a".repeat(1_999)}😀`,
		tier: "balance",
		fusion: true,
		has_image: true,
	});

	answers.push(() => selection(routed, "fake-session-token"));
	await ask({
		messages: [
			{ role: "user", content: [{ type: "text", text: "Look" }, image], timestamp: 0 },
			{ role: "user", content: "Short", timestamp: 1 },
		],
	});
	assert.deepEqual(routing[1].body, { prompt: "Short", tier: "balance", fusion: true });
});

const stopped = (reply: AssistantMessage) =>
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");

test("after a compaction the next request routes again with its last user message, and the next reuses it", async (t) => {
	const { ask, compact, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	answers.push(() => selection(routed, "second-token"));
	const reply = await ask(
		{
			messages: [
				{ role: "user", content: "Summary of the earlier work", timestamp: 0 },
				{ role: "user", content: "Now fix the race in the three services", timestamp: 1 },
			],
		},
		"session",
	);
	stopped(reply);
	assert.equal(reply.model, `${routed}-ws`);
	stopped(await ask(userAsks("Again"), "session"));

	assert.deepEqual(
		routing.map(({ body }) => body),
		[
			{ prompt: "Hello", tier: "balance", fusion: true },
			{ prompt: "Now fix the race in the three services", tier: "balance", fusion: true },
		],
	);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[routed, "second-token"],
		[routed, "second-token"],
	]);
});

for (const [description, answer] of [
	["picks a model the provider cannot reach", () => selection(unreachable, "unusable-token")],
	["answers with an HTTP error", () => new Response("private fake outage", { status: 503 })],
	["answers with a malformed body", () => Response.json({ selected_model: { id: routed } })],
] as const) {
	test(`after a compaction, routing that ${description} keeps the previous route and does not route again`, async (t) => {
		const { ask, compact, routing, answers, runs } = await harness(t);
		answers.push(() => selection(other, "first-token"));
		stopped(await ask(userAsks("Hello"), "session"));

		compact("session");
		answers.push(answer);
		const reply = await ask(userAsks("Harder"), "session");
		stopped(reply);
		assert.equal(reply.model, `${other}-ws`);
		stopped(await ask(userAsks("Again"), "session"));

		assert.equal(routing.length, 2);
		assert.deepEqual(runs(), [
			[other, "first-token"],
			[other, "first-token"],
			[other, "first-token"],
		]);
	});
}

test("concurrent requests after a compaction share one routing call", async (t) => {
	const { ask, compact, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	answers.push(() => selection(routed, "second-token"));
	const replies = await Promise.all([ask(userAsks("A"), "session"), ask(userAsks("B"), "session")]);
	replies.forEach(stopped);
	assert.equal(routing.length, 2);
	assert.deepEqual(runs().slice(1), [
		[routed, "second-token"],
		[routed, "second-token"],
	]);
});

test("a compaction of another session or of a session that never routed changes nothing", async (t) => {
	const { ask, compact, routing, answers, runs, sockets } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "one"));
	compact("two");
	stopped(await ask(userAsks("Again"), "one"));
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[other, "first-token"],
	]);

	compact("fresh");
	answers.push(() => selection(unreachable, "unusable-token"));
	const failed = await ask(userAsks("Hello"), "fresh");
	assert.equal(failed.stopReason, "error");
	assert.match(failed.errorMessage ?? "", /Copilot Fusion picked mai-code-2-flash, which this provider cannot reach/);
	assert.equal(routing.length, 2);
	assert.equal(sockets.length, 2);
});

test("a compaction while the first routing call runs changes nothing", async (t) => {
	const { ask, compact, routing, answers, runs } = await harness(t);
	const called = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<Response>();
	answers.push(() => {
		called.resolve();
		return answer.promise;
	});
	const first = ask(userAsks("Hello"), "session");
	await called.promise;
	compact("session");
	answer.resolve(selection(other, "first-token"));
	stopped(await first);
	stopped(await ask(userAsks("Again"), "session"));

	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[other, "first-token"],
	]);
});

test("a compacted session whose token expired routes as a new session", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { ask, compact, routing, answers, sockets } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	t.mock.timers.tick(day);
	answers.push(() => selection(unreachable, "unusable-token"));
	const failed = await ask(userAsks("Harder"), "session");
	assert.equal(failed.stopReason, "error");
	assert.match(failed.errorMessage ?? "", /Copilot Fusion picked mai-code-2-flash, which this provider cannot reach/);
	assert.equal(routing.length, 2);
	assert.equal(sockets.length, 1);
});

test("a request aborted during the routing call after a compaction ends aborted and the next one routes again", async (t) => {
	const { ask, compact, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	const controller = new AbortController();
	answers.push(() => {
		controller.abort();
		return new Promise<never>(() => {});
	});
	const aborted = await ask(userAsks("Harder"), "session", controller.signal);
	assert.equal(aborted.stopReason, "aborted");

	answers.push(() => selection(routed, "second-token"));
	stopped(await ask(userAsks("Harder"), "session"));
	assert.equal(routing.length, 3);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[routed, "second-token"],
	]);
});

test("the extension entry routes a session again after Pi compacts it", async (t) => {
	const { ask, compact, routing, answers, runs } = await harness(t, { entry: viaExtension() });
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	answers.push(() => selection(routed, "second-token"));
	stopped(await ask(userAsks("Harder"), "session"));
	assert.equal(routing.length, 2);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[routed, "second-token"],
	]);
});
