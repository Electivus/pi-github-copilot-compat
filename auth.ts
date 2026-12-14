// Sign-in to GitHub Copilot: GitHub's device flow, then a Copilot token minted from the GitHub token. The OAuth app,
// the requests and the stored credential match Pi 1.9.1's built-in github-copilot login, so a credential saved by an
// earlier version of this extension keeps working.

import { setTimeout as sleep } from "node:timers/promises";
import type { ModelAuth, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { COPILOT_HEADERS } from "./identity.ts";

// The OAuth app Pi's built-in login uses. Its GitHub tokens mint Copilot tokens for `vscode-chat`.
const CLIENT_ID = "Iv1.b507a08c87ecfe98";
const MODELS_API_VERSION = "2026-09-21";
const DEFAULT_BASE_URL = "https://api.individual.githubcopilot.com";
const REQUEST_TIMEOUT_MS = 5_000;
// Pi treats a Copilot token as expired five minutes before Copilot does, so a request never carries a dying token.
const EXPIRY_MARGIN_MS = 5 * 60 * 1_000;

// RFC 8628: poll every `interval` seconds (5 when absent), and 5 seconds slower after each `slow_down`.
const DEFAULT_POLL_SECONDS = 5;
const MIN_POLL_MS = 1_000;
const SLOW_DOWN_STEP_MS = 5_000;

type RetryPolicy = { maxRetries: number; maxElapsedMs: number } | { maxRetries: number; maxDelayMs: number };
const LOGIN_RETRIES: RetryPolicy = { maxRetries: 2, maxElapsedMs: 5_000 };
const REFRESH_RETRIES: RetryPolicy = { maxRetries: 1, maxDelayMs: 5_000 };

type DeviceCode = {
	deviceCode: string;
	userCode: string;
	verificationUri: string;
	intervalSeconds?: number;
	expiresInSeconds: number;
};

// What a sign-in or a renewal learns from the catalog: the IDs the picker may show, and the models whose policy the
// account has not set yet.
type AccountModels = { availableModelIds: string[]; policyModelIds: string[] };

export type CopilotCredential = OAuthCredential & {
	enterpriseUrl?: string;
	availableModelIds: string[];
};

// `knows` limits the models whose policy a sign-in turns on to those this provider can serve. It gets the model's
// entry in the catalog.
export type KnowsModel = (item: Record<string, unknown>) => boolean;

// The provider projects routes and limits from the very same list as the picker. The raw response
// lives only for this login/renewal and never goes into the credential.
type CatalogSource = { models: unknown; availableModelIds: string[] } | { previous: OAuthCredential };

export function copilotOAuth(
	name: string,
	knows: KnowsModel,
	project: (source: CatalogSource) => object = () => ({}),
): OAuthAuth {
	async function discover(
		credential: Awaited<ReturnType<typeof mint>>,
		signal: AbortSignal,
		context: { previous: OAuthCredential } | { interaction: ProviderAuthInteraction },
	): Promise<CopilotCredential> {
		const { access, enterpriseUrl } = credential;
		const baseUrl = copilotBaseUrl(access, enterpriseUrl);
		const previous = "previous" in context ? context.previous : undefined;
		let models: unknown;
		try {
			models = await fetchCatalog(baseUrl, access, signal, previous ? REFRESH_RETRIES : LOGIN_RETRIES);
		} catch {
			signal.throwIfAborted();
			// Keep the last successful snapshot only for the same credential and API origin.
			if (previous && baseUrl === credentialBaseUrl(previous)) {
				const ids = previous.availableModelIds;
				const availableModelIds = Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : [];
				return { ...credential, availableModelIds, ...project({ previous }) };
			}
		}
		signal.throwIfAborted();
		// An access denial, or a first login without a catalog, starts from empty lists.
		const payload = models ?? { data: [] };
		const account = readAccountModels(payload, baseUrl === DEFAULT_BASE_URL, knows);
		const available = new Set(account.availableModelIds);
		if ("interaction" in context && account.policyModelIds.length > 0) {
			context.interaction.notify({ type: "progress", message: "Enabling models..." });
			const enabled = await enableModels(access, account.policyModelIds, enterpriseUrl, signal);
			// There is no second catalog read to correct the results of these policy requests.
			for (const id of account.policyModelIds) available.delete(id);
			for (const id of enabled) available.add(id);
		}
		signal.throwIfAborted();
		const availableModelIds = [...available];
		return { ...credential, availableModelIds, ...project({ models: payload, availableModelIds }) };
	}

	return {
		name,
		isSubscription: true,
		async login(interaction) {
			return discover(await signIn(interaction), interaction.signal, { interaction });
		},
		async refresh(previous, signal) {
			const credential = await mint(previous.refresh, enterpriseDomain(previous), signal);
			return discover(credential, signal, { previous });
		},
		toAuth: async (credential): Promise<ModelAuth> => ({
			apiKey: credential.access,
			baseUrl: credentialBaseUrl(credential),
		}),
	};
}

async function signIn(interaction: ProviderAuthInteraction) {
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
	return mint(githubToken, enterprise, signal);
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

// /meta includes the model catalog at models.data. Fall back only for an unsupported endpoint
// or an unrecognized envelope. An empty list is authoritative, and a denial clears old routes.
async function fetchCatalog(baseUrl: string, token: string, signal: AbortSignal, retry: RetryPolicy): Promise<unknown> {
	if (!URL.canParse(baseUrl) || new URL(baseUrl).origin !== baseUrl || !baseUrl.startsWith("https://")) return undefined;
	const init: RequestInit = {
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${token}`,
			...COPILOT_HEADERS,
			"X-GitHub-Api-Version": MODELS_API_VERSION,
		},
		redirect: "error",
	};
	for (const path of ["/meta", "/models"]) {
		signal.throwIfAborted();
		const response = await fetchWithRetry(baseUrl + path, init, signal, retry);
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			if (response.status === 401 || response.status === 403) return undefined;
			if (response.status === 404 && path === "/meta") continue;
			throw new Error("Copilot catalog unavailable");
		}
		const body: unknown = await response.json();
		const models = path === "/meta" ? asRecord(body)?.models : body;
		if (Array.isArray(asRecord(models)?.data)) return models;
	}
	throw new Error("Invalid Copilot catalog");
}

export function readAccountModels(
	payload: unknown,
	allowPolicyFallback: boolean,
	knows: KnowsModel,
): AccountModels {
	const data = asRecord(payload)?.data;
	if (!Array.isArray(data)) throw new Error("Invalid Copilot models response");
	const denied = new Set<string>();
	const models = data.flatMap((raw) => {
		const item = asRecord(raw);
		if (!item || typeof item.id !== "string") return [];
		const policy = asRecord(item.policy)?.state;
		const capabilities = asRecord(item.capabilities);
		if (capabilities?.type === "decisions" || policy === "disabled" || asRecord(capabilities?.supports)?.tool_calls === false) {
			denied.add(item.id);
			return [];
		}
		return [{ id: item.id, item, picker: item.model_picker_enabled === true, policy }];
	}).filter((model) => !denied.has(model.id));
	const picker = models.filter((model) => model.picker).map((model) => model.id);
	// Some Individual accounts have enabled policies but no picker flags.
	const fallback = allowPolicyFallback && picker.length === 0;
	const availableModelIds = fallback
		? models.filter((model) => model.policy === "enabled").map((model) => model.id)
		: picker;
	const policyModelIds = models
		.filter((model) => model.policy === "unconfigured" && knows(model.item) && (model.picker || fallback))
		.map((model) => model.id);
	return { availableModelIds, policyModelIds: [...new Set(policyModelIds)] };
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

export function credentialBaseUrl(credential: OAuthCredential): string {
	return copilotBaseUrl(credential.access, enterpriseDomain(credential));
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

// Login has a total retry budget. Renewal allows one retry with a bounded wait.
async function fetchWithRetry(url: string, init: RequestInit, signal: AbortSignal, policy: RetryPolicy) {
	const budget = "maxElapsedMs" in policy ? AbortSignal.timeout(policy.maxElapsedMs) : undefined;
	const requestSignal = budget ? AbortSignal.any([signal, budget]) : signal;
	const deadline = "maxElapsedMs" in policy ? Date.now() + policy.maxElapsedMs : undefined;
	for (let retry = 0; ; retry++) {
		const response = await fetch(url, {
			...init,
			signal: AbortSignal.any([requestSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
		});
		if (response.status !== 429 || retry === policy.maxRetries) return response;
		const retryAfter = response.headers.get("retry-after");
		let delay = "maxDelayMs" in policy ? 1_000 : 500 * 2 ** retry;
		if (retryAfter) {
			const seconds = Number(retryAfter);
			delay = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1_000;
			if (!Number.isFinite(delay)) return response;
		}
		delay = Math.max(0, delay);
		if ("maxDelayMs" in policy && delay > policy.maxDelayMs) return response;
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
