import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type Api,
	type Context,
	createModels,
	getCacheWarmingRequestOptions,
	getPromptCacheTtlMs,
	InMemoryCredentialStore,
	isContextOverflow,
	isRetryableAssistantError,
	type Model,
	ModelsError,
	type Message,
	type OAuthCredential,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { resolveCliModel } from "@earendil-works/pi-coding-agent";
import { createCopilotCompatProvider } from "./index.ts";
import { closeCopilotWebSocketSessions } from "./websocket.ts";

const claude = "claude-sonnet-4.6";
const gemini = "gemini-4-hydrogen";
const responsesOnly = "gpt-5.3-codex";
const websocketOnly = "gpt-6-astra";
const websocketAlias = `${websocketOnly}-ws`;
const disabled = "claude-opus-4.8";
const noTools = "claude-haiku-4.5";
const nearMatch = "claude-fable-5";
const unlisted = "gemini-4-argon";
const noAdvertisement = "gemini-4-carbon";
const chatAndResponses = "mai-code-2-flash";
const catalogHost = "api.business.githubcopilot.test";
const token = `tid=fake;proxy-ep=${catalogHost.replace("api.", "proxy.")};`;
const modelPath = "/chat/completions";

type FetchInput = Parameters<typeof fetch>[0];

// The identity every request to Copilot carries, spelled out so that a change to it fails here.
function assertCopilotIdentity(headers: Headers) {
	assert.deepEqual(
		["User-Agent", "Editor-Version", "Editor-Plugin-Version", "Copilot-Integration-Id"].map((name) => headers.get(name)),
		["GitHubCopilotChat/0.35.0", "vscode/1.107.0", "copilot-chat/0.35.0", "vscode-chat"],
	);
}

function fakeCredential(overrides?: Partial<OAuthCredential>): OAuthCredential {
	return {
		type: "oauth",
		access: token,
		refresh: "fake-github-token",
		expires: Date.now() + 60 * 60 * 1000,
		availableModelIds: [claude, gemini, responsesOnly],
		chatCompletionsModelIds: [claude, gemini],
		...overrides,
	};
}

function setup() {
	const provider = createCopilotCompatProvider();
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider(provider);
	return { provider, credentials, models };
}

function modelEntry(id: string, supported_endpoints?: string[]) {
	return { id, supported_endpoints, model_picker_enabled: true, policy: { state: "enabled" } };
}

const tokenResponse = (access: string) => Response.json({ token: access, expires_at: Date.now() / 1_000 + 7_200 });

function catalogResponse(...data: unknown[]) {
	return Response.json({ models: { data } });
}

test("native enterprise OAuth login gates exact advertised endpoints and keeps credentials separate", async (t) => {
	const { provider, credentials, models } = setup();
	const native = builtinProviders().find((entry) => entry.id === "github-copilot");
	assert.ok(native);
	models.setProvider(native);
	await credentials.modify(native.id, async () => fakeCredential({ availableModelIds: [responsesOnly] }));
	assert.deepEqual(await models.getAvailable(provider.id), []);
	assert.equal(provider.auth.apiKey, undefined);
	const snapshot = [claude, gemini, websocketOnly, responsesOnly, nearMatch, noAdvertisement];
	const transport = t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		switch (request.url) {
			case "https://approved.ghe.test/login/device/code":
				return Response.json({
					device_code: "fake-device",
					user_code: "fake-code",
					verification_uri: "https://approved.ghe.test/login/device",
					interval: 1,
					expires_in: 60,
				});
			case "https://approved.ghe.test/login/oauth/access_token":
				assert.equal((await request.formData()).get("device_code"), "fake-device");
				return Response.json({ access_token: "fake-github-token" });
			case "https://api.approved.ghe.test/copilot_internal/v2/token":
				assert.equal(request.headers.get("Authorization"), "Bearer fake-github-token");
				return tokenResponse(token);
			case `https://${catalogHost}/meta`:
				assert.equal(request.method, "GET");
				assert.equal(request.redirect, "error");
				assert.equal(request.headers.get("X-GitHub-Api-Version"), "2026-09-21");
				assert.equal(request.headers.get("Authorization"), `Bearer ${token}`);
				assert.ok(init?.signal);
				assertCopilotIdentity(request.headers);
				return catalogResponse(
					{
						...modelEntry(claude, ["/v1/messages", modelPath]),
						capabilities: { supports: { reasoning_effort: ["low", "high", "max"] } },
					},
					{ ...modelEntry(gemini, [modelPath]), capabilities: { supports: { reasoning_effort: ["low"] } } },
					{
						...modelEntry(websocketOnly, ["ws:/responses"]),
						capabilities: { supports: { reasoning_effort: ["low"] } },
					},
					modelEntry(responsesOnly, ["/responses"]),
					modelEntry(websocketOnly, ["ws:/responses"]),
					modelEntry(disabled, [modelPath, "ws:/responses"]),
					{ ...modelEntry(disabled, [modelPath, "ws:/responses"]), policy: { state: "disabled" } },
					{ ...modelEntry(noTools, [modelPath]), capabilities: { supports: { tool_calls: false } } },
					modelEntry(nearMatch, ["/chat/completions/"]),
					{ ...modelEntry(unlisted, [modelPath]), model_picker_enabled: false },
					modelEntry(noAdvertisement),
				);
			default:
				assert.fail(`Unexpected fake request to ${request.url}`);
		}
	});
	const result = await models.login(provider.id, "oauth", {
		prompt: async () => "approved.ghe.test",
		notify: () => {},
	});
	assert.equal(transport.mock.callCount(), 4);
	assert.equal(result.type, "oauth");
	assert.deepEqual(result.chatCompletionsModelIds, [claude, gemini]);
	assert.deepEqual(result.webSocketModelIds, [websocketOnly]);
	assert.deepEqual(result.reasoningEffortLevels, { [claude]: ["low", "high", "max"], [gemini]: ["low"] });
	assert.deepEqual(result.availableModelIds, snapshot);
	assert.equal(result.enterpriseUrl, "approved.ghe.test");
	const available = await models.getAvailable(provider.id);
	assert.deepEqual(available.map(({ id, api }) => [id, api]).sort(), [
		[claude, "openai-completions"],
		[gemini, "openai-completions"],
		[websocketAlias, "openai-responses"],
		[`${websocketAlias}-long`, "openai-responses"],
	]);
	assert.ok(available.every((model) => model.provider === provider.id));
	assert.equal(models.getModel(provider.id, websocketAlias)?.api, "openai-responses");
	const converted = available.find(({ id }) => id === claude);
	assert.equal(converted?.reasoning, true);
	assert.deepEqual(converted?.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: null,
		max: "max",
	});
	const nativeGemini = native.getModels().find(({ id }) => id === gemini);
	const compatGemini = available.find(({ id }) => id === gemini);
	assert.deepEqual(compatGemini?.compat, nativeGemini?.compat);
	assert.deepEqual(compatGemini?.thinkingLevelMap, nativeGemini?.thinkingLevelMap);
	assert.deepEqual(
		(await models.getAvailable(native.id)).map(({ id }) => id),
		[responsesOnly],
	);
});

test("refresh replaces the allowlist and drops it when the catalog denies access", async (t) => {
	const { provider, credentials, models } = setup();
	const refreshedHost = "api.enterprise.githubcopilot.test";
	const refreshedToken = "tid=renewed-fake;proxy-ep=proxy.enterprise.githubcopilot.test;";
	let discoveryDenied = false;
	let tokenDenied = false;
	let discoveryRequests = 0;
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.approved.ghe.test/copilot_internal/v2/token") {
			assert.equal(request.headers.get("Authorization"), "Bearer fake-github-token");
			return tokenDenied ? new Response("private fake token error", { status: 403 }) : tokenResponse(refreshedToken);
		}
		assert.equal(request.url, `https://${refreshedHost}/meta`);
		assert.equal(request.headers.get("Authorization"), `Bearer ${refreshedToken}`);
		discoveryRequests++;
		return discoveryDenied
			? new Response("private fake failure text", { status: 403 })
			: catalogResponse(modelEntry(gemini, [modelPath]));
	});
	await credentials.modify(provider.id, async () =>
		fakeCredential({ enterpriseUrl: "approved.ghe.test", expires: 0 }),
	);
	assert.deepEqual(await models.getAvailable(provider.id), []);
	assert.equal((await models.getAuth(provider.id))?.auth.baseUrl, `https://${refreshedHost}`);
	assert.deepEqual(
		(await models.getAvailable(provider.id)).map(({ id }) => id),
		[gemini],
	);

	discoveryDenied = true;
	await credentials.modify(provider.id, async () =>
		fakeCredential({ enterpriseUrl: "approved.ghe.test", expires: 0, webSocketModelIds: [websocketOnly] }),
	);
	await assert.rejects(models.getAuth(provider.id), { code: "oauth" });
	assert.equal(discoveryRequests, 2);
	assert.deepEqual(await models.getAvailable(provider.id), []);
	const stored = await credentials.read(provider.id);
	assert.equal(stored?.type, "oauth");
	assert.equal(stored.access, refreshedToken);
	assert.deepEqual(stored.chatCompletionsModelIds, []);
	assert.deepEqual(stored.webSocketModelIds, []);
	assert.deepEqual(stored.availableModelIds, []);

	tokenDenied = true;
	await credentials.modify(provider.id, async () =>
		fakeCredential({ enterpriseUrl: "approved.ghe.test", expires: 0 }),
	);
	await assert.rejects(models.getAuth(provider.id), (error: unknown) => {
		assert.ok(error instanceof ModelsError);
		assert.equal(error.code, "oauth");
		assert.doesNotMatch(error.message, /private fake token error/);
		assert.ok(error.cause instanceof Error);
		assert.doesNotMatch(error.cause.message, /private fake token error/);
		return true;
	});
	assert.equal(discoveryRequests, 2);
	assert.deepEqual(await models.getAvailable(provider.id), []);
});

