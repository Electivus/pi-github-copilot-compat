import assert from "node:assert/strict";
import { test } from "node:test";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { copilotBaseUrl, copilotOAuth, readAccountModels } from "./auth.ts";

type FetchInput = Parameters<typeof fetch>[0];

const identity = ["GitHubCopilotChat/0.35.0", "vscode/1.107.0", "copilot-chat/0.35.0", "vscode-chat"];
const identityOf = (headers: Headers) =>
	["User-Agent", "Editor-Version", "Editor-Plugin-Version", "Copilot-Integration-Id"].map((name) => headers.get(name));

const token = "tid=fake;exp=1;proxy-ep=proxy.business.githubcopilot.test;";
const oauth = copilotOAuth("Copilot", (item) => item.id !== "unknown-model");

function interaction(answer: string, events: unknown[] = []) {
	return { prompt: async () => answer, notify: (event: unknown) => void events.push(event), signal: AbortSignal.timeout(10_000) };
}

function deviceCode(overrides?: Record<string, unknown>) {
	return Response.json({
		device_code: "fake-device",
		user_code: "ABCD-1234",
		verification_uri: "https://github.com/login/device",
		interval: 1,
		expires_in: 60,
		...overrides,
	});
}

test("a renewal mints with the GitHub token and the Copilot identity, and keeps the credential's shape", async (t) => {
	const seen: Request[] = [];
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		seen.push(request);
		if (request.url === "https://api.approved.ghe.test/copilot_internal/v2/token") {
			return Response.json({ token, expires_at: 2_000_000_000 });
		}
		if (request.url === "https://api.business.githubcopilot.test/meta") {
			return Response.json({
				models: { data: [
					{ id: "picked", model_picker_enabled: true, policy: { state: "enabled" } },
					{ id: "hidden", model_picker_enabled: false, policy: { state: "enabled" } },
				] },
			});
		}
		assert.fail(`Unexpected request to ${request.url}`);
	});
	// A credential as Pi's built-in login or an earlier version of this extension stored it.
	const stored: OAuthCredential = {
		type: "oauth",
		refresh: "ghu_fake",
		access: "old",
		expires: 0,
		enterpriseUrl: "approved.ghe.test",
		availableModelIds: [],
	};
	const renewed = await oauth.refresh(stored, AbortSignal.timeout(5_000));
	assert.deepEqual(renewed, {
		type: "oauth",
		refresh: "ghu_fake",
		access: token,
		expires: 2_000_000_000_000 - 5 * 60 * 1_000,
		enterpriseUrl: "approved.ghe.test",
		availableModelIds: ["picked"],
	});
	assert.equal(seen.length, 2);
	const [mint, models] = seen;
	assert.equal(mint.headers.get("Authorization"), "Bearer ghu_fake");
	assert.deepEqual(identityOf(mint.headers), identity);
	assert.equal(models.headers.get("Authorization"), `Bearer ${token}`);
	assert.equal(models.headers.get("X-GitHub-Api-Version"), "2026-09-21");
	assert.deepEqual(identityOf(models.headers), identity);
	assert.deepEqual(await oauth.toAuth(renewed), { apiKey: token, baseUrl: "https://api.business.githubcopilot.test" });
});

test("a renewal fails when the mint does", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response("Bad credentials", { status: 401, statusText: "Unauthorized" }));
	const stored: OAuthCredential = { type: "oauth", refresh: "ghu_revoked", access: "old", expires: 0 };
	await assert.rejects(oauth.refresh(stored, AbortSignal.timeout(5_000)), /401 Unauthorized/);
});

test("the base URL comes from the token's proxy-ep, then the Enterprise domain, then the Individual endpoint", () => {
	assert.equal(copilotBaseUrl(token, "approved.ghe.test"), "https://api.business.githubcopilot.test");
	assert.equal(copilotBaseUrl("tid=fake;", "approved.ghe.test"), "https://copilot-api.approved.ghe.test");
	assert.equal(copilotBaseUrl("tid=fake;", undefined), "https://api.individual.githubcopilot.com");
});

