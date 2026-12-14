import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionVirtualModel,
	ModelRuntime,
	type ModelRoute,
	type ModelRouteReason,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import extension, { createCopilotCompatProvider } from "./index.ts";
import { closeCopilotWebSocketSessions } from "./websocket.ts";

// The identity every request to Copilot carries, spelled out so that a change to it fails here.
function assertCopilotIdentity(headers: Headers) {
	assert.deepEqual(
		["User-Agent", "Editor-Version", "Editor-Plugin-Version", "Copilot-Integration-Id"].map((name) => headers.get(name)),
		["GitHubCopilotChat/0.35.0", "vscode/1.107.0", "copilot-chat/0.35.0", "vscode-chat"],
	);
}


const catalogHost = "api.business.githubcopilot.test";
const token = `tid=fake;proxy-ep=${catalogHost.replace("api.", "proxy.")};`;
const other = "gpt-6-luna";
const routed = "gpt-6.1-sol";
const unreachable = "mai-code-2-flash";
const claude = "claude-sonnet-4.6";
const opus = "claude-opus-5.5";
const sonnet = "claude-sonnet-5.5";
const day = 24 * 60 * 60 * 1_000;

type Frame = {
	model: string;
	input: { type?: string; encrypted_content?: string }[];
	prompt_cache_key?: string;
	prompt_cache_retention?: string;
};
type Handler = (event: unknown, ctx: unknown) => unknown;

function fakeCredential(overrides?: Partial<OAuthCredential>): OAuthCredential {
	return {
		type: "oauth",
		access: token,
		refresh: "fake-github-token",
		expires: Date.now() + 7 * day,
		availableModelIds: [other, routed, unreachable, claude, opus],
		chatCompletionsModelIds: [claude, opus, unreachable],
		webSocketModelIds: [other, routed],
		...overrides,
	};
}

function selection(modelId: string, sessionToken: string, expiresAt = Date.now() + day, model: object = {}) {
	return Response.json({
		selected_model: { id: modelId, ...model },
		session_token: sessionToken,
		expires_at: expiresAt / 1_000,
		selection_reason: "fake",
	});
}

function load(settings: Record<string, unknown> = {}) {
	const providers: Provider[] = [];
	const virtualModels: ExtensionVirtualModel[] = [];
	const handlers: { event: string; handler: Handler }[] = [];
	let reroute: Handler | undefined;
	const pi = {
		registerFlag() {},
		registerCommand(name: string, command: { handler: Handler }) {
			if (name === "copilot-reroute") reroute = command.handler;
		},
		getFlag: () => false,
		registerProvider: (provider: Provider) => providers.push(provider),
		registerVirtualModel: (model: ExtensionVirtualModel) => virtualModels.push(model),
		on: (event: string, handler: Handler) => handlers.push({ event, handler }),
		getSettings: () => structuredClone(settings),
	};
	extension(pi as unknown as ExtensionAPI);
	assert.ok(reroute);
	return { providers, virtualModels, handlers, reroute };
}

type RouteOptions = {
	reason?: ModelRouteReason;
	thinkingLevel?: ModelThinkingLevel;
	previous?: Model<Api>;
	signal?: AbortSignal;
};