test("a refresh uses one catalog for the picker and routes and stores no raw metadata", async (t) => {
	const { provider } = setup();
	const seen: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url.endsWith("/token")) return tokenResponse(token);
		seen.push(request.url);
		return Response.json({
			models: { data: [
				{ ...modelEntry(claude, [modelPath]), capabilities: { limits: { max_output_tokens: 1234 } } },
				{ ...modelEntry(gemini, [modelPath]), model_picker_enabled: false },
			] },
			service_messages: [{ message: "not for storage" }],
			auto: { tiers: [{ id: "not for storage" }] },
		});
	});
	const oauth = provider.auth.oauth!;
	const result = await oauth.refresh(fakeCredential(), AbortSignal.timeout(5_000));
	assert.deepEqual(seen, [`https://${catalogHost}/meta`]);
	assert.deepEqual(result.availableModelIds, [claude]);
	assert.deepEqual(result.chatCompletionsModelIds, [claude]);
	assert.deepEqual(result.maxOutputTokens, { [claude]: 1234 });
	assert.doesNotMatch(JSON.stringify(result), /not for storage/);
});

test("only a 404 or an unrecognized /meta envelope falls back to /models", async (t) => {
	const oauth = setup().provider.auth.oauth!;
	const seen: string[] = [];
	let replies: Response[] = [];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url.endsWith("/token")) return tokenResponse(token);
		seen.push(new URL(request.url).pathname);
		assert.equal(request.redirect, "error");
		assert.equal(request.headers.get("X-GitHub-Api-Version"), "2026-09-21");
		return replies.shift()!;
	});
	for (const first of [new Response(null, { status: 404 }), Response.json({ models: { data: null } })]) {
		replies = [first, Response.json({ data: [modelEntry(websocketOnly, ["ws:/responses"])] })];
		const result = await oauth.refresh(fakeCredential(), AbortSignal.timeout(5_000));
		assert.deepEqual(seen.splice(0), ["/meta", "/models"]);
		assert.deepEqual(result.webSocketModelIds, [websocketOnly]);
		assert.deepEqual(result.availableModelIds, [websocketOnly]);
	}
	for (const denied of [catalogResponse(), new Response(null, { status: 401 }), new Response(null, { status: 403 })]) {
		replies = [denied];
		const result = await oauth.refresh(fakeCredential(), AbortSignal.timeout(5_000));
		assert.deepEqual(seen.splice(0), ["/meta"]);
		assert.deepEqual(result.availableModelIds, []);
		assert.deepEqual(result.chatCompletionsModelIds, []);
	}
	replies = [new Response(null, { status: 404 }), new Response(null, { status: 403 })];
	const denied = await oauth.refresh(fakeCredential(), AbortSignal.timeout(5_000));
	assert.deepEqual(seen, ["/meta", "/models"]);
	assert.deepEqual(denied.availableModelIds, []);
	assert.deepEqual(denied.chatCompletionsModelIds, []);
});

test("a new API host cannot inherit the previous host's catalog on failure", async (t) => {
	const oauth = setup().provider.auth.oauth!;
	t.mock.method(globalThis, "fetch", async (input: FetchInput) =>
		String(input).endsWith("/token") ? tokenResponse("proxy-ep=proxy.changed.test;") : new Response(null, { status: 503 }),
	);
	const result = await oauth.refresh(fakeCredential(), AbortSignal.timeout(5_000));
	assert.deepEqual(result.availableModelIds, []);
	assert.deepEqual(result.chatCompletionsModelIds, []);
});

test("a refresh keeps the lists when the catalog fails for a reason other than access", async (t) => {
	const { provider, credentials, models } = setup();
	const failures: [string, () => Response | Promise<Response>][] = [
		["timeout", () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))],
		["network error", () => Promise.reject(new TypeError("fetch failed"))],
		["HTTP 500", () => new Response("private fake failure text", { status: 500 })],
		["HTTP 503", () => new Response("private fake failure text", { status: 503 })],
		["HTTP 429 past the retry limit", () => new Response(null, { status: 429, headers: { "Retry-After": "60" } })],
		["unreadable body", () => new Response("not json", { status: 200 })],
	];
	let failure = failures[0][1];
	let discoveryRequests = 0;
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		discoveryRequests++;
		return failure();
	});
	const previous = {
		availableModelIds: [claude, websocketOnly],
		chatCompletionsModelIds: [claude, gemini],
		webSocketModelIds: [websocketOnly],
		reasoningEffortLevels: { [claude]: ["low", "high"] },
		maxOutputTokens: { [claude]: 32_000 },
	};
	for (const [name, respond] of failures) {
		failure = respond;
		discoveryRequests = 0;
		await credentials.modify(provider.id, async () => fakeCredential({ ...previous, expires: 0 }));
		await models.getAuth(provider.id);
		assert.equal(discoveryRequests, 1, name);
		const stored = await credentials.read(provider.id);
		assert.equal(stored?.type, "oauth", name);
		assert.deepEqual(stored.availableModelIds, [claude, websocketOnly], name);
		assert.deepEqual(stored.chatCompletionsModelIds, previous.chatCompletionsModelIds, name);
		assert.deepEqual(stored.webSocketModelIds, previous.webSocketModelIds, name);
		assert.deepEqual(stored.reasoningEffortLevels, previous.reasoningEffortLevels, name);
		assert.deepEqual(stored.maxOutputTokens, previous.maxOutputTokens, name);
		assert.deepEqual(stored.contextWindows, {}, name);
		// The previous picker still gates the kept lists.
		assert.deepEqual(
			(await models.getAvailable(provider.id)).map(({ id }) => id).sort(),
			[claude, websocketAlias, `${websocketAlias}-long`],
			name,
		);
	}
});

test("a refresh retries the catalog once after HTTP 429", async (t) => {
	const { provider, credentials, models } = setup();
	let replies: (() => Response)[] = [];
	let discoveryRequests = 0;
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		const reply = replies[discoveryRequests++];
		assert.ok(reply, "no third catalog request");
		return reply();
	});
	const limited = () => new Response(null, { status: 429, headers: { "Retry-After": "0" } });
	const listed = () => catalogResponse(modelEntry(gemini, [modelPath]));

	replies = [limited, listed];
	await credentials.modify(provider.id, async () => fakeCredential({ expires: 0 }));
	await models.getAuth(provider.id);
	assert.equal(discoveryRequests, 2);
	assert.deepEqual(
		(await models.getAvailable(provider.id)).map(({ id }) => id),
		[gemini],
	);

	replies = [limited, limited];
	discoveryRequests = 0;
	await credentials.modify(provider.id, async () => fakeCredential({ expires: 0 }));
	await models.getAuth(provider.id);
	assert.equal(discoveryRequests, 2);
	assert.deepEqual(
		(await models.getAvailable(provider.id)).map(({ id }) => id).sort(),
		[claude, gemini],
	);
});

test("a login without a readable catalog offers no model", async (t) => {
	const oauth = createCopilotCompatProvider().auth.oauth;
	assert.ok(oauth);
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://github.com/login/device/code") {
			return Response.json({
				device_code: "fake-device",
				user_code: "fake-code",
				verification_uri: "https://github.com/login/device",
				interval: 1,
				expires_in: 60,
			});
		}
		if (request.url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "x" });
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		return new Response(null, { status: 503 });
	});
	const credential = await oauth.login(
		{ prompt: async () => "", notify: () => {}, signal: new AbortController().signal } as never,
		undefined as never,
	);
	assert.deepEqual(credential.chatCompletionsModelIds, []);
	assert.deepEqual(credential.webSocketModelIds, []);
});

test("catalog discovery honors OAuth cancellation", async (t) => {
	const oauth = createCopilotCompatProvider().auth.oauth;
	assert.ok(oauth);
	const controller = new AbortController();
	const reason = new Error("cancelled fake refresh");
	const fetch = t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		controller.abort(reason);
		assert.equal(request.signal.reason, reason);
		request.signal.throwIfAborted();
		return catalogResponse(modelEntry(claude, [modelPath]));
	});
	await assert.rejects(oauth.refresh(fakeCredential(), controller.signal), reason);
	assert.equal(fetch.mock.callCount(), 2);
});

test("missing or malformed catalog metadata cannot grant access", async () => {
	const { provider, credentials, models } = setup();
	for (const metadata of [undefined, [claude, 123], [responsesOnly]]) {
		await credentials.modify(provider.id, async () =>
			fakeCredential({ availableModelIds: [claude], chatCompletionsModelIds: metadata }),
		);
		assert.deepEqual(await models.getAvailable(provider.id), []);
		await assert.rejects(models.getAuth(provider.id), { code: "oauth" });
	}
});

test("a model that Copilot lists for /responses has no Chat Completions entry", async (t) => {
	const { provider, credentials, models } = setup();
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		return catalogResponse(
			modelEntry(gemini, [modelPath]),
			modelEntry(chatAndResponses, [modelPath, "/responses"]),
			modelEntry(websocketOnly, [modelPath, "/responses", "ws:/responses"]),
		);
	});
	await credentials.modify(provider.id, async () => fakeCredential({ expires: 0 }));
	await models.getAuth(provider.id);
	assert.deepEqual(
		(await models.getAvailable(provider.id)).map(({ id }) => id).sort(),
		[gemini, websocketAlias, `${websocketAlias}-long`],
	);
});