test("the picker list skips disabled models and models without tools, and only known models get their policy set", () => {
	const data = [
		{ id: "on", model_picker_enabled: true, policy: { state: "enabled" } },
		{ id: "off", model_picker_enabled: true, policy: { state: "disabled" } },
		{ id: "no-tools", model_picker_enabled: true, capabilities: { supports: { tool_calls: false } } },
		{ id: "ask", model_picker_enabled: true, policy: { state: "unconfigured" } },
		{ id: "unknown-model", model_picker_enabled: true, policy: { state: "unconfigured" } },
		{ id: "unpicked", model_picker_enabled: false, policy: { state: "unconfigured" } },
		{ id: "decide", model_picker_enabled: true, capabilities: { type: "decisions" }, policy: { state: "unconfigured" } },
		{ id: "ready", model_picker_enabled: true, capabilities: { type: "decisions" }, policy: { state: "enabled" } },
	];
	const knows = (item: Record<string, unknown>) => item.id !== "unknown-model";
	assert.deepEqual(readAccountModels({ data }, false, knows), {
		availableModelIds: ["on", "ask", "unknown-model"],
		policyModelIds: ["ask"],
	});
	// An Individual account that marks nothing for the picker falls back to the enabled policies.
	const unmarked = data.map((item) => ({ ...item, model_picker_enabled: false }));
	assert.deepEqual(readAccountModels({ data: unmarked }, true, knows), {
		availableModelIds: ["on"],
		policyModelIds: ["ask", "unpicked"],
	});
	const conflicting = [
		...data,
		{ id: "ask", policy: { state: "disabled" } },
		{ id: "on", capabilities: { supports: { tool_calls: false } } },
	];
	for (const rows of [conflicting, conflicting.toReversed()]) {
		assert.deepEqual(readAccountModels({ data: rows }, false, knows), {
			availableModelIds: ["unknown-model"],
			policyModelIds: [],
		});
	}
	assert.throws(() => readAccountModels({}, false, knows), /Invalid Copilot models response/);
});

test("a login refuses a verification URL that is not http or https", async (t) => {
	t.mock.method(globalThis, "fetch", async () => deviceCode({ verification_uri: "file:///etc/passwd" }));
	await assert.rejects(oauth.login(interaction("")), /Untrusted verification_uri/);
});

test("a login follows slow_down's interval, enables unconfigured models and reports a denied device flow", async (t) => {
	const polls: number[] = [];
	let denied = false;
	t.mock.method(globalThis, "fetch", async (input: FetchInput, init?: RequestInit) => {
		const request = new Request(input, init);
		switch (request.url) {
			case "https://github.com/login/device/code":
				assert.equal((await request.formData()).get("client_id"), "Iv1.b507a08c87ecfe98");
				return deviceCode();
			case "https://github.com/login/oauth/access_token":
				polls.push(Date.now());
				if (denied) return Response.json({ error: "access_denied", error_description: "The user said no" });
				return polls.length === 1
					? Response.json({ error: "slow_down", interval: 1 })
					: Response.json({ access_token: "ghu_fake" });
			case "https://api.github.com/copilot_internal/v2/token":
				return Response.json({ token, expires_at: 2_000_000_000 });
			case "https://api.business.githubcopilot.test/meta":
				return Response.json({
					models: { data: [
						{ id: "on", model_picker_enabled: true, policy: { state: "enabled" } },
						{ id: "ask", model_picker_enabled: true, policy: { state: "unconfigured" } },
					] },
				});
			case "https://api.business.githubcopilot.test/models/ask/policy":
				assert.equal(request.method, "POST");
				assert.deepEqual(await request.json(), { state: "enabled" });
				assert.deepEqual(identityOf(request.headers), identity);
				return new Response(null, { status: 200 });
			default:
				assert.fail(`Unexpected request to ${request.url}`);
		}
	});
	const events: unknown[] = [];
	const credential = await oauth.login(interaction("", events));
	assert.deepEqual(credential.availableModelIds, ["on", "ask"]);
	assert.equal(credential.refresh, "ghu_fake");
	assert.equal(credential.enterpriseUrl, undefined);
	assert.equal(polls.length, 2);
	assert.ok(polls[1] - polls[0] >= 950, `${polls[1] - polls[0]} ms between polls`);
	assert.partialDeepStrictEqual(events, [
		{ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device" },
		{ type: "progress", message: "Enabling models..." },
	]);

	denied = true;
	await assert.rejects(oauth.login(interaction("")), /Device flow failed: access_denied: The user said no/);
});
