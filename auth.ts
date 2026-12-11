// Sign-in to GitHub Copilot: GitHub's device flow, then a Copilot token minted from the GitHub token. The OAuth app,
// the requests and the stored credential match Pi 1.9.1's built-in github-copilot login, so a credential saved by an
// earlier version of this extension keeps working.

import { setTimeout as sleep } from "node:timers/promises";
import type { ModelAuth, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { COPILOT_HEADERS } from "./identity.ts";

// The OAuth app Pi's built-in login uses. Its GitHub tokens mint Copilot tokens for `vscode-chat`.
const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const MODELS_API_VERSION = "2026-06-01";
const DEFAULT_BASE_URL = "https://api.individual.githubcopilot.com";
const REQUEST_TIMEOUT_MS = 5_000;
// Pi treats a Copilot token as expired five minutes before Copilot does, so a request never carries a dying token.
const EXPIRY_MARGIN_MS = 5 * 60 * 1_000;

// RFC 8628: poll every `interval` seconds (5 when absent), and 5 seconds slower after each `slow_down`.
const DEFAULT_POLL_SECONDS = 5;
const MIN_POLL_MS = 1_000;
const SLOW_DOWN_STEP_MS = 5_000;

type RetryPolicy = { maxRetries: number; maxElapsedMs: number };
const LOGIN_RETRIES: RetryPolicy = { maxRetries: 2, maxElapsedMs: 5_000 };
const NO_RETRIES: RetryPolicy = { maxRetries: 0, maxElapsedMs: 0 };

type DeviceCode = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	intervalSeconds?: number;
	expiresInSeconds: number;
};

// What a sign-in or a renewal learns from /models: the IDs the picker may show, and the models whose policy the
// account has not set yet.
type AccountModels = { availableModelIds: string[]; policyModelIds: string[] };

export type CopilotCredential = OAuthCredential & {
	enterpriseUrl?: string;
	availableModelIds: string[];
};

// `knows` limits the models whose policy a sign-in turns on to those this provider can serve. It gets the model's
// entry in /models.
export type KnowsModel = (item: Record<string, unknown>) => boolean;

export function copilotOAuth(name: string, knows: KnowsModel): OAuthAuth {
	return {
		name,
		isSubscription: true,
		login: (interaction) => login(interaction, knows),
		refresh: (credential, signal) => renew(credential.refresh, enterpriseDomain(credential), signal, knows),
		toAuth: async (credential): Promise<ModelAuth> => ({
			apiKey: credential.access,
			baseUrl: copilotBaseUrl(credential.access, enterpriseDomain(credential)),
		}),
	};
}

async function login(interaction: ProviderAuthInteraction, knows: KnowsModel) {
	const { signal } = interaction;
	const input = await interaction.prompt({
		type: "text",
		message: "GitHub Enterprise URL/domain (blank for github.com)",
		placeholder: "company.ghe.com",
	});
	if (signal.aborted) throw new Error("Login cancelled");
	const enterprise = normalizeDomain(input) ?? undefined;
	if (input.trim() && !enterprise) throw new Error("Invalid GitHub Enterprise URL/domain");
	const domain = enterprise ?? "github.com";
	const device = await startDeviceFlow(domain, signal);
	interaction.notify({
		type: "device_code",
		userCode: device.userCode,
		verificationUri: device.verificationUri,
		intervalSeconds: device.intervalSeconds,
		expiresInSeconds: device.expiresInSeconds,
	});
	const githubToken = await pollForGitHubToken(domain, device, signal);
	const credential = await mint(githubToken, enterprise, signal);
	const models = await accountModels(credential.access, enterprise, signal, LOGIN_RETRIES, knows);
	let enabled: string[] = [];
	if (models.policyModelIds.length > 0) {
		interaction.notify({ type: "progress", message: "Enabling models..." });
		enabled = await enableModels(credential.access, models.policyModelIds, enterprise, signal);
	}
	return { ...credential, availableModelIds: [...new Set([...models.availableModelIds, ...enabled])] };
}

async function renew(
	githubToken: string,
	enterprise: string | undefined,
	signal: AbortSignal,
	knows: KnowsModel,
): Promise<CopilotCredential> {
	const credential = await mint(githubToken, enterprise, signal);
	const { availableModelIds } = await accountModels(credential.access, enterprise, signal, NO_RETRIES, knows);
	return { ...credential, availableModelIds };
}

