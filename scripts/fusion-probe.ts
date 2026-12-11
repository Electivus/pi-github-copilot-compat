// Measures what Copilot's routing endpoints return for a real login, for the Fusion questions in the README.
//
// Run from a checkout with Node 24, after `npm ci --ignore-scripts`: `node scripts/fusion-probe.ts` reads Pi's stored credential for this provider and calls only
// routing and catalog endpoints, which run no model. `--bill` also sends one short request per session token, so
// the invoice can show which of them Copilot bills as Fusion. Tokens are never printed.
//
// Output: a JSON report on stdout. Secrets (session tokens, the Copilot token) are left out of it.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hasApi } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { copilotResponsesWebSocketFetch } from "../websocket.ts";

const PROVIDER_IDS = ["github-copilot-compat", "github-copilot"];
const COPILOT_HEADERS = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
};
const FUSION_API_VERSION = "2026-09-21";
const PROMPT =
	"Refactor this TypeScript function to use async/await and add error handling: function load(u) { return fetch(u).then(r => r.json()); }";
// A prompt that asks for more reasoning, to see whether the tiers pick differently when the task is harder.
const HARD_PROMPT =
	"Design a lock-free multi-producer multi-consumer queue in Rust with bounded capacity, prove it linearizable, analyze ABA hazards under weak memory ordering, and give a full implementation with loom tests.";
const BILL_PROMPT = "Reply with the single word OK.";

type Json = Record<string, unknown>;

const bill = process.argv.includes("--bill");
// `--bill-tokens=N` pads each billed prompt with about N tokens of random text, so the invoice shows a price per
// token for each route. Each request gets its own text, so no prompt cache is shared between them. It sends only the
// balance and intelligence routes, plus the same model without a session token as the list-price baseline.
const billTokens = Number(process.argv.find((arg) => arg.startsWith("--bill-tokens="))?.split("=")[1] ?? 0);

function billPrompt(): string {
	if (!(billTokens > 0)) return BILL_PROMPT;
	// A random 8-hex-digit word is about 4 tokens.
	const words = Array.from({ length: Math.ceil(billTokens / 4) }, () => randomBytes(4).toString("hex"));
	return `Ignore the following random words.\n${words.join(" ")}\n${BILL_PROMPT}`;
}
const report: Json = { startedAt: new Date().toISOString(), bill };

function isRecord(value: unknown): value is Json {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

type Credential = {
	access: string;
	refresh?: string;
	expires?: number;
	enterpriseUrl?: string;
	provider: string;
	availableModelIds?: string[];
};

function loadCredential(): Credential {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const auth: unknown = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
	if (!isRecord(auth)) throw new Error("auth.json is not an object");
	for (const provider of PROVIDER_IDS) {
		const entry = auth[provider];
		if (isRecord(entry) && typeof entry.access === "string") {
			return {
				provider,
				access: entry.access,
				refresh: typeof entry.refresh === "string" ? entry.refresh : undefined,
				expires: typeof entry.expires === "number" ? entry.expires : undefined,
				enterpriseUrl: typeof entry.enterpriseUrl === "string" ? entry.enterpriseUrl : undefined,
				availableModelIds: Array.isArray(entry.availableModelIds) ? entry.availableModelIds.map(String) : undefined,
			};
		}
	}
	throw new Error(`No Copilot credential in auth.json under ${PROVIDER_IDS.join(" or ")}. Sign in with Pi first.`);
}

// Exchanges the stored GitHub token for a fresh Copilot token in memory, as Pi's refresh does. Nothing is written.
async function freshToken(credential: Credential): Promise<string> {
	if (credential.expires === undefined || credential.expires > Date.now() + 60_000 || !credential.refresh) {
		return credential.access;
	}
	const domain = credential.enterpriseUrl ? new URL(`https://${credential.enterpriseUrl.replace(/^https?:\/\//, "")}`).hostname : "github.com";
	const response = await fetch(`https://api.${domain}/copilot_internal/v2/token`, {
		headers: { Accept: "application/json", Authorization: `Bearer ${credential.refresh}`, ...COPILOT_HEADERS },
	});
	const body: unknown = await response.json().catch(() => undefined);
	if (!response.ok || !isRecord(body) || typeof body.token !== "string") {
		throw new Error(`Copilot token refresh failed with HTTP ${response.status}. Open Pi once to refresh the login.`);
	}
	return body.token;
}

function baseUrlOf(token: string, enterpriseUrl: string | undefined): string {
	const proxy = /proxy-ep=([^;]+)/.exec(token)?.[1];
	if (proxy) return `https://${proxy.replace(/^proxy\./, "api.")}`;
	if (enterpriseUrl) return `https://copilot-api.${enterpriseUrl.replace(/^https?:\/\//, "")}`;
	return "https://api.individual.githubcopilot.com";
}

// Keeps the shape of a response and drops anything that could be a credential.
function redact(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redact);
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, /token|secret|authorization/i.test(key) ? "<redacted>" : redact(item)]),
	);
}

