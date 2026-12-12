import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AssistantMessage,
	type Context,
	createModels,
	InMemoryCredentialStore,
	isContextOverflow,
	isRetryableAssistantError,
	type OAuthCredential,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension, { createCopilotCompatProvider, QUOTA_STATUS_KEY } from "./index.ts";
import { formatQuota, formatStatus, hintForStatus, nanoAiuFromStreamEvent, quotaFromHeaders, quotaFromStreamEvent, SessionSpend, USAGE_ENTRY, withHint } from "./quota.ts";

const claude = "claude-sonnet-4.6";
const catalogHost = "api.business.githubcopilot.test";
const token = `tid=fake;proxy-ep=${catalogHost.replace("api.", "proxy.")};`;

function credential(): OAuthCredential {
	return {
		type: "oauth",
		access: token,
		refresh: "fake-github-token",
		expires: Date.now() + 60 * 60 * 1000,
		availableModelIds: [claude],
		chatCompletionsModelIds: [claude],
	};
}

// The header VS Code's chatQuotaService reads, in the format it parses.
const premium = "ent=300&ov=0.0&ovPerm=false&rem=58.3&rst=2027-01-01T00:00:00Z";

test("the allowance comes from Copilot's quota header or the WebSocket's completed frame", () => {
	assert.deepEqual(quotaFromHeaders({ "X-Quota-Snapshot-Premium_Interactions": premium }), {
		kind: "premium_interactions",
		entitlement: 300,
		percentRemaining: 58.3,
		overage: 0,
		overagePermitted: false,
		resets: "2027-01-01",
	});
	assert.equal(
		formatQuota(quotaFromHeaders({ "x-quota-snapshot-premium_interactions": premium })!),
		"Copilot 58.3% of 300 premium requests left · resets 2027-01-01",
	);
	assert.equal(
		formatQuota(quotaFromHeaders({ "x-quota-snapshot-chat": "ent=-1&rem=100" })!),
		"Copilot chat messages unlimited",
	);
	assert.equal(
		formatQuota(quotaFromHeaders({ "x-quota-snapshot-premium_models": "ent=300&rem=0&ov=12&ovPerm=true" })!),
		"Copilot 0% of 300 premium requests left · 12 paid beyond it",
	);
	const frame = {
		type: "response.completed",
		copilot_quota_snapshots: {
			premium_interactions: { entitlement: "1500", percent_remaining: 7, overage_permitted: true, overage_count: 0 },
		},
	};
	assert.equal(formatQuota(quotaFromStreamEvent(frame)!), "Copilot 7% of 1500 premium requests left");
	// Anything that does not fit is dropped whole rather than shown.
	for (const bad of ["ent=300&rem=101", "ent=x&rem=5", "ent=-2&rem=5", "ent=300", "ent=300&rem=5&rst=soon", "ent=3&rem=5&ovPerm=1"]) {
		assert.equal(quotaFromHeaders({ "x-quota-snapshot-premium_interactions": bad }), undefined, bad);
	}
	assert.equal(quotaFromHeaders({}), undefined);
	assert.equal(quotaFromStreamEvent({ ...frame, type: "response.output_text.delta" }), undefined);
	assert.equal(quotaFromStreamEvent({ type: "response.completed" }), undefined);
	const { type: _type, ...chunk } = frame;
	assert.equal(formatQuota(quotaFromStreamEvent({ choices: [], ...chunk })!), "Copilot 7% of 1500 premium requests left");
});

// Pi retries, stops, or compacts from the error text alone, so a hint must not change any of those decisions.
test("a hint never changes whether Pi retries or compacts after the error", () => {
	const bodies = [
		"",
		' {"error":{"message":"quota exceeded","code":"quota_exceeded"}}',
		' {"error":{"message":"Sorry, you have been rate-limited.","code":"user_model_rate_limited"}}',
		' {"error":{"message":"prompt token count of 200000 exceeds the limit of 128000"}}',
		" Unauthorized",
		" Forbidden",
	];
	for (const status of [400, 401, 402, 403, 404, 413, 422, 429, 500, 502, 503]) {
		for (const body of bodies) {
			const message = { stopReason: "error", errorMessage: `${status}${body}`, usage: { input: 0, output: 0, cacheRead: 0 } };
			const hinted = { ...message, errorMessage: withHint(message.errorMessage, status) };
			const decide = (m: typeof message) => [
				isRetryableAssistantError(m as unknown as AssistantMessage),
				isContextOverflow(m as unknown as AssistantMessage),
			];
			assert.deepEqual(decide(hinted), decide(message), hinted.errorMessage);
		}
	}
	assert.equal(hintForStatus(200), undefined);
	assert.equal(withHint("500 boom", 500), "500 boom");
});