async function startDeviceFlow(domain: string, signal: AbortSignal): Promise<DeviceCode> {
	const data = asRecord(
		await fetchJson(`https://${domain}/login/device/code`, {
			method: "POST",
			headers: formHeaders(),
			body: new URLSearchParams({ client_id: CLIENT_ID, scope: "read:user" }),
			signal,
		}),
	);
	const { device_code, user_code, verification_uri, interval, expires_in } = data ?? {};
	if (
		typeof device_code !== "string" ||
		typeof user_code !== "string" ||
		typeof verification_uri !== "string" ||
		(interval !== undefined && typeof interval !== "number") ||
		typeof expires_in !== "number"
	) {
		throw new Error("Invalid device code response fields");
	}
	// Pi opens this URL with the platform handler, which would also launch `file:` or a custom protocol.
	const verificationUri = trustedHttpUrl(verification_uri);
	if (!verificationUri) throw new Error("Untrusted verification_uri in device code response");
	return { deviceCode: device_code, userCode: user_code, verificationUri, intervalSeconds: interval, expiresInSeconds: expires_in };
}

async function pollForGitHubToken(domain: string, device: DeviceCode, signal: AbortSignal): Promise<string> {
	const deadline = Date.now() + device.expiresInSeconds * 1_000;
	let intervalMs = Math.max(MIN_POLL_MS, Math.floor((device.intervalSeconds ?? DEFAULT_POLL_SECONDS) * 1_000));
	let slowDowns = 0;
	for (;;) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		await cancellable(sleep(Math.min(intervalMs, remaining), undefined, { signal }), signal);
		const raw = asRecord(
			await fetchJson(`https://${domain}/login/oauth/access_token`, {
				method: "POST",
				headers: formHeaders(),
				body: new URLSearchParams({
					client_id: CLIENT_ID,
					device_code: device.deviceCode,
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				}),
				signal,
			}),
		);
		if (typeof raw?.access_token === "string") return raw.access_token;
		const error = raw?.error;
		if (typeof error !== "string") throw new Error("Invalid device token response");
		if (error === "authorization_pending") continue;
		if (error === "slow_down") {
			slowDowns += 1;
			// GitHub names the new minimum interval. Trusting it over a client-side count keeps a drifting clock
			// (WSL, VMs) from polling early forever.
			const next = raw?.interval;
			intervalMs =
				typeof next === "number" && Number.isFinite(next) && next > 0
					? Math.max(MIN_POLL_MS, Math.floor(next * 1_000))
					: intervalMs + SLOW_DOWN_STEP_MS;
			continue;
		}
		const description = typeof raw?.error_description === "string" ? `: ${raw.error_description}` : "";
		throw new Error(`Device flow failed: ${error}${description}`);
	}
	throw new Error(
		slowDowns > 0
			? "Device flow timed out after one or more slow_down responses. This is often caused by clock drift in WSL or VM environments. Please sync or restart the VM clock and try again."
			: "Device flow timed out",
	);
}

// Exchanges the GitHub token for a Copilot token. The GitHub token is the credential's `refresh`.
async function mint(githubToken: string, enterprise: string | undefined, signal: AbortSignal) {
	const raw = asRecord(
		await fetchJson(`https://api.${enterprise ?? "github.com"}/copilot_internal/v2/token`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${githubToken}`, ...COPILOT_HEADERS },
			signal,
		}),
	);
	if (typeof raw?.token !== "string" || typeof raw.expires_at !== "number") {
		throw new Error("Invalid Copilot token response fields");
	}
	return {
		type: "oauth" as const,
		refresh: githubToken,
		access: raw.token,
		expires: raw.expires_at * 1_000 - EXPIRY_MARGIN_MS,
		enterpriseUrl: enterprise,
	};
}

async function accountModels(
	copilotToken: string,
	enterprise: string | undefined,
	signal: AbortSignal,
	retry: RetryPolicy,
	knows: KnowsModel,
): Promise<AccountModels> {
	const baseUrl = copilotBaseUrl(copilotToken, enterprise);
	const response = await fetchWithRetry(
		`${baseUrl}/models`,
		{
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${copilotToken}`,
				...COPILOT_HEADERS,
				"X-GitHub-Api-Version": MODELS_API_VERSION,
			},
		},
		signal,
		retry,
	);
	if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`);
	// Some Individual accounts mark no model as picker-enabled despite enabled policies. Only that endpoint falls
	// back to the policy, so other account types keep the picker's own list.
	return readAccountModels(await response.json(), baseUrl === DEFAULT_BASE_URL, knows);
}

export function readAccountModels(
	payload: unknown,
	allowPolicyFallback: boolean,
	knows: KnowsModel,
): AccountModels {
	const data = asRecord(payload)?.data;
	if (!Array.isArray(data)) throw new Error("Invalid Copilot models response");
	const models = data.flatMap((raw) => {
		const item = asRecord(raw);
		if (!item || typeof item.id !== "string") return [];
		if (asRecord(asRecord(item.capabilities)?.supports)?.tool_calls === false) return [];
		return [{ id: item.id, item, picker: item.model_picker_enabled === true, policy: asRecord(item.policy)?.state }];
	});
	const picker = models.filter((model) => model.picker && model.policy !== "disabled").map((model) => model.id);
	const fallback = allowPolicyFallback && picker.length === 0;
	const availableModelIds = fallback
		? models.filter((model) => model.policy === "enabled").map((model) => model.id)
		: picker;
	const policyModelIds = models
		.filter((model) => model.policy === "unconfigured" && knows(model.item) && (model.picker || fallback))
		.map((model) => model.id);
	return { availableModelIds, policyModelIds };
}

// Turns on the models whose policy the account has not set, as VS Code does when one is picked. Best effort: a
// failure skips that model, and a rate limit that outlasts the retries stops the rest.
async function enableModels(
	copilotToken: string,
	modelIds: readonly string[],
	enterprise: string | undefined,
	signal: AbortSignal,
): Promise<string[]> {
	const baseUrl = copilotBaseUrl(copilotToken, enterprise);
	const enabled: string[] = [];
	for (const modelId of modelIds) {
		let response: Response;
		try {
			response = await fetchWithRetry(
				`${baseUrl}/models/${modelId}/policy`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${copilotToken}`,
						...COPILOT_HEADERS,
						"openai-intent": "chat-policy",
						"x-interaction-type": "chat-policy",
					},
					body: JSON.stringify({ state: "enabled" }),
				},
				signal,
				{ maxRetries: 2, maxElapsedMs: 5_000 },
			);
		} catch (error) {
			if (signal.aborted) throw error;
			continue;
		}
		await response.body?.cancel();
		if (response.status === 429) break;
		if (response.ok) enabled.push(modelId);
	}
	return enabled;
}