async function call(
	base: string,
	token: string,
	path: string,
	init: { method?: string; body?: unknown; apiVersion?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; ms: number; body: unknown; headers: Record<string, string> }> {
	const started = Date.now();
	const response = await fetch(new URL(path, base), {
		method: init.method ?? (init.body === undefined ? "GET" : "POST"),
		headers: {
			...COPILOT_HEADERS,
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": init.apiVersion ?? FUSION_API_VERSION,
			...init.headers,
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		redirect: "error",
		signal: AbortSignal.timeout(60_000),
	});
	const text = await response.text();
	let body: unknown = text.slice(0, 2_000);
	try {
		body = JSON.parse(text);
	} catch {}
	const headers = Object.fromEntries(
		[...response.headers].filter(([name]) => /cost|bill|quota|fusion|auto|premium|usage|request-id/i.test(name)),
	);
	return { status: response.status, ms: Date.now() - started, body, headers };
}

type CatalogModel = { id: string; endpoints: string[]; billing: unknown; picker: unknown; policy: unknown; toolCalls: unknown };

function readCatalog(body: unknown): CatalogModel[] {
	const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
	return data.filter(isRecord).map((model) => ({
		id: String(model.id),
		endpoints: Array.isArray(model.supported_endpoints) ? model.supported_endpoints.map(String) : [],
		billing: model.billing,
		picker: model.model_picker_enabled,
		policy: isRecord(model.policy) ? model.policy.state : undefined,
		toolCalls: isRecord(model.capabilities) && isRecord(model.capabilities.supports) ? model.capabilities.supports.tool_calls : undefined,
	}));
}

// The transport this provider uses for a model, or why it cannot reach it. Mirrors `readCatalogRoutes` and the
// built-in catalog check in `index.ts`: a model that lists /responses never runs on Chat Completions (#11), and a
// Responses model runs on its WebSocket entry.
function reachable(model: CatalogModel, available: ReadonlySet<string> | undefined, builtin: ReadonlyMap<string, { chat: boolean; responses: boolean }>): string {
	if (model.policy === "disabled") return "none:policy-disabled";
	if (model.toolCalls === false) return "none:no-tool-calls";
	if (available && !available.has(model.id)) return "none:not-in-credential";
	const known = builtin.get(model.id);
	if (!known) return "none:not-in-pi-catalog";
	if (known.responses && model.endpoints.includes("ws:/responses")) return "ws";
	if (known.chat || !known.responses) {
		if (model.endpoints.includes("/chat/completions") && !model.endpoints.includes("/responses")) return "chat";
	}
	return "none:no-endpoint";
}

function summarizeRoute(result: Awaited<ReturnType<typeof call>>) {
	const body = isRecord(result.body) ? result.body : undefined;
	const selected = body && isRecord(body.selected_model) ? body.selected_model : undefined;
	return {
		status: result.status,
		ms: result.ms,
		headers: result.headers,
		keys: body ? Object.keys(body) : undefined,
		selectedModel: selected?.id ?? body?.selected_model,
		selectedBilling: selected?.billing,
		selectedKeys: selected ? Object.keys(selected) : undefined,
		selectedEndpoints: selected?.supported_endpoints,
		selectedSupports: isRecord(selected?.capabilities) ? selected.capabilities.supports : undefined,
		discountedCosts: body?.discounted_costs,
		hydraScores: body?.hydra_scores,
		availableModels: body?.available_models,
		expiresAt: body?.expires_at,
		other: body
			? redact(
					Object.fromEntries(
						Object.entries(body).filter(
							([key]) =>
								!["selected_model", "discounted_costs", "hydra_scores", "available_models", "expires_at", "session_token"].includes(key),
						),
					),
				)
			: redact(result.body),
	};
}

// Sends one Responses request over the provider's own WebSocket transport and keeps the final usage.
async function viaWebSocket(base: string, token: string, modelId: string, headers: Record<string, string>): Promise<Json> {
	const fetchWs = copilotResponsesWebSocketFetch(`${base}/`, modelId);
	try {
		const response = await fetchWs(`${base}/responses`, {
			method: "POST",
			headers: { ...COPILOT_HEADERS, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ model: modelId, input: billPrompt(), stream: true, reasoning: { effort: "low" }, store: false }),
			signal: AbortSignal.timeout(120_000),
		});
		const text = await response.text();
		const events = text
			.split("\n\n")
			.map((chunk) => chunk.replace(/^data: /gm, ""))
			.flatMap((chunk) => {
				try {
					const event: unknown = JSON.parse(chunk);
					return isRecord(event) ? [event] : [];
				} catch {
					return [];
				}
			});
		const last = events.findLast((event) => ["response.completed", "response.incomplete", "response.failed", "error"].includes(String(event.type)));
		const result = last && isRecord(last.response) ? last.response : undefined;
		return { status: response.status, finalEvent: last?.type, usage: result?.usage, incomplete: result?.incomplete_details, error: last?.type === "response.completed" || last?.type === "response.incomplete" ? undefined : redact(last) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

async function main() {
	const credential = loadCredential();
	const token = await freshToken(credential);
	const base = baseUrlOf(token, credential.enterpriseUrl);
	report.provider = credential.provider;
	report.host = new URL(base).host;

	// 1. Catalog: billing fields per model, including any auto_discount VS Code reads.
	const models = await call(base, token, "/models", { apiVersion: "2026-06-01" });
	const catalog = readCatalog(models.body);
	const copilot = builtinProviders().find((provider) => provider.id === "github-copilot");
	const builtin = new Map(
		(copilot?.getModels() ?? []).map((model) => [
			model.id,
			{ chat: hasApi(model, "openai-completions") || hasApi(model, "anthropic-messages"), responses: hasApi(model, "openai-responses") },
		]),
	);
	const available = credential.availableModelIds ? new Set(credential.availableModelIds) : undefined;
	const reachOf = new Map(catalog.map((model) => [model.id, reachable(model, available, builtin)]));
	report.catalog = {
		status: models.status,
		credentialListsModels: available !== undefined,
		models: catalog.map((model) => ({ ...model, reach: reachOf.get(model.id) })),
	};
	const reachIds = catalog.filter((model) => !reachOf.get(model.id)?.startsWith("none")).map((model) => model.id);
	report.reachable = reachIds;

	// 2. POST /auto per tier. Routing only; no model runs.
	const tokens = new Map<string, string>();
	const routes: Json = {};
	const variants: [string, Json][] = [
		["balance+fusion", { tier: "balance", fusion: true }],
		["intelligence+fusion", { tier: "intelligence", fusion: true }],
		["efficiency+fusion", { tier: "efficiency", fusion: true }],
		["fast+fusion", { tier: "fast", fusion: true }],
		["intelligence", { tier: "intelligence" }],
		["balance+fusion+available_models", { tier: "balance", fusion: true, available_models: reachIds }],
		["hard:balance+fusion", { tier: "balance", fusion: true, prompt: HARD_PROMPT }],
		["hard:intelligence+fusion", { tier: "intelligence", fusion: true, prompt: HARD_PROMPT }],
		["hard:fast+fusion", { tier: "fast", fusion: true, prompt: HARD_PROMPT }],
	];
	for (const [name, extra] of variants) {
		const result = await call(base, token, "/auto", { body: { prompt: PROMPT, ...extra } });
		routes[name] = summarizeRoute(result);
		if (isRecord(result.body) && typeof result.body.session_token === "string") tokens.set(name, result.body.session_token);
	}
	report.auto = routes;

	// 3. POST /models/session and /models/session/intent with only the models this provider reaches.
	const session = await call(base, token, "/models/session", {
		body: { auto_mode: { model_hints: ["auto"] } },
		headers: { "X-Initiator": "user", "Openai-Intent": "conversation-edits" },
	});
	const sessionBody = isRecord(session.body) ? session.body : undefined;
	report.modelsSession = summarizeRoute(session);
	let intentPick: string | undefined;
	if (sessionBody && typeof sessionBody.session_token === "string") {
		tokens.set("models/session", sessionBody.session_token);
		const pool = Array.isArray(sessionBody.available_models) ? sessionBody.available_models.map(String) : [];
		const offered = pool.filter((id) => reachIds.includes(id));
		report.sessionPool = { pool, unreachable: pool.filter((id) => !reachIds.includes(id)), offered };
		const intent = await call(base, token, "/models/session/intent", {
			body: { prompt: PROMPT, available_models: offered, turn_number: 1, prompt_char_count: PROMPT.length },
			headers: { "Copilot-Session-Token": sessionBody.session_token, "X-Initiator": "user" },
		});
		report.intent = { status: intent.status, ms: intent.ms, body: redact(intent.body) };
		if (isRecord(intent.body)) {
			const candidates = Array.isArray(intent.body.candidate_models) ? intent.body.candidate_models.map(String) : [];
			intentPick = candidates.find((id) => reachIds.includes(id));
			report.intentPick = intentPick ?? null;
			report.intentRespectsOffer = candidates.every((id) => offered.includes(id));
		}
	}

	// 4. Optional billed requests: one short request per session token, on the model each route picked.
	if (bill) {
		// Attached first, so the requests that already ran stay in the report if a later one throws.
		const runs: Json[] = [];
		report.billed = runs;
		const routeModel = (name: string) => {
			const route = routes[name];
			return isRecord(route) && typeof route.selectedModel === "string" ? route.selectedModel : undefined;
		};
		const plan: [string, string | undefined][] = [
			["balance+fusion", routeModel("balance+fusion")],
			["intelligence+fusion", routeModel("intelligence+fusion")],
			billTokens > 0 ? ["list-price", routeModel("balance+fusion")] : ["models/session", intentPick],
		];
		for (const [name, modelId] of plan) {
			const sessionToken = tokens.get(name);
			const model = catalog.find((entry) => entry.id === modelId);
			if ((!sessionToken && name !== "list-price") || !model) {
				runs.push({ route: name, model: modelId ?? null, skipped: "no token or no model" });
				continue;
			}
			const headers: Record<string, string> = {
				...(sessionToken ? { "Copilot-Session-Token": sessionToken } : {}),
				"X-Initiator": "user",
				"Openai-Intent": "conversation-edits",
			};
			const transport = reachOf.get(model.id);
			const at = new Date().toISOString();
			if (transport === "chat") {
				const result = await call(base, token, "/chat/completions", {
					body: { model: model.id, messages: [{ role: "user", content: billPrompt() }], stream: false },
					headers,
				}).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
				if (result instanceof Error) {
					runs.push({ route: name, model: model.id, path: "/chat/completions", at, error: result.message });
					continue;
				}
				const body = isRecord(result.body) ? result.body : undefined;
				runs.push({
					route: name,
					model: model.id,
					path: "/chat/completions",
					at,
					status: result.status,
					headers: result.headers,
					usage: body?.usage,
					keys: body ? Object.keys(body) : undefined,
					error: result.status >= 400 ? redact(result.body) : undefined,
				});
			} else if (transport === "ws") {
				runs.push({ route: name, model: model.id, path: "ws:/responses", at, ...(await viaWebSocket(base, token, model.id, headers)) });
			} else {
				runs.push({ route: name, model: model.id, skipped: `provider cannot reach it (${transport})` });
			}
		}
	}

	report.finishedAt = new Date().toISOString();
	console.log(JSON.stringify(report, null, "\t"));
}

main().catch((error: unknown) => {
	report.error = error instanceof Error ? error.message : String(error);
	console.log(JSON.stringify(report, null, "\t"));
	process.exitCode = 1;
});