test("a Chat Completions error names what to do for the status Copilot answered", async () => {
	const provider = createCopilotCompatProvider();
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider(provider);
	await credentials.modify(provider.id, async () => credential());
	const model = models.getModel(provider.id, claude);
	assert.ok(model);
	const context: Context = { messages: [{ role: "user", timestamp: 0, content: "Hello" }] };
	const answer =
		(status: number): typeof globalThis.fetch =>
		async () =>
			new Response(JSON.stringify({ error: { message: "nope", code: "some_code" } }), {
				status,
				headers: { "Content-Type": "application/json" },
			});
	for (const status of [401, 402, 403, 429]) {
		const seen: number[] = [];
		const onResponse = ({ status }: { status: number }) => {
			seen.push(status);
		};
		for (const reply of [
			await models.complete(model, context, { fetch: answer(status), maxRetries: 0, onResponse }),
			await models.completeSimple(model, context, { fetch: answer(status), maxRetries: 0, onResponse }),
		]) {
			assert.equal(reply.stopReason, "error");
			assert.ok(reply.errorMessage?.endsWith(`\n${hintForStatus(status)}`), reply.errorMessage);
		}
		// The caller's own hook still sees each response.
		assert.deepEqual(seen, [status, status]);
	}
	const plain = await models.complete(model, context, { fetch: answer(400), maxRetries: 0 });
	assert.equal(plain.stopReason, "error");
	assert.ok(!plain.errorMessage?.includes("\n"), plain.errorMessage);
});

test("the footer shows the allowance of this provider's replies and clears on another provider", () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerFlag() {},
		registerCommand() {},
		getFlag: () => false,
		registerProvider() {},
		registerVirtualModel() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, handler);
		},
	};
	extension(pi as unknown as ExtensionAPI);
	const statuses: (string | undefined)[] = [];
	const ctx = (provider: string) => ({
		hasUI: true,
		model: { provider },
		sessionManager: { getSessionId: () => "session", getEntries: () => [] },
		ui: {
			theme: { fg: (color: string, text: string) => `${color}:${text}` },
			setStatus(key: string, text: string | undefined) {
				assert.equal(key, QUOTA_STATUS_KEY);
				statuses.push(text);
			},
		},
	});
	const response = { headers: { "x-quota-snapshot-premium_interactions": premium } };
	handlers.get("after_provider_response")?.(response, ctx("github-copilot"));
	handlers.get("after_provider_response")?.(response, ctx("github-copilot-compat"));
	handlers.get("after_provider_response")?.({ headers: {} }, ctx("github-copilot-compat"));
	const frame = {
		type: "response.completed",
		copilot_quota_snapshots: { premium_interactions: { entitlement: "300", percent_remaining: 4, overage_permitted: false } },
	};
	handlers.get("provider_stream_event")?.({ provider: "github-copilot", data: frame }, ctx("github-copilot"));
	handlers.get("provider_stream_event")?.({ provider: "github-copilot-compat", data: frame }, ctx("github-copilot-compat"));
	handlers.get("model_select")?.({ model: { provider: "anthropic", id: "x" } }, ctx("anthropic"));
	assert.deepEqual(statuses, [
		"dim:Copilot 58.3% of 300 premium requests left · resets 2027-01-01",
		"warning:Copilot 4% of 300 premium requests left",
		undefined,
	]);
});

// The frame Copilot sent on 2026-12-11 to a Copilot Business account billed by token, trimmed to the fields read here.
const businessFrame = (totalNanoAiu: number, id = "resp_fake") => ({
	type: "response.completed",
	response: { id, status: "completed" },
	copilot_quota_snapshots: {
		premium_interactions: {
			entitlement: "-1",
			percent_remaining: 100,
			quota_remaining: -1,
			overage_permitted: true,
			overage_count: 0,
			reset_date: "2027-01-01T00:00:00Z",
		},
	},
	copilot_usage: { total_nano_aiu: totalNanoAiu, token_details: [] },
});