// The Copilot API host the token names in `proxy-ep`, with `proxy.` replaced by `api.`.
export function copilotBaseUrl(copilotToken: string | undefined, enterprise: string | undefined): string {
	const proxy = copilotToken?.match(/proxy-ep=([^;]+)/)?.[1];
	if (proxy) return `https://${proxy.replace(/^proxy\./, "api.")}`;
	return enterprise ? `https://copilot-api.${enterprise}` : DEFAULT_BASE_URL;
}

function enterpriseDomain(credential: OAuthCredential): string | undefined {
	const url = credential.enterpriseUrl;
	return typeof url === "string" && url ? (normalizeDomain(url) ?? undefined) : undefined;
}

function normalizeDomain(input: string): string | null {
	const trimmed = input.trim();
	if (!trimmed) return null;
	try {
		return new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`).hostname;
	} catch {
		return null;
	}
}

function trustedHttpUrl(value: string): string | null {
	if (!URL.canParse(value)) return null;
	const url = new URL(value);
	return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

function formHeaders() {
	return {
		Accept: "application/json",
		"Content-Type": "application/x-www-form-urlencoded",
		"User-Agent": COPILOT_HEADERS["User-Agent"],
	};
}

async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
	const response = await fetch(url, init);
	if (!response.ok) throw new Error(`${response.status} ${response.statusText}: ${await response.text()}`);
	return response.json();
}

// Retries HTTP 429 within a time budget, waiting `Retry-After` or 0.5, 1, 2 s.
async function fetchWithRetry(url: string, init: RequestInit, signal: AbortSignal, policy: RetryPolicy) {
	const budget = policy.maxRetries > 0 && policy.maxElapsedMs > 0 ? AbortSignal.timeout(policy.maxElapsedMs) : undefined;
	const requestSignal = budget ? AbortSignal.any([signal, budget]) : signal;
	const deadline = budget ? Date.now() + policy.maxElapsedMs : undefined;
	for (let retry = 0; ; retry++) {
		const response = await fetch(url, {
			...init,
			signal: AbortSignal.any([requestSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
		});
		if (response.status !== 429 || retry === policy.maxRetries) return response;
		const retryAfter = response.headers.get("retry-after");
		let delay = 500 * 2 ** retry;
		if (retryAfter) {
			const seconds = Number.parseFloat(retryAfter);
			delay = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1_000;
			if (!Number.isFinite(delay)) return response;
		}
		delay = Math.max(0, delay);
		if (deadline !== undefined && delay >= deadline - Date.now()) return response;
		await response.body?.cancel();
		await sleep(delay, undefined, { signal: requestSignal });
	}
}

// An abort during a wait reads as a cancelled login, as Pi's own flow reports it.
async function cancellable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	try {
		return await promise;
	} catch (error) {
		if (signal.aborted) throw new Error("Login cancelled");
		throw error;
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