test("a fuzzy model pattern picks a model's default size over its -long entry", async (t) => {
	const { provider, credentials, models } = setup();
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		return catalogResponse(modelEntry(websocketOnly, [modelPath, "/responses", "ws:/responses"]));
	});
	await credentials.modify(provider.id, async () => fakeCredential({ expires: 0 }));
	await models.getAuth(provider.id);
	const available = await models.getAvailable(provider.id);
	assert.deepEqual(available.map(({ id, rank }) => [id, rank ?? 0]).sort(), [
		[websocketAlias, 0],
		[`${websocketAlias}-long`, 1],
	]);
	// Pi picks the ID that sorts last among equal ranks, which is the -long entry.
	// resolveCliModel reads only these two methods of the runtime.
	const runtime = { getModels: () => available, hasConfiguredAuth: () => true };
	const modelRuntime = runtime as unknown as Parameters<typeof resolveCliModel>[0]["modelRuntime"];
	for (const cliModel of [websocketOnly, `${provider.id}/${websocketOnly}`]) {
		const resolved = resolveCliModel({ cliModel, modelRuntime });
		assert.equal(resolved.model?.id, websocketAlias, cliModel);
	}
});

// A session that read six 1 MiB screenshots, about 6 MiB of base64.
function screenshotSession(model: Model<Api>): Context {
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Read the screenshots" }] };
	for (let turn = 0; turn < 6; turn++) {
		const id = `call-${turn}`;
		context.messages.push(
			{
				role: "assistant",
				content: [{ type: "toolCall", id, name: "read", arguments: { path: `shot-${turn}.png` } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 0,
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "image", mimeType: "image/png", data: "A".repeat(1024 * 1024) }],
				isError: false,
				timestamp: 0,
			},
		);
	}
	return context;
}

const imagesKept = (context: Context) =>
	context.messages.filter((message) => message.role === "toolResult" && message.content[0]?.type === "image").length;

test("a Chat Completions request leaves seen images out to stay under Copilot's body limit", async () => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () => fakeCredential());
	const model = (await models.getAvailable(provider.id)).find(({ id }) => id === claude);
	assert.ok(model);
	const context = screenshotSession(model);
	const bodies: string[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		bodies.push(await new Request(input, init).text());
		const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const reply = await models.completeSimple(model, context, { fetch });
	assert.equal(reply.stopReason, "stop", reply.errorMessage);
	const [body] = bodies;
	assert.ok(body && body.length < 5 * 1024 * 1024, `${body?.length} bytes`);
	assert.equal(body.split("data:image/png;base64,").length - 1, 3);
	assert.match(body, /Read shot-0.png again if you need it/);
	// The session keeps every image.
	assert.equal(imagesKept(context), 6);
});

test("a WebSocket request leaves seen images out to stay under Copilot's body limit", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({ availableModelIds: [websocketOnly], chatCompletionsModelIds: [], webSocketModelIds: [websocketOnly] }),
	);
	const [model] = await models.getAvailable(provider.id);
	assert.equal(model.id, websocketAlias);
	const frames: string[] = [];
	const message = {
		type: "message",
		id: "msg_fixture",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "ok", annotations: [] }],
	};
	class FixtureSocket extends EventTarget {
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			frames.push(frame);
			queueMicrotask(() => {
				for (const event of [
					{ type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
					{ type: "response.output_item.done", output_index: 0, item: message },
					{ type: "response.completed", response: { status: "completed", output: [message] } },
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
	const fetch: typeof globalThis.fetch = () => Promise.reject(new Error("Unexpected HTTPS request"));
	const context = screenshotSession(model);
	const reply = await models.completeSimple(model, context, { fetch, signal: AbortSignal.timeout(5_000) });
	assert.equal(reply.stopReason, "stop", reply.errorMessage);
	const [frame] = frames;
	assert.ok(frame && frame.length < 5 * 1024 * 1024, `${frame?.length} bytes`);
	assert.equal(frame.split("data:image/png;base64,").length - 1, 3);
	assert.equal(imagesKept(context), 6);
});

test("sends Claude to Chat Completions with Copilot headers and does not fall back after 403", async () => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () => fakeCredential());
	const model = (await models.getAvailable(provider.id)).find(({ id }) => id === claude);
	assert.ok(model);
	const context: Context = {
		messages: [
			{
				role: "user",
				timestamp: 0,
				content: [
					{ type: "text", text: "Describe the image" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
			},
		],
	};
	const requests: Request[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push(request);
		assert.equal(request.url, `https://${catalogHost}/chat/completions`);
		assert.equal(request.method, "POST");
		assert.equal(request.headers.get("Authorization"), `Bearer ${token}`);
		assert.equal(request.headers.get("X-Initiator"), "user");
		assert.equal(request.headers.get("Openai-Intent"), "conversation-edits");
		assert.equal(request.headers.get("Copilot-Vision-Request"), "true");
		assertCopilotIdentity(request.headers);
		const payload = await request.json();
		assert.ok(payload && typeof payload === "object");
		assert.partialDeepStrictEqual(payload, { model: claude, stream: true, max_tokens: 16 });
		assert.ok(!("store" in payload));
		assert.ok(!("reasoning_effort" in payload));
		if (requests.length > 1) return new Response("Denied", { status: 403 });
		const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const complete = await models.completeSimple(model, context, { fetch, maxTokens: 16 });
	assert.equal(complete.stopReason, "stop");
	assert.equal(complete.provider, provider.id);
	assert.deepEqual(complete.content, [{ type: "text", text: "ok" }]);
	const denied = await models.complete(model, context, { fetch, maxTokens: 16 });
	assert.equal(denied.stopReason, "error");
	assert.match(denied.errorMessage ?? "", /403/);
	assert.equal(denied.provider, provider.id);
	assert.equal(requests.length, 2);
});

test("a converted model sends only the reasoning effort Copilot declared for it", async () => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({ reasoningEffortLevels: { [claude]: ["low", "high"], [disabled]: ["high"] } }),
	);
	const available = await models.getAvailable(provider.id);
	const model = available.find(({ id }) => id === claude);
	assert.ok(model);
	assert.equal(model.reasoning, true);
	assert.ok(!available.some(({ id }) => id === disabled));
	const efforts: unknown[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const payload: unknown = await new Request(input, init).json();
		assert.ok(payload && typeof payload === "object");
		efforts.push("reasoning_effort" in payload ? payload.reasoning_effort : undefined);
		const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Hello" }] };
	// A session resolves its model from the static catalog, not from the credential's list.
	const sessionModel = models.getModel(provider.id, claude);
	assert.ok(sessionModel);
	await models.completeSimple(sessionModel, context, { fetch, reasoning: "high" });
	await models.completeSimple(sessionModel, context, { fetch, reasoning: "max" });
	await models.completeSimple(sessionModel, context, { fetch });
	assert.deepEqual(efforts, ["high", undefined, undefined]);

	await credentials.modify(provider.id, async () => fakeCredential({ reasoningEffortLevels: { [claude]: [] } }));
	assert.equal((await models.getAvailable(provider.id)).find(({ id }) => id === claude)?.reasoning, false);
	await models.completeSimple(sessionModel, context, { fetch, reasoning: "high" });
	assert.deepEqual(efforts, ["high", undefined, undefined, undefined]);
});

test("a converted model sends Copilot's reasoning_opaque back with the reply it came from", async () => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () => fakeCredential({ reasoningEffortLevels: { [claude]: ["high"] } }));
	const model = models.getModel(provider.id, claude);
	assert.ok(model);
	const earlierReplies: unknown[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const payload: { messages: { role: string }[] } = await new Request(input, init).json();
		earlierReplies.push(payload.messages.find(({ role }) => role === "assistant"));
		const chunks = [
			{ id: "fake-chunk", choices: [{ index: 0, delta: { reasoning_text: "fake reasoning" } }] },
			{ id: "fake-chunk", choices: [{ index: 0, delta: { reasoning_opaque: "fake-opaque" } }] },
			{ id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
		];
		return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Hello" }] };
	const reply = await models.completeSimple(model, context, { fetch, reasoning: "high" });
	context.messages.push(reply, { role: "user", timestamp: 1, content: "Again" });
	await models.completeSimple(model, context, { fetch, reasoning: "high" });
	assert.equal(earlierReplies[0], undefined);
	assert.partialDeepStrictEqual(earlierReplies[1], {
		content: "ok",
		reasoning_text: "fake reasoning",
		reasoning_opaque: "fake-opaque",
	});
});

test("long cache retention marks a Claude request's system prompt and last message for one hour", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () => fakeCredential());
	const marks: [string, unknown][][] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const payload: { messages: { role: string; copilot_cache_control?: unknown }[] } = await new Request(
			input,
			init,
		).json();
		marks.push(payload.messages.map((message): [string, unknown] => [message.role, message.copilot_cache_control]));
		const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const context: Context = {
		systemPrompt: "Be brief.",
		messages: [
			{ role: "user", timestamp: 0, content: "First" },
			{ role: "user", timestamp: 0, content: "Second" },
		],
	};
	const hour = { type: "ephemeral", ttl: "1h" };
	const claudeModel = models.getModel(provider.id, claude);
	const geminiModel = models.getModel(provider.id, gemini);
	assert.ok(claudeModel && geminiModel);
	assert.deepEqual(claudeModel.promptCache, { short: 300, long: 3600 });

	let seen = false;
	const onPayload = (payload: unknown) => {
		seen = true;
		return payload;
	};
	await models.completeSimple(claudeModel, context, { fetch, cacheRetention: "long", onPayload });
	await models.completeSimple(claudeModel, context, { fetch, cacheRetention: "short" });
	await models.completeSimple(claudeModel, context, { fetch, env: { PI_CACHE_RETENTION: "long" } });
	await models.completeSimple(geminiModel, context, { fetch, cacheRetention: "long" });
	// An env without the variable falls back to the process environment, as pi-ai does.
	const previous = process.env.PI_CACHE_RETENTION;
	process.env.PI_CACHE_RETENTION = "long";
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = previous;
	});
	await models.completeSimple(claudeModel, context, { fetch, env: { OTHER: "x" } });
	assert.deepEqual(marks[4], marks[0]);
	assert.ok(seen);
	assert.deepEqual(
		marks[0].map(([, mark]) => mark),
		[hour, undefined, hour],
	);
	assert.ok(marks[1].every(([, mark]) => mark === undefined));
	assert.deepEqual(marks[2], marks[0]);
	assert.ok(marks[3].every(([, mark]) => mark === undefined));
});