test("an account without a fixed allowance sees what each session's replies cost move with every reply", () => {
	assert.equal(nanoAiuFromStreamEvent(businessFrame(22_225_000)), 22_225_000);
	// The last Chat Completions chunk lists copilot_usage next to usage, without a type.
	assert.equal(nanoAiuFromStreamEvent({ choices: [], usage: {}, copilot_usage: { total_nano_aiu: 5 } }), 5);
	assert.equal(nanoAiuFromStreamEvent({ type: "response.output_text.delta", copilot_usage: { total_nano_aiu: 5 } }), undefined);
	assert.equal(nanoAiuFromStreamEvent({ copilot_usage: { total_nano_aiu: -1 } }), undefined);
	assert.equal(formatStatus(undefined, 0), undefined);

	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const entries: unknown[] = [];
	const pi = {
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		registerFlag() {},
		registerCommand() {},
		getFlag: () => false,
		registerProvider() {},
		registerVirtualModel() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, handler);
		},
	};
	extension(pi as unknown as ExtensionAPI);
	const statuses: (string | undefined)[] = [];
	const ctx = (session: string) => ({
		hasUI: true,
		model: { provider: "github-copilot-compat" },
		sessionManager: { getSessionId: () => session, getEntries: () => entries },
		ui: { theme: { fg: (_color: string, text: string) => text }, setStatus: (_key: string, text?: string) => statuses.push(text) },
	});
	const reply = (data: unknown, session: string) =>
		handlers.get("provider_stream_event")?.({ provider: "github-copilot-compat", api: "openai-responses", data }, ctx(session));
	reply(businessFrame(22_225_000), "a");
	reply(businessFrame(1_500_000_000, "resp_second"), "a");
	reply({ id: "chat_id", choices: [], usage: {}, copilot_usage: { total_nano_aiu: 3_000_000 } }, "b");
	reply({ type: "response.output_text.delta", delta: "ok" }, "a");
	// Switching back to a session shows its own total before its next reply.
	handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, ctx("a"));
	assert.deepEqual(statuses, [
		"Copilot premium requests unlimited · 0.02 AIU this session",
		"Copilot premium requests unlimited · 1.52 AIU this session",
		"Copilot premium requests unlimited · <0.01 AIU this session",
		"Copilot premium requests unlimited · 1.52 AIU this session",
	]);
});

test("a session without a reported allowance or cost clears the line", () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		registerFlag() {},
		registerCommand() {},
		getFlag: () => false,
		registerProvider() {},
		registerVirtualModel() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, handler);
		},
	};
	extension(pi as unknown as ExtensionAPI);
	const statuses: (string | undefined)[] = [];
	const ctx = {
		hasUI: true,
		model: { provider: "github-copilot-compat" },
		sessionManager: { getSessionId: () => "new", getEntries: () => [] },
		ui: { theme: { fg: (_color: string, text: string) => text }, setStatus: (_key: string, text?: string) => statuses.push(text) },
	};
	handlers.get("session_start")?.({ type: "session_start", reason: "new" }, ctx);
	assert.deepEqual(statuses, [undefined]);
});

const provider = "github-copilot-compat";
const chatApi = "openai-completions";
const wsApi = "openai-responses";

function usageHarness(entries: unknown[], failWrite = false) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	extension({
		registerFlag() {},
		registerCommand() {},
		getFlag: () => false,
		registerProvider() {},
		registerVirtualModel() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => void) {
			handlers.set(name, handler);
		},
		appendEntry(customType: string, data: unknown) {
			if (failWrite) throw new Error("disk full");
			entries.push({ type: "custom", customType, data });
		},
	} as unknown as ExtensionAPI);
	const statuses: (string | undefined)[] = [];
	const ctx = {
		model: { provider },
		hasUI: true,
		sessionManager: { getSessionId: () => "parent-session", getEntries: () => entries },
		ui: { theme: { fg: (_color: string, text: string) => text }, setStatus: (_key: string, text?: string) => statuses.push(text) },
	};
	function emit(name: string, event: unknown) {
		const handler = handlers.get(name);
		assert.ok(handler, name);
		handler(event, ctx);
	}
	return {
		ctx, statuses, emit,
		end(api: string, responseId?: string, stopReason = "stop") {
			emit("message_end", { message: { role: "assistant", provider, api, responseId, stopReason } });
		},
	};
}

