import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	type Api,
	type AssistantMessage,
	type Context,
	createModels,
	type ImageContent,
	InMemoryCredentialStore,
	type Model,
	type ModelThinkingLevel,
	type OAuthCredential,
	type Provider,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionVirtualModel,
	ModelRouteReason,
} from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";

const catalogHost = "api.business.githubcopilot.test";
const token = `tid=fake;proxy-ep=${catalogHost.replace("api.", "proxy.")};`;
const other = "gpt-6-luna";
const routed = "gpt-6.1-sol";
const unreachable = "mai-code-2-flash";
const claude = "claude-sonnet-4.6";
const day = 24 * 60 * 60 * 1_000;

type Frame = { model: string; input: { type?: string; encrypted_content?: string }[] };
type Handler = (event: unknown, ctx: unknown) => unknown;

function fakeCredential(overrides?: Partial<OAuthCredential>): OAuthCredential {
	return {
		type: "oauth",
		access: token,
		refresh: "fake-github-token",
		expires: Date.now() + 7 * day,
		availableModelIds: [other, routed, unreachable, claude],
		chatCompletionsModelIds: [claude],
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

function load() {
	const providers: Provider[] = [];
	const virtualModels: ExtensionVirtualModel[] = [];
	const handlers: { event: string; handler: Handler }[] = [];
	const pi = {
		registerProvider: (provider: Provider) => providers.push(provider),
		registerVirtualModel: (model: ExtensionVirtualModel) => virtualModels.push(model),
		on: (event: string, handler: Handler) => handlers.push({ event, handler }),
	};
	extension(pi as unknown as ExtensionAPI);
	return { providers, virtualModels, handlers };
}

type RouteOptions = {
	reason?: ModelRouteReason;
	thinkingLevel?: ModelThinkingLevel;
	previous?: Model<Api>;
	signal?: AbortSignal;
};

async function harness(t: TestContext, { credential = fakeCredential() } = {}) {
	const { providers, virtualModels, handlers } = load();
	const [provider] = providers;
	const [fusion] = virtualModels;
	assert.ok(provider && fusion);
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider(provider);
	await credentials.modify(provider.id, async () => credential);

	const routing: { headers: Headers; body: unknown }[] = [];
	const answers: (() => Response | Promise<Response>)[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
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
	});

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

	const contextOf = (sessionId: string) =>
		({
			sessionManager: { getSessionId: () => sessionId },
			modelRegistry: {
				async getApiKeyAndHeaders(model: Model<Api>) {
					const resolution = await models.getAuth(model);
					if (!resolution) return { ok: false, error: `No API key found for "${model.provider}"` };
					const { apiKey, headers, baseUrl } = resolution.auth;
					return { ok: true, apiKey, headers, baseUrl };
				},
			},
		}) as unknown as ExtensionContext;
	const selected: Model<Api> = {
		id: fusion.id,
		name: fusion.name,
		api: "pi-virtual",
		provider: fusion.provider,
		baseUrl: "",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: fusion.contextWindow ?? 0,
		maxTokens: fusion.maxTokens ?? 0,
	};
	const route = async (context: Context, sessionId: string, options: RouteOptions = {}) =>
		fusion.route(
			{
				model: selected,
				thinkingLevel: options.thinkingLevel ?? "medium",
				reason: options.reason ?? "user",
				previous: options.previous && { model: options.previous },
				messages: context.messages,
				signal: options.signal,
			},
			contextOf(sessionId),
		);
	const catalogModel = (modelId: string) => {
		const model = models.getModel(provider.id, modelId);
		assert.ok(model, `No catalog model ${modelId}`);
		return model;
	};
	const send = (modelId: string, context: Context, sessionId?: string, signal = AbortSignal.timeout(5_000)) =>
		models.completeSimple(catalogModel(modelId), context, { sessionId, signal });
	const ask = async (context: Context, sessionId: string, options: RouteOptions = {}) => {
		const { model } = await route(context, sessionId, options);
		return send(model.id, context, sessionId, options.signal);
	};
	const emit = (name: string, event: unknown, sessionId: string) => {
		for (const { handler } of handlers.filter(({ event }) => event === name)) {
			handler(event, contextOf(sessionId));
		}
	};
	const compact = (sessionId: string) => emit("session_compact", { type: "session_compact" }, sessionId);
	const select = (model: Model<Api>, sessionId: string) =>
		emit("model_select", { type: "model_select", model, previousModel: undefined, source: "set" }, sessionId);
	const runs = () => sockets.map(({ headers, frames }) => [frames[0]?.model, headers.get("Copilot-Session-Token")]);
	return {
		provider,
		fusion,
		handlers,
		selected,
		models,
		route,
		send,
		ask,
		compact,
		select,
		catalogModel,
		routing,
		answers,
		sockets,
		runs,
	};
}

const userAsks = (text: string): Context => ({ messages: [{ role: "user", content: text, timestamp: 0 }] });

const stopped = (reply: AssistantMessage) =>
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");

const cannotReach = /Copilot Fusion picked mai-code-2-flash, which this provider cannot reach/;

test("the extension registers the provider, a fusion virtual model and two handlers, and the provider lists no fusion", async (t) => {
	const { providers, virtualModels, handlers } = load();
	assert.equal(providers.length, 1);
	assert.equal(providers[0].id, "github-copilot-compat");
	assert.equal(virtualModels.length, 1);
	const [fusion] = virtualModels;
	assert.equal(fusion.provider, "github-copilot-compat");
	assert.equal(fusion.id, "fusion");
	assert.equal(fusion.name, "Copilot Fusion (Standard)");
	assert.deepEqual(fusion.thinkingLevels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	const webSocket = providers[0].getModels().filter(({ id }) => id.endsWith("-ws"));
	assert.ok(webSocket.length > 1);
	assert.equal(fusion.contextWindow, Math.min(...webSocket.map(({ contextWindow }) => contextWindow)));
	assert.equal(fusion.maxTokens, Math.min(...webSocket.map(({ maxTokens }) => maxTokens)));
	assert.deepEqual(handlers.map(({ event }) => event).sort(), ["model_select", "session_compact"]);

	const { models, provider } = await harness(t);
	await models.refresh({ allowNetwork: false });
	assert.ok(provider.getModels().length > 0);
	assert.equal(
		provider.getModels().find(({ id }) => id === "fusion"),
		undefined,
	);
	const available = (await models.getAvailable(provider.id)).map(({ id }) => id);
	assert.ok(available.includes(`${routed}-ws`));
	assert.equal(available.includes("fusion"), false);
});

test("a user request routes through /auto and the session's request runs on the routed model with the session token", async (t) => {
	const { route, send, routing, answers, sockets, provider } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	const context = userAsks("Fix the race in the three services");
	const chosen = await route(context, "session", { thinkingLevel: "xhigh" });
	assert.deepEqual(Object.keys(chosen).sort(), ["model", "thinkingLevel"]);
	assert.equal(chosen.model.provider, provider.id);
	assert.equal(chosen.model.id, `${routed}-ws`);
	assert.equal(chosen.thinkingLevel, "xhigh");

	assert.equal(routing.length, 1);
	assert.deepEqual(routing[0].body, { prompt: "Fix the race in the three services", tier: "balance", fusion: true });
	const { headers } = routing[0];
	assert.equal(headers.get("Authorization"), `Bearer ${token}`);
	assert.equal(headers.get("Content-Type"), "application/json");
	assert.equal(headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assert.equal(headers.get("Copilot-Integration-Id"), "vscode-chat");
	assert.ok(headers.has("Editor-Version"));

	const reply = await send(chosen.model.id, context, "session");
	stopped(reply);
	assert.equal(sockets.length, 1);
	assert.equal(sockets[0].headers.get("Copilot-Session-Token"), "fake-session-token");
	assert.equal(sockets[0].headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assert.equal(sockets[0].frames[0].model, routed);
	assert.equal(reply.provider, provider.id);
	assert.equal(reply.model, `${routed}-ws`);
});

test("a request with another session ID, with none, or for another model carries no token at 2025-05-01", async (t) => {
	const { ask, send, routing, answers, sockets } = await harness(t);
	stopped(await send(`${routed}-ws`, userAsks("Hello"), "session"));
	answers.push(() => selection(routed, "fake-session-token"));
	stopped(await ask(userAsks("Hello"), "session"));
	stopped(await send(`${routed}-ws`, userAsks("Summarize"), "summary"));
	stopped(await send(`${routed}-ws`, userAsks("Summarize")));
	stopped(await send(`${other}-ws`, userAsks("Hello"), "session"));
	assert.equal(routing.length, 1);
	assert.deepEqual(
		sockets.map(({ headers }) => [headers.get("Copilot-Session-Token"), headers.get("X-GitHub-Api-Version")]),
		[
			[null, "2025-05-01"],
			["fake-session-token", "2026-09-21"],
			[null, "2025-05-01"],
			[null, "2025-05-01"],
			[null, "2025-05-01"],
		],
	);
});

test("a session routes once, concurrent first requests share the call, and an expired token routes again", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { ask, routing, answers, sockets } = await harness(t);
	answers.push(() => selection(routed, "first-token"));
	await ask(userAsks("First"), "one");
	await ask(userAsks("Second"), "one", { reason: "continuation" });
	await ask(userAsks("Third"), "one", { reason: "retry" });
	assert.equal(routing.length, 1);
	assert.deepEqual(
		sockets.map(({ headers }) => headers.get("Copilot-Session-Token")),
		["first-token", "first-token", "first-token"],
	);

	answers.push(() => selection(routed, "concurrent-token"));
	const replies = await Promise.all([ask(userAsks("A"), "two"), ask(userAsks("B"), "two")]);
	replies.forEach(stopped);
	assert.equal(routing.length, 2);

	t.mock.timers.tick(day);
	answers.push(() => selection(routed, "renewed-token"));
	await ask(userAsks("Fourth"), "one");
	assert.equal(routing.length, 3);
	assert.equal(sockets.at(-1)?.headers.get("Copilot-Session-Token"), "renewed-token");
});

test("a model the provider cannot reach fails the route with an error that names it, and the next request routes again", async (t) => {
	const { route, ask, routing, answers, sockets } = await harness(t);
	answers.push(() => selection(unreachable, "unusable-token"));
	await assert.rejects(route(userAsks("hi"), "session"), (error: Error) => {
		assert.match(error.message, cannotReach);
		assert.match(error.message, /Pick another model/);
		return true;
	});
	assert.equal(sockets.length, 0);

	answers.push(() => selection(routed, "fake-session-token"));
	const reply = await ask(userAsks("Fix the race in the three services"), "session");
	stopped(reply);
	assert.equal(routing.length, 2);
	assert.equal(reply.model, `${routed}-ws`);
	assert.equal(sockets[0].headers.get("Copilot-Session-Token"), "fake-session-token");
});

for (const [description, answer] of [
	["a 403", () => new Response("private fake denial", { status: 403 })],
	["a malformed body", () => Response.json({ selected_model: { id: routed }, session_token: 7, expires_at: "soon" })],
] as const) {
	test(`routing that fails with ${description} fails the route and the next request routes again`, async (t) => {
		const { route, ask, routing, answers, sockets } = await harness(t);
		answers.push(answer);
		await assert.rejects(route(userAsks("Hello"), "session"), (error: Error) => {
			assert.match(error.message, /Fusion routing/);
			assert.doesNotMatch(error.message, /private fake denial/);
			return true;
		});
		assert.equal(sockets.length, 0);

		answers.push(() => selection(routed, "fake-session-token"));
		stopped(await ask(userAsks("Hello"), "session"));
		assert.equal(routing.length, 2);
		assert.equal(sockets.length, 1);
	});
}

test("a login with no WebSocket model fails the route with an error that says so, with no routing call", async (t) => {
	const { route, routing } = await harness(t, { credential: fakeCredential({ webSocketModelIds: [] }) });
	await assert.rejects(route(userAsks("Hello"), "session"), /Copilot Fusion needs a Copilot WebSocket model/);
	assert.equal(routing.length, 0);
});

test("the second request of a session sends back the first reply's reasoning", async (t) => {
	const { ask, answers, sockets } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	const context = userAsks("Hello");
	const reply = await ask(context, "session");
	context.messages.push(reply, { role: "user", content: "Again", timestamp: 1 });
	await ask(context, "session");
	const replayed = sockets[1].frames[0].input.filter(({ type }) => type === "reasoning");
	assert.deepEqual(
		replayed.map(({ encrypted_content }) => encrypted_content),
		["fake-encrypted-1"],
	);
});

test("the routing prompt is the last user message's text, capped at 2,000 characters, with has_image", async (t) => {
	const { route, routing, answers } = await harness(t);
	const long = `${"a".repeat(1_999)}😀${"b".repeat(100)}`;
	const image: ImageContent = { type: "image", data: "AAAA", mimeType: "image/png" };
	answers.push(() => selection(routed, "fake-session-token"));
	await route(
		{
			messages: [
				{ role: "user", content: "Earlier", timestamp: 0 },
				{ role: "user", content: [{ type: "text", text: long }, image], timestamp: 1 },
			],
		},
		"one",
	);
	assert.deepEqual(routing[0].body, {
		prompt: `${"a".repeat(1_999)}😀`,
		tier: "balance",
		fusion: true,
		has_image: true,
	});

	answers.push(() => selection(routed, "fake-session-token"));
	await route(
		{
			messages: [
				{ role: "user", content: [{ type: "text", text: "Look" }, image], timestamp: 0 },
				{ role: "user", content: "Short", timestamp: 1 },
			],
		},
		"two",
	);
	assert.deepEqual(routing[1].body, { prompt: "Short", tier: "balance", fusion: true });
});

test("a direct request with a live route returns the route's model with no routing call", async (t) => {
	const { route, ask, send, routing, answers, catalogModel, runs } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	const summary = userAsks("<conversation>\n[User]: Hello");
	const chosen = await route(summary, "session", {
		reason: "direct",
		thinkingLevel: "high",
		previous: catalogModel(`${other}-ws`),
	});
	assert.deepEqual(Object.keys(chosen).sort(), ["model", "thinkingLevel"]);
	assert.equal(chosen.model.id, `${routed}-ws`);
	assert.equal(chosen.thinkingLevel, "high");
	stopped(await send(chosen.model.id, summary, "summary"));
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[routed, "fake-session-token"],
		[routed, null],
	]);
});

test("a direct request with no live route returns the previous model with no routing call", async (t) => {
	const { route, routing, catalogModel } = await harness(t);
	const chosen = await route(userAsks("Summarize"), "session", {
		reason: "direct",
		thinkingLevel: "low",
		previous: catalogModel(claude),
	});
	assert.deepEqual(Object.keys(chosen).sort(), ["model", "thinkingLevel"]);
	assert.equal(chosen.model.id, claude);
	assert.equal(chosen.thinkingLevel, "low");
	assert.equal(routing.length, 0);
});

test("a route whose token expired is not live: a direct request returns the previous model and the token is not sent", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { route, ask, send, routing, answers, runs, catalogModel } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	t.mock.timers.tick(day);
	const chosen = await route(userAsks("Summarize"), "session", {
		reason: "direct",
		previous: catalogModel(`${other}-ws`),
	});
	assert.equal(chosen.model.id, `${other}-ws`);
	stopped(await send(`${routed}-ws`, userAsks("Hello"), "session"));
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[routed, "fake-session-token"],
		[routed, null],
	]);
});