async function harness(
	t: TestContext,
	{ credential = fakeCredential(), effort = "fusion", settings = {} as Record<string, unknown> } = {},
) {
	const { providers, virtualModels, handlers, reroute } = load(settings);
	const [provider] = providers;
	const fusion = virtualModels.find(({ id }) => id === effort);
	assert.ok(provider && fusion);
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider(provider);
	await credentials.modify(provider.id, async () => credential);

	const routing: { headers: Headers; body: unknown }[] = [];
	const answers: (() => Response | Promise<Response>)[] = [];
	const requests: { model: unknown; headers: Headers; effort?: unknown }[] = [];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		assert.equal(request.method, "POST");
		if (request.url === `https://${catalogHost}/chat/completions`) {
			const body: { model?: unknown; reasoning_effort?: unknown } = await request.json();
			requests.push({ model: body.model, headers: request.headers, effort: body.reasoning_effort });
			const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			});
		}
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

	// One entry per request, with the handshake headers of the socket that carried it. A session reuses its socket.
	const sockets: { headers: Headers; frames: Frame[] }[] = [];
	let replies = 0;
	class FixtureSocket extends EventTarget {
		private readonly headers: Headers;

		constructor(url: string | URL, options: { headers: HeadersInit }) {
			super();
			assert.equal(String(url), `wss://${catalogHost}/responses`);
			this.headers = new Headers(options.headers);
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			const parsed: Frame = JSON.parse(frame);
			requests.push({ model: parsed.model, headers: this.headers });
			sockets.push({ headers: this.headers, frames: [parsed] });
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
	t.after(() => {
		closeCopilotWebSocketSessions();
		Object.defineProperty(globalThis, "WebSocket", { value: nativeSocket });
	});

	const contextOf = (sessionId: string, model?: Model<Api>, thinkingLevel?: ModelThinkingLevel) =>
		({
			model,
			thinkingLevel,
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
	const routeWith = (virtual: ExtensionVirtualModel, model: Model<Api>) => async (
		context: Context,
		sessionId: string,
		options: RouteOptions = {},
	) =>
		virtual.route(
			{
				model,
				thinkingLevel: options.thinkingLevel ?? "medium",
				reason: options.reason ?? "user",
				previous: options.previous && { model: options.previous },
				messages: context.messages,
				signal: options.signal,
			},
			contextOf(sessionId, model, options.thinkingLevel ?? "medium"),
		);
	const route = routeWith(fusion, selected);
	// The other effort's virtual model, as Pi would select and route it in the same session.
	const otherEffort = virtualModels.find(({ id }) => id !== effort);
	assert.ok(otherEffort);
	const otherSelected: Model<Api> = { ...selected, id: otherEffort.id, name: otherEffort.name };
	const routeOther = routeWith(otherEffort, otherSelected);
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
	const runs = () => requests.map(({ model, headers }) => [model, headers.get("Copilot-Session-Token")]);
	return {
		provider,
		fusion,
		handlers,
		selected,
		otherSelected,
		routeOther,
		reroute: (sessionId: string) => reroute("", { ...contextOf(sessionId, selected), isIdle: () => true, ui: { notify() {} } }),
		credentials,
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
		requests,
		runs,
	};
}

const userAsks = (text: string): Context => ({ messages: [{ role: "user", content: text, timestamp: 0 }] });

const stopped = (reply: AssistantMessage) =>
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");

const cannotReach = /Copilot Fusion picked mai-code-2-flash, which this provider cannot reach/;

test("the extension registers the Fusion virtual models and their handlers outside the provider's model list", async (t) => {
	const { providers, virtualModels, handlers } = load();
	assert.equal(providers.length, 1);
	assert.equal(providers[0].id, "github-copilot-compat");
	assert.deepEqual(
		virtualModels.map(({ id, name }) => [id, name]),
		[
			["fusion", "Copilot Fusion (Standard)"],
			["fusion-high", "Copilot Fusion (High)"],
			["fusion-long", "Copilot Fusion (Standard) (long context)"],
			["fusion-high-long", "Copilot Fusion (High) (long context)"],
		],
	);
	const [fusion, high] = virtualModels;
	assert.deepEqual(high.thinkingLevels, fusion.thinkingLevels);
	assert.equal(high.contextWindow, fusion.contextWindow);
	assert.equal(high.maxTokens, fusion.maxTokens);
	assert.equal(fusion.provider, "github-copilot-compat");
	assert.equal(fusion.id, "fusion");
	assert.equal(fusion.name, "Copilot Fusion (Standard)");
	assert.deepEqual(fusion.thinkingLevels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	const webSocket = providers[0].getModels().filter(({ id }) => id.endsWith("-ws"));
	assert.ok(webSocket.length > 1);
	assert.equal(fusion.contextWindow, Math.min(...webSocket.map(({ contextWindow }) => contextWindow)));
	assert.equal(fusion.maxTokens, Math.min(...webSocket.map(({ maxTokens }) => maxTokens)));
	assert.deepEqual(handlers.map(({ event }) => event).sort(), [
		"after_provider_response",
		"agent_settled",
		"message_end",
		"model_select",
		"provider_stream_event",
		"session_compact",
		"session_start",
		"session_tree",
		"thinking_level_select",
		"turn_end",
	]);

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
	assert.deepEqual(Object.keys(chosen).sort(), ["canWarmCache", "model", "thinkingLevel"]);
	assert.equal(chosen.model.provider, provider.id);
	assert.equal(chosen.model.id, `${routed}-ws`);
	assert.equal(chosen.thinkingLevel, "xhigh");

	assert.equal(routing.length, 1);
	assert.deepEqual(routing[0].body, { prompt: "Fix the race in the three services", tier: "balance", fusion: true });
	const { headers } = routing[0];
	assert.equal(headers.get("Authorization"), `Bearer ${token}`);
	assert.equal(headers.get("Content-Type"), "application/json");
	assert.equal(headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assertCopilotIdentity(headers);

	const reply = await send(chosen.model.id, context, "session");
	stopped(reply);
	assert.equal(sockets.length, 1);
	assertCopilotIdentity(sockets[0].headers);
	assert.equal(sockets[0].headers.get("Copilot-Session-Token"), "fake-session-token");
	assert.equal(sockets[0].headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assert.equal(sockets[0].frames[0].model, routed);
	assert.equal(reply.provider, provider.id);
	assert.equal(reply.model, `${routed}-ws`);
});

for (const [id, retention] of [
	["mai-code-2", undefined],
	["mai-code-2-flash", undefined],
	["mai-code-1.1-flash", "24h"],
	["gpt-6-luna", "24h"],
] as const) {
	test(`long cache retention on ${id}-ws keeps the session key directly and through Fusion`, async (t) => {
		const credential = fakeCredential({ availableModelIds: [id], webSocketModelIds: [id], chatCompletionsModelIds: [] });
		const { models, catalogModel, route, answers, sockets, runs } = await harness(t, { credential });
		const context = userAsks("Hello");
		const env = { PI_CACHE_RETENTION: "long" };
		stopped(await models.completeSimple(catalogModel(`${id}-ws`), context, { sessionId: "direct", env }));
		answers.push(() => selection(id, "fusion-token"));
		const { model } = await route(context, "routed");
		stopped(await models.completeSimple(model, context, { sessionId: "routed", env }));

		assert.deepEqual(runs(), [[id, null], [id, "fusion-token"]]);
		assert.deepEqual(
			sockets.map(({ frames: [frame] }) => [frame.prompt_cache_key, frame.prompt_cache_retention]),
			[["direct", retention], ["routed", retention]],
		);
	});
}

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

test("a session routes again five minutes before its token expires, and the old token stays live until it expires", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const { ask, route, send, routing, answers, runs } = await harness(t);
	const minute = 60 * 1_000;
	answers.push(() => selection(routed, "first-token"));
	stopped(await ask(userAsks("First"), "session"));

	t.mock.timers.tick(day - 5 * minute - 1);
	stopped(await ask(userAsks("Second"), "session", { reason: "continuation" }));
	assert.equal(routing.length, 1);

	t.mock.timers.tick(1);
	const direct = await route(userAsks("Summarize"), "session", { reason: "direct" });
	assert.equal(direct.model.id, `${routed}-ws`);
	stopped(await send(direct.model.id, userAsks("Summarize"), "session"));
	assert.equal(routing.length, 1);

	answers.push(() => selection(routed, "renewed-token"));
	stopped(await ask(userAsks("Third"), "session", { reason: "continuation" }));
	assert.equal(routing.length, 2);
	assert.deepEqual(runs(), [
		[routed, "first-token"],
		[routed, "first-token"],
		[routed, "first-token"],
		[routed, "renewed-token"],
	]);
});

function cacheCheck(result: ModelRoute) {
	assert.ok("canWarmCache" in result && typeof result.canWarmCache === "function", "Missing canWarmCache");
	return result.canWarmCache;
}

for (const [effort, target] of [["fusion", claude], ["fusion-high", routed]]) {
	test(`${effort} only confirms the current route for cache warming until renewal`, async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const { answers, route, routing, compact, reroute, select, otherSelected } = await harness(t, { effort });
		const choose = async () => {
			answers.push(() => selection(target, "same-token"));
			return cacheCheck(await route(userAsks("Choose"), "session"));
		};
		const first = await choose();
		assert.equal(first(), true);
		t.mock.timers.tick(day - 5 * 60_000 - 1);
		assert.equal(first(), true);
		t.mock.timers.tick(1);
		assert.equal(first(), false);
		assert.equal(routing.length, 1);

		const renewed = await choose();
		assert.equal(first(), false);
		assert.equal(renewed(), true);
		compact("session");
		assert.equal(renewed(), false);
		const replacement = await choose();
		assert.equal(renewed(), false);
		assert.equal(replacement(), true);
		await reroute("session");
		assert.equal(replacement(), false);
		assert.equal(routing.length, 3);
		const reselected = await choose();
		assert.equal(replacement(), false);
		assert.equal(reselected(), true);
		select(otherSelected, "session");
		assert.equal(reselected(), false);
		assert.equal(routing.length, 4);
	});
}

test("a cache check accepts renewed access only for the same origin, model and effort", async (t) => {
	const levels = { [opus]: ["low", "high"] };
	const { route, answers, credentials, models, routing } = await harness(t, {
		credential: fakeCredential({ reasoningEffortLevels: levels }),
	});
	answers.push(() => selection(opus, "session-token"));
	const target = await route(userAsks("Choose"), "session", { thinkingLevel: "low" });
	const check = cacheCheck(target);
	const renew = async (overrides: Partial<OAuthCredential>) => {
		await credentials.modify(target.model.provider, async () => fakeCredential({ reasoningEffortLevels: levels, ...overrides }));
		await models.getAuth(target.model);
		return check();
	};
	assert.equal(await renew({ access: `${token}renewed` }), true);
	assert.equal(await renew({ access: "tid=fake;proxy-ep=proxy.other.githubcopilot.test;" }), false);
	assert.equal(await renew({ chatCompletionsModelIds: [claude] }), false);
	assert.equal(await renew({ reasoningEffortLevels: { [opus]: ["high"] } }), false);
	assert.equal(routing.length, 1);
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

test("a login with no model Fusion can reach fails the route with an error that says so, with no routing call", async (t) => {
	const credential = fakeCredential({ webSocketModelIds: [], chatCompletionsModelIds: [unreachable] });
	const { route, routing } = await harness(t, { credential });
	await assert.rejects(route(userAsks("Hello"), "session"), /Copilot Fusion needs a Copilot model this provider can reach/);
	assert.equal(routing.length, 0);
});

test("a login with Chat Completions models only routes to one of them", async (t) => {
	const { ask, routing, answers, runs } = await harness(t, { credential: fakeCredential({ webSocketModelIds: [] }) });
	answers.push(() => selection(claude, "fake-session-token"));
	const reply = await ask(userAsks("Hello"), "session");
	stopped(reply);
	assert.equal(reply.model, claude);
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [[claude, "fake-session-token"]]);
});

const reachability: [row: string, credential: Partial<OAuthCredential>, pick: string, entry: string | undefined][] = [
	["lists ws:/responses", {}, routed, `${routed}-ws`],
	["lists ws:/responses and /chat/completions", { chatCompletionsModelIds: [claude, routed] }, routed, `${routed}-ws`],
	["lists /chat/completions and no /responses", {}, claude, claude],
	["lists /chat/completions and /responses but no ws:/responses", {}, unreachable, undefined],
	["lists neither /chat/completions nor ws:/responses", { chatCompletionsModelIds: [claude, unreachable] }, opus, undefined],
];

for (const [row, overrides, pick, entry] of reachability) {
	test(`a pick that ${row} runs on ${entry ?? "nothing"}`, async (t) => {
		const { route, send, routing, answers, runs } = await harness(t, { credential: fakeCredential(overrides) });
		answers.push(() => selection(pick, "fake-session-token"));
		if (entry === undefined) {
			const message = new RegExp(`Copilot Fusion picked ${pick}, which this provider cannot reach`);
			await assert.rejects(route(userAsks("Hello"), "session"), message);
			assert.deepEqual(runs(), []);
			return;
		}
		const chosen = await route(userAsks("Hello"), "session");
		assert.equal(chosen.model.id, entry);
		stopped(await send(chosen.model.id, userAsks("Hello"), "session"));
		assert.equal(routing.length, 1);
		assert.deepEqual(runs(), [[pick, "fake-session-token"]]);
	});
}

const fromAuto: [row: string, credential: Partial<OAuthCredential>, pick: string, model: object, entry: string | undefined][] = [
	["lists ws:/responses", { webSocketModelIds: [routed] }, other, { supported_endpoints: ["/responses", "ws:/responses"] }, `${other}-ws`],
	["lists /chat/completions only", { chatCompletionsModelIds: [opus] }, claude, { supported_endpoints: ["/chat/completions"] }, claude],
	["lists /chat/completions and /responses", {}, unreachable, { supported_endpoints: ["/chat/completions", "/responses"] }, undefined],
	[
		"lists ws:/responses but takes no tool calls",
		{ webSocketModelIds: [routed] },
		other,
		{ supported_endpoints: ["ws:/responses"], capabilities: { supports: { tool_calls: false } } },
		undefined,
	],
	["sends no endpoints", { webSocketModelIds: [routed] }, other, {}, undefined],
];

for (const [row, overrides, pick, model, entry] of fromAuto) {
	test(`a pick the login's catalog does not list, whose model from /auto ${row}, runs on ${entry ?? "nothing"}`, async (t) => {
		const { route, send, answers, runs } = await harness(t, { credential: fakeCredential(overrides) });
		answers.push(() => selection(pick, "fake-session-token", Date.now() + day, model));
		if (entry === undefined) {
			await assert.rejects(route(userAsks("Hello"), "session"), new RegExp(`Copilot Fusion picked ${pick}`));
			return;
		}
		const chosen = await route(userAsks("Hello"), "session");
		assert.equal(chosen.model.id, entry);
		stopped(await send(chosen.model.id, userAsks("Hello"), "session"));
		const direct = await route(userAsks("Summarize"), "session", { reason: "direct" });
		assert.equal(direct.model.id, entry);
		assert.deepEqual(runs(), [[pick, "fake-session-token"]]);
	});
}

test("a Chat Completions pick with a -long entry runs on its plain entry", async (t) => {
	const credential = fakeCredential({ contextWindows: { [claude]: { full: 872_000, recommended: 200_000 } } });
	const { route, models, answers } = await harness(t, { credential });
	await models.refresh({ allowNetwork: false });
	answers.push(() => selection(claude, "fake-session-token"));
	const chosen = await route(userAsks("Hello"), "session");
	assert.equal(chosen.model.id, claude);
	assert.equal(chosen.model.contextWindow, 200_000);
});

test("fusion-long uses the long chat entry's saved level within the levels Copilot declares", async (t) => {
	const credential = fakeCredential({
		availableModelIds: [other, routed, sonnet],
		chatCompletionsModelIds: [sonnet],
		contextWindows: { [sonnet]: { full: 872_000, recommended: 200_000 } },
		reasoningEffortLevels: { [sonnet]: ["low", "high"] },
	});
	const settings = { modelThinkingLevels: { [`github-copilot-compat/${sonnet}-long`]: "medium" } };
	const { route, models, credentials, catalogModel, answers, routing, runs, requests } = await harness(t, {
		effort: "fusion-long", credential, settings,
	});
	await models.refresh({ allowNetwork: false });
	answers.push(() => selection(sonnet, "chat-token"));
	const context = userAsks("Hello");
	const chosen = await route(context, "session", { thinkingLevel: "low" });
	assert.equal(chosen.model.id, `${sonnet}-long`);
	assert.equal(chosen.model.contextWindow, 872_000);
	assert.equal(chosen.thinkingLevel, "high");
	const canWarm = cacheCheck(chosen);
	assert.equal(canWarm(), true);
	const direct = await route(context, "session", { reason: "direct", thinkingLevel: "low" });
	assert.equal(direct.model.id, chosen.model.id);
	assert.equal(direct.thinkingLevel, "high");
	const options = { sessionId: "session", reasoning: chosen.thinkingLevel };
	stopped(await models.completeSimple(catalogModel(chosen.model.id), context, options));
	assert.deepEqual(routing.map(({ body }) => body), [{ prompt: "Hello", tier: "balance", fusion: true }]);
	assert.deepEqual(runs(), [[sonnet, "chat-token"]]);
	assert.equal(requests[0].effort, "high");

	await credentials.modify(chosen.model.provider, async () => ({
		...credential, contextWindows: { [sonnet]: { full: 200_000 } },
	}));
	await models.refresh({ allowNetwork: false });
	assert.equal(canWarm(), false);
});

test("fusion-high-long uses the long WebSocket entry when available and the plain one otherwise", async (t) => {
	const credential = fakeCredential(catalogSizes);
	const { route, send, models, answers, routing, runs } = await harness(t, { effort: "fusion-high-long", credential });
	await models.refresh({ allowNetwork: false });
	const context = userAsks("Hello");
	for (const [pick, entry, size] of [[routed, `${routed}-ws-long`, 300_000], [other, `${other}-ws`, 400_000]] as const) {
		answers.push(() => selection(pick, `token-${pick}`));
		const chosen = await route(context, pick);
		assert.equal(chosen.model.id, entry);
		assert.equal(chosen.model.contextWindow, size);
		assert.equal(cacheCheck(chosen)(), true);
		stopped(await send(entry, context, pick));
	}
	assert.deepEqual(routing[0].body, { prompt: "Hello", tier: "intelligence", fusion: true });
	assert.deepEqual(runs(), [[routed, `token-${routed}`], [other, `token-${other}`]]);
});

const levelCases: [declared: string[], [level: ModelThinkingLevel, nearest: ModelThinkingLevel][]][] = [
	[
		["low", "high"],
		[
			["minimal", "low"],
			["medium", "high"],
			["max", "high"],
		],
	],
	[
		["low", "medium", "high", "xhigh", "max"],
		[
			["off", "low"],
			["minimal", "low"],
			["xhigh", "xhigh"],
		],
	],
	[
		["low", "medium", "high"],
		[
			["off", "low"],
			["minimal", "low"],
			["xhigh", "high"],
		],
	],
];

for (const [declared, levels] of levelCases) {
	test(`a Chat Completions route whose model declares ${declared.join(", ")} returns and sends the nearest declared level`, async (t) => {
		const credential = fakeCredential({
			availableModelIds: [other, routed, sonnet],
			chatCompletionsModelIds: [sonnet],
			reasoningEffortLevels: { [sonnet]: declared },
		});
		const { route, models, catalogModel, answers, requests } = await harness(t, { credential });
		for (const [level, nearest] of levels) {
			answers.push(() => selection(sonnet, `token-${level}`));
			const chosen = await route(userAsks("Hello"), level, { thinkingLevel: level });
			assert.equal(chosen.model.id, sonnet);
			assert.equal(chosen.thinkingLevel, nearest);
			// Pi clamps the returned level against its own catalog entry before it sends the request.
			const reasoning = clampThinkingLevel(catalogModel(sonnet), chosen.thinkingLevel);
			const options = { sessionId: level, reasoning: reasoning === "off" ? undefined : reasoning };
			stopped(await models.completeSimple(catalogModel(sonnet), userAsks("Hello"), options));
		}
		assert.deepEqual(
			requests.map(({ effort }) => effort),
			levels.map(([, nearest]) => nearest),
		);
	});
}

test("a route uses the level saved for the routed model, and Fusion's level for a model with none", async (t) => {
	const settings = { modelThinkingLevels: { [`github-copilot-compat/${routed}-ws`]: "low" } };
	const { route, answers, catalogModel } = await harness(t, { settings });
	answers.push(() => selection(routed, "routed-token"));
	const chosen = await route(userAsks("Hello"), "routed", { thinkingLevel: "xhigh" });
	assert.equal(chosen.model.id, `${routed}-ws`);
	assert.equal(chosen.thinkingLevel, "low");
	const direct = await route(userAsks("Summarize"), "routed", { reason: "direct", thinkingLevel: "xhigh" });
	assert.equal(direct.thinkingLevel, "low");
	const previous = await route(userAsks("Summarize"), "none", {
		reason: "direct",
		thinkingLevel: "xhigh",
		previous: catalogModel(`${routed}-ws`),
	});
	assert.equal(previous.thinkingLevel, "low");

	settings.modelThinkingLevels[`github-copilot-compat/${routed}-ws`] = "high";
	const changed = await route(userAsks("Again"), "routed", { thinkingLevel: "xhigh" });
	assert.equal(changed.thinkingLevel, "high");

	answers.push(() => selection(other, "other-token"));
	const unsaved = await route(userAsks("Hello"), "other", { thinkingLevel: "xhigh" });
	assert.equal(unsaved.model.id, `${other}-ws`);
	assert.equal(unsaved.thinkingLevel, "xhigh");
});

test("a saved level that is not a Pi level, or saved for another provider's model, leaves Fusion's level", async (t) => {
	const settings = {
		modelThinkingLevels: { [`github-copilot-compat/${routed}-ws`]: "turbo", [`github-copilot/${other}`]: "low" },
	};
	const { route, answers } = await harness(t, { settings });
	answers.push(() => selection(routed, "routed-token"));
	assert.equal((await route(userAsks("Hello"), "routed", { thinkingLevel: "high" })).thinkingLevel, "high");
	answers.push(() => selection(other, "other-token"));
	assert.equal((await route(userAsks("Hello"), "other", { thinkingLevel: "high" })).thinkingLevel, "high");
});

test("a level saved for a Chat Completions model moves to the nearest level Copilot declares for it", async (t) => {
	const credential = fakeCredential({
		availableModelIds: [other, routed, sonnet],
		chatCompletionsModelIds: [sonnet],
		reasoningEffortLevels: { [sonnet]: ["low", "high"] },
	});
	const settings = { modelThinkingLevels: { [`github-copilot-compat/${sonnet}`]: "medium" } };
	const { route, answers } = await harness(t, { credential, settings });
	answers.push(() => selection(sonnet, "fake-session-token"));
	const chosen = await route(userAsks("Hello"), "session", { thinkingLevel: "minimal" });
	assert.equal(chosen.model.id, sonnet);
	assert.equal(chosen.thinkingLevel, "high");
});

test("a -ws route leaves Pi's level for the request unchanged", async (t) => {
	const { route, answers, catalogModel } = await harness(t);
	const entry = catalogModel(`${routed}-ws`);
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		answers.push(() => selection(routed, `token-${level}`));
		const chosen = await route(userAsks("Hello"), level, { thinkingLevel: level });
		assert.equal(chosen.model.id, `${routed}-ws`);
		assert.equal(clampThinkingLevel(entry, chosen.thinkingLevel), clampThinkingLevel(entry, level));
	}
});

test("a Chat Completions request of a Fusion session carries the token at API version 2026-09-21, and no other request does", async (t) => {
	const { ask, send, models, catalogModel, answers, requests } = await harness(t);
	answers.push(() => selection(claude, "fake-session-token"));
	const reply = await ask(userAsks("Hello"), "session");
	stopped(reply);
	assert.equal(reply.model, claude);
	stopped(await models.complete(catalogModel(claude), userAsks("Hello"), { sessionId: "session" }));
	stopped(await send(claude, userAsks("Hello"), "plain"));
	stopped(await send(claude, userAsks("Summarize"), "summary"));
	stopped(await send(claude, userAsks("Hello")));
	stopped(await send(opus, userAsks("Hello"), "session"));
	assert.deepEqual(
		requests.map(({ model, headers }) => [
			model,
			headers.get("Copilot-Session-Token"),
			headers.get("X-GitHub-Api-Version"),
		]),
		[
			[claude, "fake-session-token", "2026-09-21"],
			[claude, "fake-session-token", "2026-09-21"],
			[claude, null, null],
			[claude, null, null],
			[claude, null, null],
			[opus, null, null],
		],
	);

	const fusionHeaders = new Set(["copilot-session-token", "x-github-api-version"]);
	const plain = (headers: Headers) => [...headers].filter(([name]) => !fusionHeaders.has(name));
	assert.deepEqual(plain(requests[0].headers), [...requests[2].headers]);
});

test("a direct request with a live Chat Completions route returns its entry and level with no routing call", async (t) => {
	const credential = fakeCredential({ reasoningEffortLevels: { [claude]: ["low", "high"] } });
	const { route, ask, send, routing, answers, catalogModel, runs } = await harness(t, { credential });
	answers.push(() => selection(claude, "fake-session-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	const summary = userAsks("<conversation>\n[User]: Hello");
	const previous = catalogModel(`${other}-ws`);
	const chosen = await route(summary, "session", { reason: "direct", thinkingLevel: "medium", previous });
	assert.equal(chosen.model.id, claude);
	assert.equal(chosen.thinkingLevel, "high");
	stopped(await send(chosen.model.id, summary, "summary"));
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[claude, "fake-session-token"],
		[claude, null],
	]);
});

test("after a compaction the session can move between a -ws model and a Chat Completions model, and the token follows", async (t) => {
	const { ask, send, compact, answers, runs } = await harness(t);
	answers.push(() => selection(other, "first-token"));
	stopped(await ask(userAsks("Hello"), "session"));
	compact("session");
	answers.push(() => selection(claude, "second-token"));
	stopped(await ask(userAsks("Harder"), "session"));
	stopped(await send(`${other}-ws`, userAsks("Hello"), "session"));
	compact("session");
	answers.push(() => selection(routed, "third-token"));
	stopped(await ask(userAsks("Easier"), "session"));
	stopped(await send(claude, userAsks("Hello"), "session"));
	assert.deepEqual(runs(), [
		[other, "first-token"],
		[claude, "second-token"],
		[other, null],
		[routed, "third-token"],
		[claude, null],
	]);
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

const baseline = { code_gen: 0.2, debugging: 0.2, reasoning: 0.2, tool_use: 0.2 };
const policy = {
	enabled: true, initial_skip: 2, anchor_skip: 0, max_skip: 32,
	backoff_coefficient: 2, context_window: 5, escalate_threshold: 2, sigma: baseline,
};
function card(token: string, model = claude, scores: unknown = baseline, config: unknown = policy) {
	return Response.json({
		selected_model: { id: model }, session_token: token, expires_at: (Date.now() + day) / 1000,
		multi_turn_mode: "model_cards", multi_turn: config, hydra_scores: scores,
	});
}

for (const effort of ["fusion", "fusion-high"]) {
	test(`${effort} checks stable scores on the policy schedule without replacing the route`, async (t) => {
		const { route, routing, answers, ask, runs } = await harness(t, { effort });
		const context: Context = { messages: [] };
		const checks: number[] = [];
		answers.push(() => card("first"), ...Array.from({ length: 7 }, () => () => card("unused", opus)));
		for (let n = 1; n <= 110; n++) {
			context.messages.push({ role: "user", content: n === 2 ? "continue" : `Task ${n}`, timestamp: n });
			const choice = await route(context, "stable");
			assert.equal(choice.model.id, claude);
			if (routing.length > checks.length) checks.push(n);
			if (n === 1) {
				for (const reason of ["continuation", "retry", "direct"] as const) {
					await route(context, "stable", { reason });
				}
				assert.equal(routing.length, 1);
			}
		}
		assert.deepEqual(checks, [1, 2, 5, 10, 19, 36, 69, 102]);
		assert.deepEqual(routing[3].body, {
			prompt: "Task 5\n\nTask 6\n\nTask 7\n\nTask 8\n\nTask 9\n\nTask 10",
			tier: effort === "fusion" ? "balance" : "intelligence", fusion: true,
			multi_turn: { routing_intent: "drift_check", turns_since_anchor: 9, current_skip_window: 8, anchor_cap_vector: baseline },
		});
		await ask(context, "stable", { reason: "continuation" });
		assert.deepEqual(runs(), [[claude, "first"]]);
	});

	test(`${effort} combines increases, accepts the new route immediately and starts over`, async (t) => {
		const { ask, routing, answers, runs } = await harness(t, { effort });
		const higher = { ...baseline, reasoning: 0.5, debugging: 0.5, tool_use: 0 };
		answers.push(() => card("a"), () => card("b", opus, { ...baseline, reasoning: 0.51 }),
			() => card("c", opus, higher), () => card("d"), () => card("e"));
		const checks: number[] = [];
		for (let n = 1; n <= 9; n++) {
			await ask(userAsks(n < 3 ? "Explain the API" : "Diagnose the race"), "rise");
			if (routing.length > checks.length) checks.push(n);
		}
		assert.deepEqual(checks, [1, 2, 5, 6, 9]);
		assert.deepEqual(runs(), [...Array(4).fill([claude, "a"]), ...Array(5).fill([opus, "c"])]);
	});
}

test("a drift check uses the current request first, respects session boundaries and recovers from failures", async (t) => {
	const { route, ask, routing, answers, runs } = await harness(t);
	const config = { ...policy, anchor_skip: 1, context_window: 1 };
	answers.push(() => card("a", claude, baseline, config), () => card("b", opus),
		() => new Response("", { status: 503 }), () => card("changed", opus, { ...baseline, tool_use: 0.95 }),
		() => card("same", claude, { ...baseline, code_gen: 0.9 }));
	await route(userAsks("One"), "a");
	await route(userAsks("Other session"), "b");
	await route(userAsks("Two"), "a");
	assert.equal(routing.length, 2);
	const long = "x".repeat(1_990) + "😀";
	const context: Context = { messages: ["excluded", "prior", long].map((content) => ({ role: "user", content, timestamp: 1 })) };
	await ask(context, "a");
	assert.deepEqual(routing[2].body, {
		prompt: "prior\n\n" + long, tier: "balance", fusion: true,
		multi_turn: { routing_intent: "drift_check", turns_since_anchor: 2, current_skip_window: 2, anchor_cap_vector: baseline },
	});
	await ask(userAsks("Next"), "b");
	await ask(userAsks("Try again"), "a");
	assert.deepEqual(runs(), [[claude, "a"], [opus, "changed"], [claude, "same"]]);
});

test("a cancelled drift check leaves the anchor intact and an unreachable pick cannot replace it", async (t) => {
	const { ask, route, answers, runs, routing } = await harness(t);
	const start = Promise.withResolvers<void>();
	const cancel = new AbortController();
	answers.push(() => card("first"), async () => {
		start.resolve();
		return new Promise<Response>(() => {});
	}, () => card("bad", "not-in-catalog", { ...baseline, reasoning: 1 }));
	await route(userAsks("Initial"), "abort");
	const pending = route(userAsks("Check"), "abort", { signal: cancel.signal });
	await start.promise;
	cancel.abort();
	await assert.rejects(pending, { name: "AbortError" });
	await ask(userAsks("Try next"), "abort");
	assert.equal(routing.length, 3);
	assert.deepEqual(runs(), [[claude, "first"]]);
});

test("incomplete or disabled model cards keep session routing and cannot replace a valid anchor", async (t) => {
	const { ask, route, routing, answers, runs } = await harness(t);
	for (const config of [null, { ...policy, enabled: false }, { ...policy, context_window: -1 },
		{ ...policy, max_skip: 1 }, { ...policy, initial_skip: 0.5 }, { ...policy, sigma: { ...baseline, reasoning: 0 } }]) {
		const key = String(routing.length);
		answers.push(() => card("first", claude, baseline, config));
		await route(userAsks("One"), key);
		await route(userAsks("Two"), key);
		assert.equal(routing.length, Number(key) + 1);
	}
	answers.push(() => card("keep"), () => card("ignore", opus, { ...baseline, reasoning: 1.2 }));
	for (let n = 0; n < 6; n++) await ask(userAsks("Again"), "partial");
	assert.deepEqual(runs(), Array(6).fill([claude, "keep"]));
	assert.equal(routing.length, 8);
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
	// The earlier image goes with the request, so the routing call says the session has one.
	assert.deepEqual(routing[1].body, { prompt: "Short", tier: "balance", fusion: true, has_image: true });

	answers.push(() => selection(routed, "fake-session-token"));
	await route(
		{
			messages: [
				{ role: "user", content: "Read the screenshot", timestamp: 0 },
				{ role: "toolResult", toolCallId: "call", toolName: "read", content: [image], isError: false, timestamp: 1 },
			],
		},
		"three",
	);
	assert.deepEqual(routing[2].body, { prompt: "Read the screenshot", tier: "balance", fusion: true, has_image: true });
});

const withImage = (text: string): Context => ({
	messages: [
		{ role: "user", content: text, timestamp: 0 },
		{
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
			isError: false,
			timestamp: 1,
		},
	],
});

test("a turn that brings an image routes a session routed without one again, with has_image, once", async (t) => {
	const { ask, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "text-token"));
	stopped(await ask(userAsks("Hello"), "session"));
	answers.push(() => selection(routed, "image-token"));
	stopped(await ask(withImage("Look"), "session", { reason: "continuation" }));
	stopped(await ask(withImage("Again"), "session", { reason: "continuation" }));
	assert.deepEqual(
		routing.map(({ body }) => body),
		[
			{ prompt: "Hello", tier: "balance", fusion: true },
			{ prompt: "Look", tier: "balance", fusion: true, has_image: true },
		],
	);
	assert.deepEqual(runs(), [
		[other, "text-token"],
		[routed, "image-token"],
		[routed, "image-token"],
	]);
});

test("a turn that brings an image keeps a route whose model /auto says reads images", async (t) => {
	const { ask, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "text-token", Date.now() + day, { capabilities: { supports: { vision: true } } }));
	stopped(await ask(userAsks("Hello"), "session"));
	stopped(await ask(withImage("Look"), "session", { reason: "continuation" }));
	assert.equal(routing.length, 1);
	assert.deepEqual(runs(), [
		[other, "text-token"],
		[other, "text-token"],
	]);
});

test("a route chosen with an image whose model /auto says reads none routes again on the next turn with one", async (t) => {
	const { ask, routing, answers, runs } = await harness(t);
	const blind = { capabilities: { supports: { vision: false } } };
	answers.push(() => selection(other, "blind-token", Date.now() + day, blind));
	stopped(await ask(withImage("Look"), "session"));
	answers.push(() => selection(routed, "image-token"));
	stopped(await ask(withImage("Again"), "session", { reason: "continuation" }));
	assert.equal(routing.length, 2);
	assert.deepEqual(runs(), [
		[other, "blind-token"],
		[routed, "image-token"],
	]);
});

test("when the routing call for an image fails, the session keeps its route", async (t) => {
	const { ask, routing, answers, runs } = await harness(t);
	answers.push(() => selection(other, "text-token"));
	stopped(await ask(userAsks("Hello"), "session"));
	answers.push(() => new Response("fake outage", { status: 503 }));
	stopped(await ask(withImage("Look"), "session", { reason: "continuation" }));
	assert.equal(routing.length, 2);
	assert.deepEqual(runs(), [
		[other, "text-token"],
		[other, "text-token"],
	]);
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

test("fusion-high routes with the intelligence tier and its session's requests carry its token", async (t) => {
	const { route, send, routing, answers, runs } = await harness(t, { effort: "fusion-high" });
	answers.push(() => selection(routed, "high-token"));
	const context = userAsks("Design the queue");
	const chosen = await route(context, "session");
	assert.equal(chosen.model.id, `${routed}-ws`);
	stopped(await send(chosen.model.id, context, "session"));
	assert.deepEqual(routing[0].body, { prompt: "Design the queue", tier: "intelligence", fusion: true });
	assert.deepEqual(runs(), [[routed, "high-token"]]);
});

test("moving a session between fusion and fusion-high ends the previous effort's route and routes with the new tier", async (t) => {
	const { ask, route, routeOther, send, select, selected, otherSelected, routing, answers, runs } = await harness(t);
	answers.push(() => selection(routed, "standard-token"));
	stopped(await ask(userAsks("Hello"), "session"));

	select(otherSelected, "session");
	answers.push(() => selection(routed, "high-token"));
	const high = await routeOther(userAsks("Harder"), "session");
	stopped(await send(high.model.id, userAsks("Harder"), "session"));

	select(selected, "session");
	answers.push(() => selection(routed, "standard-again"));
	const standard = await route(userAsks("Easier"), "session");
	stopped(await send(standard.model.id, userAsks("Easier"), "session"));

	assert.deepEqual(
		routing.map(({ body }) => (body as { tier: unknown }).tier),
		["balance", "intelligence", "balance"],
	);
	assert.deepEqual(runs(), [
		[routed, "standard-token"],
		[routed, "high-token"],
		[routed, "standard-again"],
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

async function fusionSession(t: TestContext, credential: OAuthCredential, effort = "fusion") {
	t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected network request"));
	const root = mkdtempSync(join(tmpdir(), "fusion-limits-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("github-copilot-compat", async () => credential);
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
	const registrations = t.mock.method(modelRuntime, "registerVirtualModel");
	const services = await createAgentSessionServices({
		cwd: root,
		agentDir: join(root, "agent"),
		modelRuntime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: {
			extensionFactories: [{ name: "copilot", factory: extension }],
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		},
	});
	const model = modelRuntime.getModel("github-copilot-compat", effort);
	assert.ok(model);
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(root),
		model,
		noTools: "all",
	});
	t.after(() => session.dispose());
	return {
		session,
		// What Pi shows before the first reply: the context usage's window and the selection's output limit.
		limits: () => [session.getContextUsage()?.contextWindow, session.model?.maxTokens],
		registrations: (selection = effort) => {
			const ids = registrations.mock.calls.map(({ arguments: [model] }) => (model as { id: string }).id);
			const count = (modelId: string) => ids.filter((id) => id === modelId).length;
			assert.equal(count("fusion-high"), count("fusion"));
			assert.equal(count("fusion-high-long"), count("fusion-long"));
			return count(selection);
		},
		storeCredential: (next: OAuthCredential) => credentials.modify("github-copilot-compat", async () => next),
		refresh: () => modelRuntime.refresh({ allowNetwork: false }),
	};
}

const catalogSizes = {
	contextWindows: { [other]: { full: 400_000 }, [routed]: { full: 300_000, recommended: 150_000 } },
	maxOutputTokens: { [other]: 64_000, [routed]: 100_000 },
};

test("before the first reply, fusion has the smallest catalog limits of the -ws routes the login allows", async (t) => {
	const { session, limits, registrations, refresh } = await fusionSession(t, fakeCredential(catalogSizes));
	assert.equal(session.model?.id, "fusion");
	assert.equal(session.routedModel, undefined);
	assert.deepEqual(limits(), [150_000, 64_000]);
	// One registration at load, with Pi's built-in limits, and one for the catalog's.
	assert.equal(registrations(), 2);
	for (let i = 0; i < 3; i++) await refresh();
	assert.deepEqual(limits(), [150_000, 64_000]);
	assert.equal(registrations(), 2);
});

test("a change to the full window alone updates both long Fusion limits before the first reply", async (t) => {
	const { limits, registrations, storeCredential, refresh } = await fusionSession(t, fakeCredential(catalogSizes), "fusion-high-long");
	assert.deepEqual(limits(), [300_000, 64_000]);
	const plain = registrations("fusion");
	const long = registrations();
	await storeCredential(fakeCredential({
		...catalogSizes,
		contextWindows: { ...catalogSizes.contextWindows, [routed]: { full: 500_000, recommended: 150_000 } },
	}));
	await refresh();
	assert.deepEqual(limits(), [400_000, 64_000]);
	assert.equal(registrations(), long + 1);
	assert.equal(registrations("fusion"), plain);
	await refresh();
	assert.equal(registrations(), long + 1);
});

test("each refresh that reads a new catalog updates the selected fusion once, and the next refresh registers nothing", async (t) => {
	const { limits, registrations, storeCredential, refresh } = await fusionSession(t, fakeCredential(catalogSizes));
	let registered = registrations();
	// The second catalog changes only the output limit.
	for (const [maxOutput, expected] of [
		[100_000, [300_000, 100_000]],
		[90_000, [300_000, 90_000]],
	] as const) {
		await storeCredential(
			fakeCredential({
				webSocketModelIds: [routed],
				contextWindows: { [routed]: { full: 300_000 } },
				maxOutputTokens: { [routed]: maxOutput },
			}),
		);
		await refresh();
		assert.deepEqual(limits(), expected);
		assert.equal(registrations(), ++registered);
		for (let i = 0; i < 3; i++) await refresh();
		assert.deepEqual(limits(), expected);
		assert.equal(registrations(), registered);
	}
});

test("with a login whose catalog could not be read, fusion keeps the smallest built-in limits of the plain -ws entries", async (t) => {
	const builtin = createCopilotCompatProvider()
		.getModels()
		.filter(({ id }) => id.endsWith("-ws"));
	const fallback = [
		Math.min(...builtin.map(({ contextWindow }) => contextWindow)),
		Math.min(...builtin.map(({ maxTokens }) => maxTokens)),
	];
	// A login or refresh whose catalog request fails stores empty lists.
	const credential = fakeCredential({ chatCompletionsModelIds: [], webSocketModelIds: [] });
	const { limits, registrations, refresh } = await fusionSession(t, credential);
	assert.deepEqual(limits(), fallback);
	for (let i = 0; i < 3; i++) await refresh();
	assert.deepEqual(limits(), fallback);
	assert.equal(registrations(), 1);
});