test("Chat Completions prices each five-minute and one-hour cache write in copilot_usage once", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () => fakeCredential());
	const model = models.getModel(provider.id, claude);
	assert.ok(model);
	const rates = model.cost;
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Hello" }] };
	// Made-up counts. `prompt_tokens` includes the cache read and every cache write.
	const prompt = 9_000;
	const read = 3_000;
	const output = 40;
	const row = (token_type: string, token_count: unknown) => ({ token_type, token_count, batch_size: 1_000_000 });
	const reply = (usage: Record<string, unknown>, copilotUsage?: unknown) => {
		const chunks = [
			{ id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
			{ id: "fake-chunk", choices: [], usage, ...(copilotUsage === undefined ? {} : { copilot_usage: copilotUsage }) },
		];
		const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
		const fetch: typeof globalThis.fetch = async () =>
			new Response(body, { headers: { "Content-Type": "text/event-stream" } });
		return fetch;
	};
	const usage = (details: Record<string, unknown> = {}) => ({
		prompt_tokens: prompt,
		completion_tokens: output,
		total_tokens: prompt + output,
		prompt_tokens_details: { cached_tokens: read, ...details },
	});
	const counted = (input: number, fiveMinutes: number, oneHour: number | undefined) => {
		const cost = {
			input: (rates.input * input) / 1_000_000,
			output: (rates.output * output) / 1_000_000,
			cacheRead: (rates.cacheRead * read) / 1_000_000,
			cacheWrite: (rates.cacheWrite * fiveMinutes + rates.input * 2 * (oneHour ?? 0)) / 1_000_000,
		};
		return {
			input,
			output,
			cacheRead: read,
			cacheWrite: fiveMinutes + (oneHour ?? 0),
			cacheWrite1h: oneHour,
			totalTokens: prompt + output,
			cost: { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite },
		};
	};
	const listed = (fiveMinutes: unknown, oneHour?: unknown) => ({
		total_nano_aiu: 1,
		token_details: [
			row("input", 1),
			row("cache_read", read),
			row("cache_write", fiveMinutes),
			...(oneHour === undefined ? [] : [row("cache_write_1h", oneHour)]),
			row("output", output),
		],
	});
	const cases: [string, typeof globalThis.fetch, ReturnType<typeof counted>, ("short" | "long")?][] = [
		["a reply with only a five-minute write", reply(usage(), listed(2_500)), counted(3_500, 2_500, undefined), "short"],
		[
			"a five-minute write with a null cache_write_tokens",
			reply(usage({ cache_write_tokens: null }), listed(2_500)),
			counted(3_500, 2_500, undefined),
			"short",
		],
		[
			"a five-minute write already counted in usage",
			reply(usage({ cache_write_tokens: 2_500 }), listed(2_500)),
			counted(3_500, 2_500, undefined),
			"short",
		],
		["a reply whose usage does not name the write", reply(usage(), listed(0, 2_500)), counted(3_500, 0, 2_500)],
		[
			"a reply whose usage already names the write",
			reply(usage({ cache_write_tokens: 2_500 }), listed(0, 2_500)),
			counted(3_500, 0, 2_500),
		],
		[
			"five-minute and one-hour writes missing from usage",
			reply(usage(), listed(600, 2_500)),
			counted(2_900, 600, 2_500),
		],
		[
			"five-minute and one-hour writes partly counted in usage",
			reply(usage({ cache_write_tokens: 600 }), listed(600, 2_500)),
			counted(2_900, 600, 2_500),
		],
		[
			"a reply whose usage names five-minute and one-hour writes",
			reply(usage({ cache_write_tokens: 3_100 }), listed(600, 2_500)),
			counted(2_900, 600, 2_500),
		],
		["a reply without copilot_usage", reply(usage()), counted(6_000, 0, undefined)],
		["a reply that lists no one-hour write", reply(usage(), listed(0, 0)), counted(6_000, 0, 0)],
		["writes that together exceed the input", reply(usage(), listed(4_000, 2_500)), counted(6_000, 0, undefined)],
		["an invalid five-minute count", reply(usage(), listed(-1, 2_500)), counted(6_000, 0, undefined)],
		["a one-hour count above the uncached input", reply(usage(), listed(0, 7_000)), counted(6_000, 0, undefined)],
		["a one-hour count that is not a number", reply(usage(), listed(0, "2500")), counted(6_000, 0, undefined)],
	];
	for (const [name, fetch, expected, cacheRetention = "long"] of cases) {
		await t.test(name, async () => {
			const chunks: unknown[] = [];
			const onProviderStreamEvent = (chunk: unknown) => {
				chunks.push(chunk);
			};
			const simple = await models.completeSimple(model, context, {
				fetch,
				cacheRetention,
				onProviderStreamEvent,
			});
			const plain = await models.complete(model, context, { fetch, onProviderStreamEvent });
			for (const message of [simple, plain]) {
				assert.equal(message.stopReason, "stop");
				const { cost } = message.usage;
				const { cost: expectedCost, ...expectedTokens } = expected;
				const tokens = Object.fromEntries(
					Object.keys(expectedTokens).map((key) => [key, message.usage[key as keyof typeof expectedTokens]]),
				);
				assert.deepEqual(tokens, expectedTokens);
				for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
					assert.ok(Math.abs(cost[key] - expectedCost[key]) < 1e-12, `${key}: ${cost[key]} != ${expectedCost[key]}`);
				}
			}
			assert.equal(chunks.length, 4);
		});
	}
	await t.test("a malformed cache_write_tokens leaves Pi's original usage unchanged", async () => {
		const malformed = usage({ cache_write_tokens: "600" });
		const original = await models.completeSimple(model, context, { fetch: reply(malformed) });
		const billed = await models.completeSimple(model, context, { fetch: reply(malformed, listed(2_500)) });
		assert.equal(original.stopReason, "stop");
		assert.equal(billed.stopReason, "stop");
		assert.deepEqual(billed.usage, original.usage);
	});
});

test("a model with a pricier long-context tier defaults to the cheaper window and adds a -long variant", async () => {
	const { provider, credentials, models } = setup();
	const native = builtinProviders().find((entry) => entry.id === "github-copilot");
	const tiered = native?.getModels().find(({ id }) => id === websocketOnly);
	const limit = tiered?.cost.tiers?.[0]?.inputTokensAbove;
	assert.ok(tiered && limit && limit < tiered.contextWindow);
	const sizes = (id: string) => models.getModel(provider.id, id)?.contextWindow;
	assert.deepEqual(
		[websocketOnly, `${websocketOnly}-long`, websocketAlias, `${websocketAlias}-long`].map(sizes),
		[limit, tiered.contextWindow, limit, tiered.contextWindow],
	);
	// Claude Sonnet has one price for its whole window, so it gets no variant.
	assert.equal(sizes(claude), native?.getModels().find(({ id }) => id === claude)?.contextWindow);
	assert.equal(models.getModel(provider.id, `${claude}-long`), undefined);

	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [websocketOnly],
			webSocketModelIds: [],
			reasoningEffortLevels: { [websocketOnly]: ["high"] },
		}),
	);
	const available = await models.getAvailable(provider.id);
	assert.deepEqual(available.map(({ id }) => id).sort(), [websocketOnly, `${websocketOnly}-long`]);
	const long = models.getModel(provider.id, `${websocketOnly}-long`);
	assert.ok(long);
	const sent: unknown[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const payload: { model: unknown; reasoning_effort?: unknown } = await new Request(input, init).json();
		sent.push([payload.model, payload.reasoning_effort]);
		const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Hello" }] };
	const reply = await models.completeSimple(long, context, { fetch, reasoning: "high" });
	assert.deepEqual(sent, [[websocketOnly, "high"]]);
	assert.equal(reply.model, `${websocketOnly}-long`);
});

test("a WebSocket model sends its wire ID, streams tools, and never uses HTTP", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [],
			webSocketModelIds: [websocketOnly],
		}),
	);
	const [model] = await models.getAvailable(provider.id);
	assert.equal(model.id, websocketAlias);

	const tool = {
		type: "function_call",
		id: "fc_fixture",
		call_id: "call_fixture",
		name: "look_up",
		arguments: '{"name":"test"}',
	};
	let connected = 0;
	let sent = 0;
	let closeBeforeCompletion = false;
	class FixtureSocket extends EventTarget {
		private closed = false;

		constructor(url: string | URL, options: { headers: HeadersInit }) {
			super();
			connected++;
			assert.equal(String(url), `wss://${catalogHost}/responses`);
			assert.equal(new Headers(options.headers).get("Authorization"), `Bearer ${token}`);
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			sent++;
			const body = JSON.parse(frame);
			assert.partialDeepStrictEqual(body, { type: "response.create", model: websocketOnly, initiator: "user" });
			assert.ok(body.stream === undefined);
			queueMicrotask(() => {
				if (closeBeforeCompletion) {
					this.close();
					return;
				}
				for (const event of [
					{ type: "response.output_item.done", output_index: 0, item: tool },
					{ type: "response.completed", response: { status: "completed", output: [tool] } },
				]) {
					this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
				}
			});
		}

		close() {
			if (this.closed) return;
			this.closed = true;
			this.dispatchEvent(new Event("close"));
		}
	}
	// Substitute only the socket boundary. Both the Pi Responses adapter and provider dispatch run normally.
	const nativeSocket = globalThis.WebSocket;
	Object.defineProperty(globalThis, "WebSocket", { value: FixtureSocket });
	t.after(() => {
		closeCopilotWebSocketSessions();
		Object.defineProperty(globalThis, "WebSocket", { value: nativeSocket });
	});
	const fetch = t.mock.fn<typeof globalThis.fetch>(() => Promise.reject(new Error("Unexpected HTTPS request")));
	const context: Context = {
		messages: [{ role: "user", content: "Use the tool", timestamp: 0 }],
		tools: [
			{
				name: "look_up",
				description: "Use the fixture name",
				parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			},
		],
	};
	const signal = AbortSignal.timeout(5_000);
	const complete = await models.completeSimple(model, context, { fetch, signal });
	assert.equal(complete.stopReason, "toolUse", complete.errorMessage ?? "unexpected stop reason");
	assert.equal(complete.provider, provider.id);
	assert.equal(complete.model, websocketAlias);
	assert.partialDeepStrictEqual(complete.content, [
		{ type: "toolCall", name: "look_up", arguments: { name: "test" } },
	]);
	closeBeforeCompletion = true;
	const failed = await models.complete(model, context, { fetch, signal, maxRetries: 2 });
	assert.equal(failed.stopReason, "error");
	assert.equal(sent, 2);
	assert.equal(connected, 2);
	assert.equal(fetch.mock.callCount(), 0);
});