test("a direct request with no live route and no previous model routes through /auto", async (t) => {
	const { route, send, routing, answers, runs } = await harness(t);
	answers.push(() => selection(routed, "fake-session-token"));
	const chosen = await route(userAsks("Summarize"), "session", { reason: "direct" });
	assert.equal(chosen.model.id, `${routed}-ws`);
	assert.deepEqual(
		routing.map(({ body }) => body),
		[{ prompt: "Summarize", tier: "balance", fusion: true }],
	);
	stopped(await send(chosen.model.id, userAsks("Hello"), "session"));
	assert.deepEqual(runs(), [[routed, "fake-session-token"]]);
});

test("a compaction's summaries run on the session's model with no routing call, and the next request routes again", async (t) => {
	const { route, ask, send, compact, routing, answers, runs, catalogModel } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	const history = await route(userAsks("Hello"), "session", { reason: "direct", previous: catalogModel(`${other}-ws`) });
	stopped(await send(history.model.id, userAsks("<conversation>\n[User]: Hello"), "summary-1"));
	stopped(await send(history.model.id, userAsks("# Conversation\n[User]: Hello"), "summary-2"));
	compact("session");
	const afterCompaction = await route(userAsks("Hello"), "session", { reason: "direct", previous: catalogModel(claude) });
	assert.equal(afterCompaction.model.id, `${other}-ws`);
	answers.push(() => selection(routed, "second-token"));
	stopped(await ask(userAsks("Now fix the race"), "session"));

	assert.equal(routing.length, 2);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[other, null],
		[other, null],
		[routed, "second-token"],
	]);
});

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
	const { route, ask, compact, routing, answers, runs, sockets } = await harness(t);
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
	await assert.rejects(route(userAsks("Hello"), "fresh"), cannotReach);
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
	const { route, ask, compact, routing, answers, sockets } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	t.mock.timers.tick(day);
	answers.push(() => selection(unreachable, "unusable-token"));
	await assert.rejects(route(userAsks("Harder"), "session"), cannotReach);
	assert.equal(routing.length, 2);
	assert.equal(sockets.length, 1);
});