test("headless replies survive restart, tree navigation and compaction without counting replays or a fork's parent", () => {
	const entries: unknown[] = [];
	const first = usageHarness(entries);
	first.ctx.hasUI = false;
	const id = "same_response_id";
	const chat = { provider, api: chatApi, data: { id, copilot_usage: { total_nano_aiu: 500_000_000 } } };
	const ws = { provider, api: wsApi, data: businessFrame(250_000_000, id) };
	first.emit("provider_stream_event", { ...chat, provider: "another-provider" });
	assert.equal(entries.length, 0);
	first.emit("provider_stream_event", chat);
	first.emit("provider_stream_event", chat);
	first.end(chatApi, id, "toolUse");
	first.emit("provider_stream_event", ws);
	first.end(wsApi, id);
	assert.equal(entries.length, 2);
	assert.deepEqual(first.statuses, []);
	assert.doesNotMatch(JSON.stringify(entries), /same_response_id|parent-session|premium_interactions/);
	entries.push(entries[0], { type: "compaction" });
	const resumed = usageHarness(entries);
	resumed.emit("session_start", { reason: "resume" });
	assert.equal(resumed.statuses.at(-1), "0.75 AIU this session");
	resumed.emit("provider_stream_event", chat);
	resumed.end(chatApi, id);
	assert.equal(entries.length, 4);
	resumed.emit("model_select", { model: { provider: "another-provider" } });
	assert.equal(resumed.statuses.at(-1), undefined);
	resumed.emit("model_select", { model: { provider } });
	assert.equal(resumed.statuses.at(-1), "0.75 AIU this session");
	resumed.ctx.sessionManager.getSessionId = () => "child-session";
	resumed.emit("session_start", { reason: "fork" });
	assert.equal(resumed.statuses.at(-1), undefined);
	resumed.emit("provider_stream_event", chat);
	assert.equal(resumed.statuses.at(-1), "0.50 AIU this session");
	assert.equal(entries.length, 5);
	assert.equal(new SessionSpend("parent-session", entries).total, 750_000_000);
});

test("missing usage marks the saved subtotal once, while zero cost, errors and cancellation do not", () => {
	const entries: unknown[] = [];
	const first = usageHarness(entries);
	first.end(chatApi, undefined, "error");
	first.end(wsApi, undefined, "aborted");
	first.emit("message_end", { message: { role: "assistant", provider: "other" } });
	first.emit("message_end", { message: { role: "user" } });
	assert.equal(entries.length, 0);
	const data = { id: "free", copilot_usage: { total_nano_aiu: 0 } };
	first.emit("provider_stream_event", { provider, api: chatApi, data });
	first.end(chatApi, "free");
	assert.equal(entries.length, 1);
	assert.equal(first.statuses.at(-1), undefined);
	first.end(chatApi, "unreported");
	first.end(chatApi);
	assert.equal(entries.length, 2);
	assert.equal(first.statuses.at(-1), "Copilot session cost unavailable");
	const resumed = usageHarness(entries);
	resumed.emit("session_start", { reason: "resume" });
	assert.equal(resumed.statuses.at(-1), "Copilot session cost unavailable");
	resumed.emit("provider_stream_event", { provider, api: wsApi, data: businessFrame(123_000_000) });
	assert.match(resumed.statuses.at(-1)!, /0\.12 AIU this session \(partial\)$/);
	assert.equal(entries.length, 3);
});

test("ambiguous replies and corrupt entries cannot inflate a saved total", () => {
	const saved = new SessionSpend("s", []);
	const entry = saved.observe(chatApi, { id: "a" }, 7);
	assert.ok(entry && "call" in entry);
	const custom = (data: unknown) => ({ type: "custom", customType: USAGE_ENTRY, data });
	for (const invalid of [{ nano: -1 }, { nano: 1.2 }, { nano: Number.MAX_SAFE_INTEGER + 1 }, { call: "bad" }]) {
		const replay = new SessionSpend("s", [custom({ ...entry, ...invalid })]);
		assert.equal(replay.total, 0);
		assert.equal(replay.partial, true);
	}
	const replay = new SessionSpend("s", [custom(entry), custom({ ...entry, nano: 42 })]);
	assert.equal(replay.total, 7);
	assert.equal(replay.partial, true);
	assert.deepEqual(saved.observe(chatApi, { id: "a" }, 9), { scope: entry.scope, partial: true });
	assert.equal(saved.total, 7);
	const anonymous = new SessionSpend("s", []);
	assert.deepEqual(anonymous.observe(wsApi, { response: {} }, 7), { scope: entry.scope, partial: true });
	assert.equal(anonymous.total, 0);
});

test("a session write error leaves the live subtotal available and does not interrupt a reply", () => {
	const harness = usageHarness([], true);
	harness.emit("provider_stream_event", { provider, api: wsApi, data: businessFrame(130_000_000) });
	harness.end(wsApi, "resp_fake");
	assert.match(harness.statuses.at(-1)!, /0\.13 AIU this session \(partial\)$/);
});