test("a WebSocket error frame reaches Pi with the code and message that decide compaction or retry", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [],
			webSocketModelIds: [websocketOnly],
		}),
	);
	const [model] = await models.getAvailable(provider.id);
	let reply: object | undefined;
	class FixtureSocket extends EventTarget {
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send() {
			const frame = reply;
			// An empty reply leaves the socket open and silent.
			if (frame) queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })));
		}

		close() {}
	}
	const nativeSocket = globalThis.WebSocket;
	Object.defineProperty(globalThis, "WebSocket", { value: FixtureSocket });
	t.after(() => Object.defineProperty(globalThis, "WebSocket", { value: nativeSocket }));
	const fetch: typeof globalThis.fetch = () => Promise.reject(new Error("Unexpected HTTPS request"));
	const signal = AbortSignal.timeout(5_000);
	const context: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };

	// The shape that OpenAI's Responses WebSocket sends, with a field that must stay out of the error text.
	reply = {
		type: "error",
		status: 400,
		error: {
			type: "invalid_request_error",
			code: "context_length_exceeded",
			message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
			param: "input",
		},
		private: "not for the error text",
	};
	const overflow = await models.completeSimple(model, context, { fetch, signal, maxRetries: 0 });
	assert.equal(overflow.stopReason, "error");
	assert.match(overflow.errorMessage ?? "", /\(400\): context_length_exceeded - Your input exceeds the context window/);
	assert.doesNotMatch(overflow.errorMessage ?? "", /not for the error text|"param"/);
	assert.equal(isContextOverflow(overflow, model.contextWindow), true);
	assert.equal(isRetryableAssistantError(overflow), false);

	reply = {
		type: "error",
		status: 429,
		error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limit reached. Retry shortly." },
	};
	const limited = await models.completeSimple(model, context, { fetch, signal, maxRetries: 0 });
	assert.equal(limited.stopReason, "error");
	assert.equal(isContextOverflow(limited, model.contextWindow), false);
	assert.equal(isRetryableAssistantError(limited), true);

	// Pi passes its HTTP idle timeout as `timeoutMs`. A silent socket ends with an error Pi retries.
	reply = undefined;
	const silent = await models.completeSimple(model, context, { fetch, signal, maxRetries: 0, timeoutMs: 20 });
	assert.equal(silent.stopReason, "error");
	assert.match(silent.errorMessage ?? "", /Copilot WebSocket idle timeout: no frame for 20ms/);
	assert.equal(isRetryableAssistantError(silent), true);
});

test("a WebSocket model sends a thinking level change as configuration_update items", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [],
			webSocketModelIds: [websocketOnly],
		}),
	);
	const [model] = await models.getAvailable(provider.id);
	assert.equal(model.id, websocketAlias);

	type Frame = { reasoning?: { effort?: string }; input: { type?: string; reasoning?: { effort?: string } }[] };
	const frames: Frame[] = [];
	const message = {
		type: "message",
		id: "msg_fixture",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "ok", annotations: [] }],
	};
	class FixtureSocket extends EventTarget {
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			frames.push(JSON.parse(frame));
			queueMicrotask(() => {
				for (const event of [
					{ type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
					{ type: "response.output_item.done", output_index: 0, item: message },
					{ type: "response.completed", response: { status: "completed", output: [message] } },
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
	const fetch: typeof globalThis.fetch = () => Promise.reject(new Error("Unexpected HTTPS request"));
	const signal = AbortSignal.timeout(5_000);
	const context: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };
	const reply = await models.completeSimple(model, context, { fetch, signal, reasoning: "high" });
	assert.equal(reply.stopReason, "stop", reply.errorMessage ?? "unexpected stop reason");
	context.messages.push(reply, { role: "user", content: "Again", timestamp: 1 });
	await models.completeSimple(model, context, { fetch, signal, reasoning: "low" });

	const levels = frames.map(({ input }) =>
		input.flatMap((item) => (item.type === "configuration_update" ? [item.reasoning?.effort] : [])),
	);
	assert.deepEqual(levels, [["high"], ["high", "low"]]);
	// Copilot drops the prompt cache when reasoning.effort changes, so both frames carry the same one.
	assert.ok(frames[0].reasoning?.effort);
	assert.equal(frames[1].reasoning?.effort, frames[0].reasoning?.effort);
});

test("a veto after WebSocket open aborts only that cache warm", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [],
			webSocketModelIds: [websocketOnly],
		}),
	);
	const [model] = await models.getAvailable(provider.id);
	const sent = Promise.withResolvers<FixtureSocket>();
	let sends = 0;
	let onOpen = () => {};
	class FixtureSocket extends EventTarget {
		constructor() {
			super();
			queueMicrotask(() => {
				this.dispatchEvent(new Event("open"));
				onOpen();
			});
		}

		send() {
			sends++;
			sent.resolve(this);
		}

		close() {}
	}
	const nativeSocket = globalThis.WebSocket;
	Object.defineProperty(globalThis, "WebSocket", { value: FixtureSocket });
	t.after(() => Object.defineProperty(globalThis, "WebSocket", { value: nativeSocket }));
	const context: Context = { messages: [{ role: "user", content: "Hello", timestamp: 0 }] };
	const signal = AbortSignal.timeout(5_000);
	const replay = getCacheWarmingRequestOptions({ sessionId: "shared" }, signal);
	let eligible = true;
	const options = { ...replay, canDispatchCacheWarm: () => eligible };
	const pending = models.completeSimple(model, context, options);
	const first = await sent.promise;
	onOpen = () => {
		eligible = false;
		queueMicrotask(() => {
			eligible = true;
		});
	};
	const vetoed = await models.completeSimple(model, context, options);
	assert.equal(eligible, true);
	assert.equal(signal.aborted, false);
	assert.equal(sends, 1);
	const response = { id: "resp_1", status: "completed", output: [] };
	first.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response.completed", response }) }));
	assert.equal((await pending).stopReason, "stop");
	assert.equal(vetoed.stopReason, "aborted");
});