test("a request aborted during the routing call after a compaction fails the route and the next one routes again", async (t) => {
	const { route, ask, compact, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	compact("session");
	const controller = new AbortController();
	answers.push(() => {
		controller.abort();
		return new Promise<never>(() => {});
	});
	await assert.rejects(route(userAsks("Harder"), "session", { signal: controller.signal }), { name: "AbortError" });

	answers.push(() => selection(routed, "second-token"));
	stopped(await ask(userAsks("Harder"), "session"));
	assert.equal(routing.length, 3);
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[routed, "second-token"],
	]);
});

test("selecting another model ends the session's route, and selecting fusion again routes again", async (t) => {
	const { ask, send, select, routing, answers, runs, catalogModel, selected } = await harness(t);
	answers.push(() => selection(routed, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));
	answers.push(() => selection(routed, "other-session-token"));
	stopped(await ask(userAsks("Hello"), "other"));

	select(catalogModel(`${routed}-ws`), "session");
	stopped(await send(`${routed}-ws`, userAsks("By hand"), "session"));
	stopped(await send(`${routed}-ws`, userAsks("Still routed"), "other"));
	select(selected, "session");
	answers.push(() => selection(routed, "second-token"));
	stopped(await ask(userAsks("Back"), "session"));

	assert.equal(routing.length, 3);
	assert.deepEqual(runs(), [
		[routed, "first-token"],
		[routed, "other-session-token"],
		[routed, null],
		[routed, "other-session-token"],
		[routed, "second-token"],
	]);
});

test("selecting fusion again keeps the session's route", async (t) => {
	const { ask, select, routing, answers, runs, selected } = await harness(t);
	answers.push(() => selection(routed, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));
	select(selected, "session");
	stopped(await ask(userAsks("Again"), "session"));
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[routed, "first-token"],
		[routed, "first-token"],
	]);
});

test("selecting another model while the routing call runs keeps its result from becoming the session's route", async (t) => {
	const { ask, select, routing, answers, runs, catalogModel, selected } = await harness(t);
	const called = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<Response>();
	answers.push(() => {
		called.resolve();
		return answer.promise;
	});
	const first = ask(userAsks("Hello"), "session");
	await called.promise;
	select(catalogModel(claude), "session");
	answer.resolve(selection(routed, "first-token"));
	stopped(await first);

	select(selected, "session");
	answers.push(() => selection(routed, "second-token"));
	stopped(await ask(userAsks("Back"), "session"));
	assert.equal(routing.length, 2);
	assert.deepEqual(runs(), [
		[routed, null],
		[routed, "second-token"],
	]);
});