test("a WebSocket model declares a 30-minute cache, and Pi's warm leaves the session's continuation alone", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [],
			webSocketModelIds: [websocketOnly],
		}),
	);
	const [model] = await models.getAvailable(provider.id);
	assert.equal(model.id, websocketAlias);
	assert.deepEqual(model.promptCache, { short: 1800 });
	assert.equal(getPromptCacheTtlMs(model, { cacheRetention: "short" }), 1_800_000);
	assert.equal(getPromptCacheTtlMs(model, { cacheRetention: "long" }), undefined);
	assert.equal(getPromptCacheTtlMs(model, { cacheRetention: "none" }), undefined);

	type Frame = { prompt_cache_key?: string; max_output_tokens?: number; previous_response_id?: string; input: unknown[] };
	const frames: Frame[] = [];
	let connected = 0;
	let replies = 0;
	class FixtureSocket extends EventTarget {
		readonly readyState = 1;

		constructor() {
			super();
			connected++;
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			frames.push(JSON.parse(frame));
			const n = ++replies;
			const call = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "look_up", arguments: "{}" };
			queueMicrotask(() => {
				for (const event of [
					{ type: "response.output_item.done", output_index: 0, item: call },
					{ type: "response.completed", response: { id: `resp_${n}`, status: "completed", output: [call] } },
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
	const fetch: typeof globalThis.fetch = () => Promise.reject(new Error("Unexpected HTTPS request"));
	const signal = AbortSignal.timeout(5_000);
	const options = { fetch, signal, reasoning: "high" as const, sessionId: "session-warm" };
	const context: Context = {
		messages: [{ role: "user", content: "Use the tool", timestamp: 0 }],
		tools: [{ name: "look_up", description: "Look up", parameters: { type: "object", properties: {} } }],
	};

	const first = await models.completeSimple(model, context, options);
	assert.equal(first.stopReason, "toolUse", first.errorMessage ?? "unexpected stop reason");
	// Pi's cache warmer repeats the request it warms with these options.
	const replay = getCacheWarmingRequestOptions(options, signal);
	const expired = { ...replay, canDispatchCacheWarm: () => false };
	const skipped = await models.completeSimple(model, context, expired);
	assert.equal(skipped.stopReason, "aborted");
	assert.equal(signal.aborted, false);
	assert.equal(connected, 1);
	const warm = await models.completeSimple(model, context, replay);
	assert.notEqual(warm.stopReason, "error", warm.errorMessage);
	context.messages.push(first, {
		role: "toolResult",
		toolCallId: "call_1|fc_1",
		toolName: "look_up",
		content: [{ type: "text", text: "found" }],
		isError: false,
		timestamp: 1,
	});
	await models.completeSimple(model, context, options);

	// The warm went whole on a socket of its own, under the session's cache key, with Pi's minimum output cap.
	assert.equal(frames[1].previous_response_id, undefined);
	assert.deepEqual(frames[1].input, frames[0].input);
	assert.equal(frames[1].prompt_cache_key, "session-warm");
	assert.equal(frames[1].prompt_cache_key, frames[0].prompt_cache_key);
	assert.equal(frames[1].max_output_tokens, 16);
	// The next real request continues the first one on the session's socket.
	assert.equal(frames[2].previous_response_id, "resp_1");
	assert.equal(connected, 2);
});

test("a session's next request on a WebSocket model sends only the new items on the same socket", async (t) => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [websocketOnly],
			chatCompletionsModelIds: [],
			webSocketModelIds: [websocketOnly],
		}),
	);
	const [model] = await models.getAvailable(provider.id);

	type Frame = { previous_response_id?: string; input: { type?: string; role?: string }[] };
	const frames: Frame[] = [];
	let connected = 0;
	let replies = 0;
	class FixtureSocket extends EventTarget {
		readonly readyState = 1;

		constructor() {
			super();
			connected++;
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}

		send(frame: string) {
			frames.push(JSON.parse(frame));
			const n = ++replies;
			const reasoning = { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: `fake-encrypted-${n}` };
			// Pi shortens a message ID over 64 characters when it sends the message back.
			const message = {
				type: "message",
				id: `msg_${"x".repeat(80)}_${n}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: `reply ${n}`, annotations: [] }],
			};
			const call = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "look_up", arguments: '{"name": "x"}' };
			const output = [reasoning, message, call];
			queueMicrotask(() => {
				for (const event of [
					...output.map((item, index) => ({ type: "response.output_item.done", output_index: index, item })),
					{ type: "response.completed", response: { id: `resp_${n}`, status: "completed", output } },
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
	const fetch: typeof globalThis.fetch = () => Promise.reject(new Error("Unexpected HTTPS request"));
	const options = { fetch, signal: AbortSignal.timeout(5_000), reasoning: "high" as const, sessionId: "session-delta" };
	const context: Context = {
		messages: [{ role: "user", content: "Use the tool", timestamp: 0 }],
		tools: [
			{
				name: "look_up",
				description: "Use the fixture name",
				parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			},
		],
	};
	const answer = (n: number): Message => ({
		role: "toolResult",
		toolCallId: `call_${n}|fc_${n}`,
		toolName: "look_up",
		content: [{ type: "text", text: "found" }],
		isError: false,
		timestamp: n,
	});

	const first = await models.completeSimple(model, context, options);
	assert.equal(first.stopReason, "toolUse", first.errorMessage ?? "unexpected stop reason");
	context.messages.push(first, answer(1));
	const second = await models.completeSimple(model, context, options);
	assert.equal(second.stopReason, "toolUse", second.errorMessage ?? "unexpected stop reason");
	// A transcript that no longer starts with what Copilot holds goes out whole.
	context.messages = [{ role: "user", content: "Use the tool again", timestamp: 0 }, ...context.messages.slice(1), second, answer(2)];
	await models.completeSimple(model, context, options);

	assert.equal(connected, 1);
	assert.equal(frames[0].previous_response_id, undefined);
	assert.equal(frames[1].previous_response_id, "resp_1");
	assert.deepEqual(
		frames[1].input.map(({ type }) => type),
		["function_call_output", "configuration_update"],
	);
	assert.equal(frames[2].previous_response_id, undefined);
	assert.ok(frames[2].input.length > frames[1].input.length + frames[0].input.length);
});

const opus = "claude-opus-5.5";
const opusLimits = {
	capabilities: { limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 1_000_000, max_output_tokens: 128_000 } },
	billing: { token_prices: { default: { context_max: 200_000 }, long_context: { context_max: 1_000_000 } } },
};

test("catalog limits and price tiers become the credential's context windows", async (t) => {
	const oauth = createCopilotCompatProvider().auth.oauth;
	assert.ok(oauth);
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		return catalogResponse(
			{ ...modelEntry(opus, [modelPath]), ...opusLimits },
			{
				...modelEntry("grok-4.7", [modelPath]),
				capabilities: { limits: { max_context_window_tokens: 500_000, max_prompt_tokens: 372_000, max_output_tokens: 128_000 } },
				billing: { token_prices: { default: { max_prompt_tokens: 200_000 }, long_context: {} } },
			},
			{
				...modelEntry(responsesOnly, ["/responses"]),
				capabilities: { limits: { max_context_window_tokens: 400_000, max_prompt_tokens: 272_000, max_output_tokens: 128_000 } },
				billing: { token_prices: { default: { context_max: 272_000 } } },
			},
			{
				...modelEntry(noTools, [modelPath]),
				capabilities: { limits: { max_context_window_tokens: 200_000, max_prompt_tokens: 136_000, max_output_tokens: 64_000 } },
				billing: { token_prices: { default: { input_price: 100 } } },
			},
			{ ...modelEntry(claude, [modelPath]), capabilities: { limits: {} } },
		);
	});
	const credential = await oauth.refresh(
		fakeCredential({ availableModelIds: [opus, "grok-4.7", responsesOnly, noTools, claude] }),
		AbortSignal.timeout(5_000),
	);
	assert.deepEqual(credential.contextWindows, {
		[opus]: { full: 872_000, recommended: 200_000 },
		"grok-4.7": { full: 425_000, recommended: 200_000 },
		[responsesOnly]: { full: 272_000 },
		[noTools]: { full: 136_000 },
	});
});

test("Pi lists the recommended context size by default and the whole prompt budget on -long", async () => {
	const { provider, credentials, models } = setup();
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [opus, noTools, websocketOnly],
			chatCompletionsModelIds: [opus, noTools],
			webSocketModelIds: [websocketOnly],
			contextWindows: {
				[opus]: { full: 872_000, recommended: 200_000 },
				[websocketOnly]: { full: 922_000, recommended: 272_000 },
				// A recommended size that is not smaller than the full one leaves a single entry.
				[noTools]: { full: 136_000, recommended: 136_000 },
			},
		}),
	);
	// Before the refresh a session sees the price-tier rule.
	assert.equal(models.getModel(provider.id, opus)?.contextWindow, 1_000_000);
	await models.refresh({ allowNetwork: false });
	assert.equal(models.getModel(provider.id, opus)?.contextWindow, 200_000);
	assert.equal(models.getModel(provider.id, `${opus}-long`)?.contextWindow, 872_000);
	assert.equal(models.getModel(provider.id, noTools)?.contextWindow, 136_000);
	assert.equal(models.getModel(provider.id, `${noTools}-long`), undefined);
	assert.equal(models.getModel(provider.id, websocketAlias)?.contextWindow, 272_000);
	assert.equal(models.getModel(provider.id, `${websocketAlias}-long`)?.contextWindow, 922_000);
	assert.deepEqual(
		(await models.getAvailable(provider.id)).map(({ id }) => id).sort(),
		[noTools, opus, `${opus}-long`, websocketAlias, `${websocketAlias}-long`],
	);

	const long = models.getModel(provider.id, `${opus}-long`);
	assert.ok(long);
	const sent: unknown[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const payload: { model: unknown } = await new Request(input, init).json();
		sent.push(payload.model);
		const chunk = { id: "fake-chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Hello" }] };
	await models.completeSimple(long, context, { fetch });
	await models.completeSimple(models.getModel(provider.id, opus)!, context, { fetch });
	assert.deepEqual(sent, [opus, opus]);

	// A credential without windows, as an older version stored it, keeps the price-tier rule.
	await credentials.modify(provider.id, async () => fakeCredential({ availableModelIds: [opus], chatCompletionsModelIds: [opus] }));
	await models.refresh({ allowNetwork: false });
	assert.equal(models.getModel(provider.id, opus)?.contextWindow, 1_000_000);
	assert.equal(models.getModel(provider.id, `${opus}-long`), undefined);
});

test("a refresh stores the catalog's output limits and prices for the models it allows", async (t) => {
	const oauth = createCopilotCompatProvider().auth.oauth;
	assert.ok(oauth);
	const rates = (input_price: number, output_price: number, cache_price: number, cache_write_price: number) => ({
		input_price,
		output_price,
		cache_price,
		cache_write_price,
	});
	const priced = (id: string, billing: unknown) => ({
		...modelEntry(id, [modelPath]),
		capabilities: { limits: { max_output_tokens: 64_000 } },
		billing,
	});
	const ids = ["tiered", "flat", "promo", "expired", "free", "no-batch", "partial", "denied"];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		const promoPrices = { batch_size: 1_000_000, default: rates(100, 500, 5, 0) };
		return catalogResponse(
			{
				...priced("tiered", {
					token_prices: {
						batch_size: 1_000_000,
						default: { ...rates(10, 50, 1, 12), context_max: 272_000 },
						long_context: { ...rates(20, 75, 2, 25), context_max: 872_000 },
					},
				}),
				capabilities: { limits: { max_output_tokens: 128_000 } },
			},
			priced("flat", {
				token_prices: {
					batch_size: 1_000_000,
					default: { ...rates(400, 2000, 20, 500), context_max: 200_000 },
					long_context: { ...rates(400, 2000, 20, 500), context_max: 1_000_000 },
				},
			}),
			priced("promo", { token_prices: promoPrices, promo: { discount_percent: 50, ends_at: "2999-01-01T00:00:00Z" } }),
			priced("expired", { token_prices: promoPrices, promo: { discount_percent: 50, ends_at: "2000-01-01T00:00:00Z" } }),
			priced("free", { token_prices: { batch_size: 0, default: rates(0, 0, 0, 0) } }),
			priced("no-batch", { token_prices: { batch_size: 0, default: rates(100, 500, 5, 0) } }),
			priced("partial", { token_prices: { batch_size: 1_000_000, default: { input_price: 100 } } }),
			priced("denied", { token_prices: promoPrices }),
			{ ...priced("denied", { token_prices: promoPrices }), policy: { state: "disabled" } },
			{ ...priced("unavailable", { token_prices: promoPrices }), model_picker_enabled: false },
		);
	});
	const credential = await oauth.refresh(fakeCredential({ availableModelIds: ids }), AbortSignal.timeout(5_000));
	assert.deepEqual(credential.maxOutputTokens, {
		tiered: 128_000,
		flat: 64_000,
		promo: 64_000,
		expired: 64_000,
		free: 64_000,
		"no-batch": 64_000,
		partial: 64_000,
	});
	assert.deepEqual(credential.tokenPrices, {
		tiered: {
			input: 0.1,
			output: 0.5,
			cacheRead: 0.01,
			cacheWrite: 0.12,
			tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
		},
		flat: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		promo: { input: 0.5, output: 2.5, cacheRead: 0.025, cacheWrite: 0 },
		expired: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 0 },
		free: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
});

test("Pi lists every variant with the credential's output limit and prices", async () => {
	const { provider, credentials, models } = setup();
	const luna = "gpt-6-luna";
	const native = builtinProviders().find((entry) => entry.id === "github-copilot");
	const builtin = native?.getModels().find(({ id }) => id === luna);
	assert.ok(builtin);
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [luna],
			webSocketModelIds: [luna],
			maxOutputTokens: { [luna]: 64_000 },
			tokenPrices: {
				[luna]: {
					input: 0.2,
					output: 1,
					cacheRead: 0.03,
					cacheWrite: 0.12,
					tiers: [{ inputTokensAbove: 200_000, input: 0.4, output: 1.5, cacheRead: 0.06, cacheWrite: 0.24 }],
				},
			},
		}),
	);
	await models.refresh({ allowNetwork: false });
	const variants = [`${luna}-ws`, `${luna}-ws-long`].map((id) => models.getModel(provider.id, id));
	assert.deepEqual(
		variants.map((model) => [model?.contextWindow, model?.maxTokens]),
		[
			[200_000, 64_000],
			[builtin.contextWindow, 64_000],
		],
	);
	for (const model of variants) {
		assert.deepEqual(model?.cost, {
			input: 0.2,
			output: 1,
			cacheRead: 0.03,
			cacheWrite: 0.12,
			tiers: [{ inputTokensAbove: 200_000, input: 0.4, output: 1.5, cacheRead: 0.06, cacheWrite: 0.24 }],
		});
	}

	await credentials.modify(provider.id, async () => fakeCredential({ availableModelIds: [luna], webSocketModelIds: [luna] }));
	await models.refresh({ allowNetwork: false });
	assert.equal(models.getModel(provider.id, `${luna}-ws`)?.maxTokens, builtin.maxTokens);
	assert.deepEqual(models.getModel(provider.id, `${luna}-ws-long`)?.cost, builtin.cost);
});

test("a refresh stores the catalog's vision limits for the models it allows", async (t) => {
	const oauth = createCopilotCompatProvider().auth.oauth;
	assert.ok(oauth);
	const vision = (limits: unknown) => ({ capabilities: { limits: { vision: limits } } });
	const ids = ["codex", "bytes-only", "count-only", "empty", "denied"];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		const media = ["image/jpeg", "image/png"];
		return catalogResponse(
			// The shape VS Code's mock Copilot server gives gpt-5.3-codex.
			{ ...modelEntry("codex", [modelPath]), ...vision({ max_prompt_image_size: 3_145_728, max_prompt_images: 1, supported_media_types: media }) },
			{ ...modelEntry("bytes-only", [modelPath]), ...vision({ max_prompt_image_size: 1_048_576 }) },
			{ ...modelEntry("count-only", [modelPath]), ...vision({ max_prompt_images: 5, max_prompt_image_size: 0 }) },
			{ ...modelEntry("empty", [modelPath]), ...vision({ supported_media_types: media }) },
			{ ...modelEntry("denied", [modelPath]), ...vision({ max_prompt_images: 1 }), policy: { state: "disabled" } },
			{ ...modelEntry("unavailable", [modelPath]), model_picker_enabled: false, ...vision({ max_prompt_images: 1 }) },
		);
	});
	const credential = await oauth.refresh(fakeCredential({ availableModelIds: ids }), AbortSignal.timeout(5_000));
	assert.deepEqual(credential.imageLimits, {
		codex: { maxBytes: 3_145_728, maxImages: 1 },
		"bytes-only": { maxBytes: 1_048_576 },
		"count-only": { maxImages: 5 },
	});
});

test("Pi resizes images for every variant to the credential's vision limits", async () => {
	const { provider, credentials, models } = setup();
	const luna = "gpt-6-luna";
	const native = builtinProviders().find((entry) => entry.id === "github-copilot");
	const builtin = native?.getModels().find(({ id }) => id === luna);
	const builtinResize = builtin?.inputLimits?.images?.resize;
	assert.ok(builtinResize?.maxBytes);
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [luna, opus],
			chatCompletionsModelIds: [opus],
			webSocketModelIds: [luna],
			imageLimits: { [luna]: { maxBytes: 3_145_728, maxImages: 1 } },
		}),
	);
	await models.refresh({ allowNetwork: false });
	for (const id of [`${luna}-ws`, `${luna}-ws-long`]) {
		assert.deepEqual(models.getModel(provider.id, id)?.inputLimits, {
			images: { resize: { ...builtinResize, maxBytes: 3_145_728 }, maxPerMessage: 1 },
		});
	}
	// A model without vision limits keeps Pi's.
	const builtinOpus = native?.getModels().find(({ id }) => id === opus);
	assert.deepEqual(models.getModel(provider.id, opus)?.inputLimits, builtinOpus?.inputLimits);

	// A limit above Pi's default does not raise it.
	await credentials.modify(provider.id, async () =>
		fakeCredential({ availableModelIds: [luna], webSocketModelIds: [luna], imageLimits: { [luna]: { maxBytes: 20_000_000 } } }),
	);
	await models.refresh({ allowNetwork: false });
	assert.deepEqual(models.getModel(provider.id, `${luna}-ws`)?.inputLimits, builtin?.inputLimits);

	// A credential stored before this version keeps Pi's limits.
	await credentials.modify(provider.id, async () => fakeCredential({ availableModelIds: [luna], webSocketModelIds: [luna] }));
	await models.refresh({ allowNetwork: false });
	assert.deepEqual(models.getModel(provider.id, `${luna}-ws`)?.inputLimits, builtin?.inputLimits);
});

test("a built-in price counts only when it rounds down to the catalog's credits per batch, before a discount", async (t) => {
	const luna = "gpt-6-luna";
	const native = builtinProviders().find((entry) => entry.id === "github-copilot");
	const builtin = native?.getModels().find(({ id }) => id === luna);
	assert.ok(builtin);
	assert.equal(builtin.cost.cacheWrite, 0.125);
	const perMillion = (cache_write_price: number) => ({
		batch_size: 1_000_000,
		default: { input_price: 10, output_price: 50, cache_price: 1, cache_write_price },
	});
	const halfOff = { discount_percent: 50, ends_at: "2999-01-01T00:00:00Z" };
	const cases = [
		{
			name: "12 credits per million: Pi's USD 0.125 is 12.5 credits",
			billing: { token_prices: perMillion(12) },
			cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
		},
		{
			name: "a long-context tier compares with Pi's rate for the same tier",
			billing: {
				token_prices: {
					batch_size: 1_000_000,
					default: { input_price: 10, output_price: 50, cache_price: 1, cache_write_price: 12, context_max: 272_000 },
					long_context: { input_price: 20, output_price: 75, cache_price: 2, cache_write_price: 25 },
				},
			},
			cost: {
				input: 0.1,
				output: 0.5,
				cacheRead: 0.01,
				cacheWrite: 0.125,
				tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
			},
		},
		{
			name: "24 credits per million at half price: Pi's 12.5 credits are not 24, so the catalog's USD 0.12 stands",
			billing: { token_prices: perMillion(24), promo: halfOff },
			cost: { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0.12 },
		},
		{
			name: "12 credits per million at half price: the discount halves Pi's exact USD 0.125",
			billing: { token_prices: perMillion(12), promo: halfOff },
			cost: { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0.0625 },
		},
		{
			name: "23 credits per two million: Pi's USD 0.125 is 25 credits per batch, so the catalog's USD 0.115 stands",
			billing: {
				token_prices: {
					batch_size: 2_000_000,
					default: { input_price: 20, output_price: 100, cache_price: 2, cache_write_price: 23 },
				},
			},
			cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.115 },
		},
	];
	for (const { name, billing, cost } of cases) {
		await t.test(name, async (t) => {
			const { provider, credentials, models } = setup();
			const oauth = provider.auth.oauth;
			assert.ok(oauth);
			t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
				const request = new Request(input, init);
				if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
				return catalogResponse({ ...modelEntry(luna, [modelPath]), billing });
			});
			const credential = await oauth.refresh(fakeCredential({ availableModelIds: [luna] }), AbortSignal.timeout(5_000));
			await credentials.modify(provider.id, async () => credential);
			await models.refresh({ allowNetwork: false });
			assert.deepEqual(models.getModel(provider.id, luna)?.cost, cost);
		});
	}
});

// Two entries of Copilot's /models (API version 2026-09-21, Business account, December 11, 2026), renamed to IDs
// that Pi's built-in catalog does not have.
const newClaude = "claude-nova-6";
const newWebSocket = "gpt-9-nova";
function discoveredCatalog() {
	const warning = [{ code: "client_version_deprecated", message: "Please update your client." }];
	return catalogResponse(
		{
			billing: {
				auto_discount: 0.1,
				token_prices: {
					batch_size: 1_000_000,
					default: { cache_read_price: 20, cache_write_1h_price: 800, cache_write_price: 500, input_price: 400, max_prompt_tokens: 200_000, output_price: 2000 },
					long_context: { cache_read_price: 20, cache_write_1h_price: 800, cache_write_price: 500, input_price: 400, max_prompt_tokens: 1_000_000, output_price: 2000 },
				},
			},
			capabilities: {
				family: newClaude,
				limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 128_000, max_prompt_tokens: 1_000_000, vision: { max_prompt_image_size: 3_145_728, max_prompt_images: 1 } },
				supports: { adaptive_thinking: true, reasoning_effort: ["low", "medium", "high", "xhigh", "max"], streaming: true, tool_calls: true, vision: true },
				type: "chat",
			},
			id: newClaude,
			model_picker_enabled: true,
			name: "Claude Nova 6",
			policy: { state: "enabled" },
			supported_endpoints: ["/v1/messages", "/chat/completions"],
			vendor: "Anthropic",
			warning_messages: warning,
		},
		{
			billing: {
				token_prices: {
					batch_size: 1_000_000,
					default: { cache_read_price: 10, cache_write_price: 250, input_price: 200, max_prompt_tokens: 272_000, output_price: 1000 },
					long_context: { cache_read_price: 20, cache_write_price: 500, input_price: 400, max_prompt_tokens: 1_050_000, output_price: 1500 },
				},
			},
			capabilities: {
				limits: { max_context_window_tokens: 1_050_000, max_output_tokens: 128_000, max_prompt_tokens: 1_050_000 },
				supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"], streaming: true, tool_calls: true, vision: false },
				type: "chat",
			},
			id: newWebSocket,
			model_picker_enabled: true,
			name: "GPT-9 Nova",
			supported_endpoints: ["/responses", "ws:/responses"],
			vendor: "OpenAI",
		},
		// Listed without prices, so the extension cannot bill it and leaves it out.
		{ ...modelEntry("unpriced-1", [modelPath]), name: "Unpriced", capabilities: { limits: { max_prompt_tokens: 8_000, max_output_tokens: 1_000 } } },
	);
}

test("a model Copilot's catalog lists and Pi's catalog does not still gets an entry", async (t) => {
	const { provider, credentials, models } = setup();
	const ids = [newClaude, newWebSocket, "unpriced-1"];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url === "https://api.github.com/copilot_internal/v2/token") return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		return discoveredCatalog();
	});
	const oauth = provider.auth.oauth;
	assert.ok(oauth);
	const credential = await oauth.refresh(fakeCredential({ availableModelIds: ids }), AbortSignal.timeout(5_000));
	await credentials.modify(provider.id, async () => credential);
	await models.refresh({ allowNetwork: false });
	const available = await models.getAvailable(provider.id);
	assert.deepEqual(available.map(({ id }) => id).sort(), [newClaude, `${newClaude}-long`, `${newWebSocket}-ws`, `${newWebSocket}-ws-long`]);

	const claudeEntry = available.find(({ id }) => id === newClaude);
	assert.partialDeepStrictEqual(claudeEntry, {
		name: "Claude Nova 6",
		api: "openai-completions",
		input: ["text", "image"],
		contextWindow: 200_000,
		maxTokens: 128_000,
		cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
		promptCache: { short: 300, long: 3600 },
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	});
	const ws = available.find(({ id }) => id === `${newWebSocket}-ws`);
	assert.partialDeepStrictEqual(ws, {
		name: "GPT-9 Nova (WebSocket)",
		api: "openai-responses",
		input: ["text"],
		contextWindow: 272_000,
		promptCache: { short: 1800 },
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	});

	// A request goes to the credential's endpoint with the catalog's ID, a declared effort and the long cache marks.
	assert.ok(claudeEntry);
	let sent: Record<string, unknown> | undefined;
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.url, `https://${catalogHost}/chat/completions`);
		assertCopilotIdentity(request.headers);
		sent = await request.json();
		const chunk = { id: "fake", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
	};
	const context: Context = { systemPrompt: "Be brief", messages: [{ role: "user", timestamp: 0, content: "Hi" }] };
	const reply = await models.completeSimple(claudeEntry, context, { fetch, reasoning: "xhigh", cacheRetention: "long" });
	assert.equal(reply.stopReason, "stop", reply.errorMessage);
	assert.partialDeepStrictEqual(sent, { model: newClaude, reasoning_effort: "xhigh" });
	assert.ok(JSON.stringify(sent).includes('"copilot_cache_control":{"type":"ephemeral","ttl":"1h"}'));
});

test("a login turns on the policy of a new model only when this provider can serve it", async (t) => {
	const { provider } = setup();
	const enabled: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		switch (request.url) {
			case "https://github.com/login/device/code":
				return Response.json({ device_code: "d", user_code: "u", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 60 });
			case "https://github.com/login/oauth/access_token":
				return Response.json({ access_token: "fake-github-token" });
			case "https://api.github.com/copilot_internal/v2/token":
				return tokenResponse(token);
			case `https://${catalogHost}/meta`: {
				const unconfigured = (id: string, endpoints: string[]) => ({ ...modelEntry(id, endpoints), policy: { state: "unconfigured" } });
				return catalogResponse(
					unconfigured("gpt-9-nova", ["/responses", "ws:/responses"]),
					unconfigured("messages-only-1", ["/v1/messages"]),
					unconfigured("denied-nova", [modelPath]),
				);
			}
			default: {
				const match = request.url.match(/\/models\/([^/]+)\/policy$/);
				assert.ok(match, `Unexpected request to ${request.url}`);
				enabled.push(match[1]);
				return new Response(null, { status: match[1] === "denied-nova" ? 403 : 200 });
			}
		}
	});
	const oauth = provider.auth.oauth;
	assert.ok(oauth);
	const result = await oauth.login({ prompt: async () => "", notify: () => {}, signal: AbortSignal.timeout(10_000) });
	assert.deepEqual(enabled, ["gpt-9-nova", "denied-nova"]);
	assert.deepEqual(result.webSocketModelIds, ["gpt-9-nova"]);
	assert.deepEqual(result.chatCompletionsModelIds, []);
});

test("after a refresh the provider lists only the entries the credential allows, as Pi applies no filter to it", async () => {
	const { provider, credentials, models } = setup();
	// Pi lists an extension provider's getModels() as is (provider-composer.js uses only a built-in provider's
	// filterModels), so the list itself must leave out what the account cannot call.
	await credentials.modify(provider.id, async () =>
		fakeCredential({
			availableModelIds: [claude, gemini, websocketOnly, chatAndResponses],
			chatCompletionsModelIds: [claude, gemini],
			webSocketModelIds: [websocketOnly, chatAndResponses],
		}),
	);
	await models.refresh({ allowNetwork: false });
	const listed = provider.getModels().map(({ id }) => id);
	assert.deepEqual(listed.sort(), (await models.getAvailable(provider.id)).map(({ id }) => id).sort());
	assert.ok(listed.includes(claude) && listed.includes(websocketAlias) && listed.includes(`${chatAndResponses}-ws`));
	// A model the account does not list, and the Chat Completions entry of a model served over Responses, are out.
	assert.ok(!listed.includes(disabled));
	assert.ok(!listed.includes(chatAndResponses));
	assert.ok(provider.catalogModels().some(({ id }) => id === disabled));

	await credentials.delete(provider.id);
	await models.refresh({ allowNetwork: false });
	assert.deepEqual(provider.getModels(), []);
});

test("Decisions requires a matching catalog row, stays out of chat, and follows refresh and denial", async (t) => {
	const { provider, credentials, models } = setup();
	const decision = "gpt-6-luna-decisions";
	const row = {
		id: decision, model_picker_enabled: false, capabilities: { type: "decisions" },
		supported_endpoints: ["/v1/decisions"],
	};
	const chat = {
		...modelEntry(websocketOnly, ["ws:/responses"]), name: "Astra",
		capabilities: { supports: { reasoning_effort: ["low", "high"] } },
	};
	let rows: unknown[] = [row];
	const urls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		urls.push(new URL(request.url).pathname);
		if (request.url.endsWith("/token")) return tokenResponse(token);
		assert.equal(request.url, `https://${catalogHost}/meta`);
		return Response.json({ models: { data: [chat, ...rows] } });
	});
	const oauth = provider.auth.oauth!;
	const renew = async () => {
		const fresh = await oauth.refresh(fakeCredential(), AbortSignal.timeout(5000));
		await credentials.modify(provider.id, async () => fresh);
		await models.refresh({ allowNetwork: false });
		assert.equal(urls.splice(0).length, 2);
		assert.equal(models.getModel(provider.id, decision), undefined);
		assert.equal((await models.getAvailable(provider.id)).some((m) => m.id === decision), false);
		assert.equal(provider.fusionModels().has(decision), false);
		return (await models.getAvailableOfType("classifier", provider.id)).map((m) => m.id);
	};
	assert.deepEqual(await renew(), [decision]);
	const ws = models.getModel(provider.id, websocketAlias)!;
	assert.deepEqual(provider.automaticLevels(ws), ["low", "high"]);
	assert.deepEqual(provider.automaticLevels(models.getModel(provider.id, `${websocketAlias}-long`)!), ["low", "high"]);
	const disabled = { ...row, policy: { state: "disabled" } };
	for (const unavailable of [
		[], [disabled, row], [row, disabled], [{ ...row, policy: { state: "unconfigured" } }],
		[{ ...row, supported_endpoints: ["/v1/systemone"] }], [{ ...row, capabilities: { type: "chat" } }],
	]) {
		rows = unavailable;
		assert.deepEqual(await renew(), []);
		assert.deepEqual(provider.automaticLevels(ws), []);
	}
	rows = [row];
	assert.deepEqual(await renew(), [decision]);
	await credentials.delete(provider.id);
	await models.refresh({ allowNetwork: false });
	assert.equal(models.getModelOfType("classifier", provider.id, decision), undefined);
});

test("an abandoned catalog publication cannot make a classifier available", async () => {
	const { provider } = setup();
	const credential = fakeCredential({ availableClassifierModelIds: ["gpt-6-luna-decisions"] });
	await provider.refreshModels({
		credential, signal: AbortSignal.timeout(5000), allowNetwork: false, publish: async () => false,
	});
	assert.ok(provider.getAllModels);
	assert.ok(!provider.getAllModels().some((model) => model.type === "classifier"));
});
