// Run pi -e ./index.ts from this repository, or install the repository as a Pi package.
// Use /login github-copilot-compat. The login (auth.ts) is the same device flow and token mint as Pi's github-copilot.
// Models with -ws in their ID use Responses over WebSocket only. Sign in again to refresh an older catalog.
// The picker is gated; direct model lookups and local models.json overrides are not a security boundary.

import {
	registerSessionResourceCleanup,
	type Api,
	type AssistantMessageEventStream,
	type Credential,
	type Model,
	type ModelCost,
	type ModelCostRates,
	type ModelThinkingLevel,
	type OAuthCredential,
	type OpenAICompletionsOptions,
	type Provider,
	type ProviderHeaders,
	type StreamOptions,
	type ThinkingLevelMap,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { calculateCost, lazyStream, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { clampThinkingLevel, createProvider, getSupportedThinkingLevels, hasApi } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI, ExtensionContext, ExtensionVirtualModel, ModelRoute } from "@earendil-works/pi-coding-agent";
import { copilotOAuth, credentialBaseUrl } from "./auth.ts";
import { DECISION_MODEL, registerAutoEffort, type AutoEffort } from "./effort.ts";
import { createFusionRouter, FUSION_EFFORTS, type FusionContext, type FusionEffort, type FusionRouter, type Route } from "./fusion.ts";
import { COPILOT_HEADERS, dynamicHeaders, hasImages } from "./identity.ts";
import { withinBodyLimit } from "./images.ts";
import {
	type CopilotQuota,
	formatStatus,
	nanoAiuFromStreamEvent,
	quotaFromHeaders,
	quotaFromStreamEvent,
	SessionSpend,
	USAGE_ENTRY,
	type UsageEntry,
	withHint,
} from "./quota.ts";
import { closeCopilotWebSocketSessions, copilotResponsesWebSocketFetch } from "./websocket.ts";

type CopilotApi = "openai-completions" | "openai-responses";

type CatalogRoutes = {
	availableClassifierModelIds: string[];
	chatCompletionsModelIds: string[];
	webSocketModelIds: string[];
	// Per model ID, the reasoning_effort values Copilot accepts on Chat Completions.
	reasoningEffortLevels: Record<string, string[]>;
	contextWindows: ContextWindows;
	maxOutputTokens: Record<string, number>;
	tokenPrices: Record<string, ModelCost>;
	imageLimits: ImageLimits;
	modelInfo: ModelInfo;
};

type CatalogLimits = Pick<CatalogRoutes, "contextWindows" | "maxOutputTokens" | "tokenPrices" | "imageLimits" | "modelInfo"> &
	Pick<Routes, "chatCompletions" | "webSocket">;

// Per Copilot model ID, what the catalog says about a model that Pi's built-in catalog may not have: its name, its
// vendor, whether it reads images, and the reasoning_effort values it lists.
type ModelInfo = Record<string, { name: string; vendor?: string; vision: boolean; efforts: string[] }>;

// Per Copilot model ID, the catalog's `capabilities.limits.vision`: the largest image in bytes and the most images
// in one prompt.
type ImageLimits = Record<string, { maxBytes?: number; maxImages?: number }>;

// Per Copilot model ID: the full prompt budget, and the size Copilot recommends when that is smaller.
type ContextWindows = Record<string, { full: number; recommended?: number }>;

// A request goes to the credential's own endpoint, which replaces this one.
const DISCOVERED_BASE_URL = "https://api.individual.githubcopilot.com";

// Pi's resize default when a model sets no `inputLimits.images.resize.maxBytes`: 4.5 MiB of base64.
const PI_IMAGE_MAX_BYTES = 4_718_592;

// Pi's `rank` is one scale across providers. 1 puts an entry below similar matches that leave it unset.
const LONG_CONTEXT_RANK = 1;

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", ...EFFORT_LEVELS];

const NO_FUSION_MODEL =
	"Copilot Fusion needs a Copilot model this provider can reach, and this login allows none. Pick another model.";

const id = "github-copilot-compat";
// The footer slot that shows the Copilot allowance.
export const QUOTA_STATUS_KEY = "copilot-quota";
const name = "GitHub Copilot (Chat Completions / WebSocket)";

type FusionLimits = Pick<Model<Api>, "contextWindow" | "maxTokens">;
type FusionLimitsByContext = Record<FusionContext, FusionLimits>;

// Copilot model IDs a credential allows on each route.
type Routes = { chatCompletions: ReadonlySet<string>; webSocket: ReadonlySet<string> };

const noRoutes: Routes = { chatCompletions: new Set(), webSocket: new Set() };

export type CopilotCompatProvider = Provider<CopilotApi> & {
	refreshModels: NonNullable<Provider<CopilotApi>["refreshModels"]>;
	automaticLevels(model: Model<Api>): ModelThinkingLevel[];
	fusionModels(context?: FusionContext): ReadonlyMap<string, Model<Api>>;
	fusionModel(route: Route, context: FusionContext): Model<Api> | undefined;
	canReplay(sessionId: string, route: Route, target: ModelRoute, context: FusionContext): boolean;
	fusionLimits(): FusionLimitsByContext;
	// Every entry this provider has, including those the credential does not allow. `getModels` lists only the
	// allowed ones.
	catalogModels(): readonly Model<Api>[];
};

const FUSION_STATUS = "copilot-fusion";

export default function (pi: ExtensionAPI) {
	const efforts = FUSION_EFFORTS.map((effort) => ({ effort, router: createFusionRouter(effort.tier) }));
	const provider = createCopilotCompatProvider({
		liveRoute: (sessionId) => efforts.map(({ router }) => router.liveRoute(sessionId)).find(Boolean),
	});
	let registered: FusionLimitsByContext | undefined;
	const registerFusion = () => {
		const previous = registered;
		registered = provider.fusionLimits();
		for (const { effort, router } of efforts) {
			const before = previous?.[effort.context];
			const limits = registered[effort.context];
			if (before?.contextWindow === limits.contextWindow && before.maxTokens === limits.maxTokens) continue;
			pi.registerVirtualModel(fusionModel(provider, router, limits, effort, savedLevel, auto));
		}
	};
	// The level saved for a model with Ctrl+S in /thinking, read at each route so a change applies at once.
	const savedLevel = (model: Model<Api>): ModelThinkingLevel | undefined => {
		// An older Pi without getSettings keeps the level selected for Fusion.
		const level = pi.getSettings?.().modelThinkingLevels?.[`${model.provider}/${model.id}`];
		return THINKING_LEVELS.find((known) => known === level);
	};
	const auto = registerAutoEffort(pi, provider, savedLevel);
	pi.registerProvider({
		...provider,
		// Pi copies a virtual model's limits when it registers it, so a refresh that changes them registers it again.
		// Registering makes Pi refresh again, which finds the same limits.
		async refreshModels(context) {
			await provider.refreshModels(context);
			registerFusion();
		},
	});
	registerFusion();
	pi.registerCommand("copilot-reroute", {
		description: "Ask Fusion to choose a model again on the next user request",
		async handler(args, ctx) {
			if (args.trim()) return ctx.ui.notify("Usage: /copilot-reroute", "warning");
			const selected = efforts.find(({ effort }) => effort.id === ctx.model?.id);
			if (!selected || ctx.model?.provider !== id) return ctx.ui.notify("Select a Copilot Fusion model first.", "warning");
			if (!ctx.isIdle()) return ctx.ui.notify("Wait until Pi is idle to request a new model.", "warning");
			selected.router.requestSelection(ctx.sessionManager.getSessionId());
			ctx.ui.notify("Fusion will choose again on the next user request.", "info");
		},
	});
	// A `-ws` model keeps its socket between requests of a session. Pi closes it when the session ends.
	registerSessionResourceCleanup(closeCopilotWebSocketSessions);
	pi.on("session_compact", (_event, ctx) => {
		for (const { router } of efforts) router.compacted(ctx.sessionManager.getSessionId());
	});
	pi.on("model_select", ({ model, previousModel }, ctx) => {
		if (ctx.hasUI && previousModel?.provider === id && previousModel.api === "pi-virtual") {
			ctx.ui.setStatus(FUSION_STATUS, undefined);
		}
		auto.selected(model, ctx);
		for (const { effort, router } of efforts) {
			if (model.provider !== id || model.id !== effort.id) router.forget(ctx.sessionManager.getSessionId());
		}
		if (model.provider === id) render(ctx);
		else if (ctx.hasUI) ctx.ui.setStatus(QUOTA_STATUS_KEY, undefined);
	});
	// Usage extensions for Copilot look for the native provider's ID, so this provider shows its own allowance and
	// what each session's replies cost. Each reply updates the line.
	let quota: CopilotQuota | undefined;
	let active: SessionSpend | undefined;
	const spend = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		if (active?.sessionId !== sessionId) active = new SessionSpend(sessionId, ctx.sessionManager.getEntries());
		return active;
	};
	const save = (usage: SessionSpend, entry: UsageEntry | undefined) => {
		if (!entry) return;
		try {
			pi.appendEntry(USAGE_ENTRY, entry);
		} catch {
			// A failed session write must not interrupt the model stream.
			usage.partial = true;
		}
	};
	const render = (ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.model?.provider !== id) return;
		const usage = spend(ctx);
		const text = formatStatus(quota, usage.total, usage.partial);
		if (text === undefined) {
			ctx.ui.setStatus(QUOTA_STATUS_KEY, undefined);
			return;
		}
		const low = quota !== undefined && quota.entitlement !== -1 && quota.percentRemaining <= 10;
		ctx.ui.setStatus(QUOTA_STATUS_KEY, ctx.ui.theme.fg(low ? "warning" : "dim", text));
	};
	// A new, resumed or forked session shows its own cost, or none yet.
	pi.on("session_start", ({ reason }, ctx) => {
		active = undefined;
		if (ctx.hasUI && ctx.model?.provider === id && ctx.model.api === "pi-virtual") ctx.ui.setStatus(FUSION_STATUS, undefined);
		if (ctx.model?.provider === id) render(ctx);
		return auto.start(reason, ctx);
	});
	pi.on("after_provider_response", ({ headers }, ctx) => {
		const snapshot = ctx.model?.provider === id ? quotaFromHeaders(headers) : undefined;
		if (snapshot === undefined) return;
		quota = snapshot;
		render(ctx);
	});
	pi.on("provider_stream_event", ({ provider, api, data }, ctx) => {
		if (provider !== id) return;
		const snapshot = quotaFromStreamEvent(data);
		const nanoAiu = nanoAiuFromStreamEvent(data);
		if (snapshot === undefined && nanoAiu === undefined) return;
		quota = snapshot ?? quota;
		if (nanoAiu !== undefined) {
			const usage = spend(ctx);
			save(usage, usage.observe(api, data, nanoAiu));
		}
		render(ctx);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "user") return auto.user(message, ctx);
		if (message.role !== "assistant" || message.provider !== id) return;
		if (message.stopReason === "error" || message.stopReason === "aborted") return;
		const usage = spend(ctx);
		const gap = usage.finish(message.api, message.responseId);
		if (gap) {
			save(usage, gap);
			render(ctx);
		}
	});
}

export function createCopilotCompatProvider(
	fusion: Pick<FusionRouter, "liveRoute"> = createFusionRouter(),
): CopilotCompatProvider {
	const copilot = builtinProviders().find((provider) => provider.id === "github-copilot");
	if (!copilot) throw new Error("Built-in GitHub Copilot catalog is unavailable");

	const catalog = copilot.getModels();
	// The Decisions model is a classifier, never a chat entry or a Fusion candidate.
	const decision = copilot.getAllModels?.().find((m) => m.type === "classifier" && m.id === DECISION_MODEL);
	const classifier = decision?.type === "classifier" && decision.api === "openai-decisions" && copilot.classify
		? { ...decision, provider: id } : undefined;
	const known = new Set(catalog.map((model) => model.id));
	// A sign-in turns on the policy of a model Pi knows, or of one Copilot lists on an endpoint this provider uses.
	const builtinCosts = new Map(catalog.map((model) => [model.id, model.cost]));
	const oauth = copilotOAuth(
		name,
		(item) => typeof item.id === "string" && (known.has(item.id) || servesEndpoint(item)),
		(source) => "previous" in source
			? catalogRoutesOf(source.previous)
			: readCatalogRoutes(source.models, source.availableModelIds, builtinCosts),
	);
	const completions = openAICompletionsApi();
	const responses = openAIResponsesApi();
	// Every variant ID this provider adds (`-ws`, `-long`) mapped to the Copilot model ID it stands for.
	const catalogIds = new Map<string, string>();
	const catalogId = (modelId: string) => catalogIds.get(modelId) ?? modelId;
	const convertedIds = new Set<string>();
	const claudeIds = new Set<string>();
	const responsesIds = new Set<string>();
	// A request sees either the last published catalog or a newer credential resolved by Pi.
	// Stage changes locally so that an abandoned refresh cannot enable the classifier.
	const accessOf = (credential?: OAuthCredential) => ({
		origin: credential && credentialBaseUrl(credential),
		classifier: stringList(credential?.availableClassifierModelIds).includes(DECISION_MODEL),
		declared: credential ? effortLevels(credential) : new Map<string, ReadonlySet<string>>(),
		modelInfo: asRecord(credential?.modelInfo),
		routes: credential ? allowedRoutes(credential) : noRoutes,
	});
	let access = accessOf();
	const forRequest = <M extends Model<Api>>(model: M, catalog = access): M => {
		if (!convertedIds.has(catalogId(model.id))) return model;
		const levels = catalog.declared.get(catalogId(model.id));
		return levels ? withReasoningEffort(model, levels) : { ...model, reasoning: false };
	};
	// Chat Completions takes the Copilot model ID, and a Claude request may ask for the one-hour cache.
	const forWire = <T extends StreamOptions>(model: Model<Api>, options: T | undefined) => {
		const wireId = catalogId(model.id);
		const marksCache = claudeIds.has(wireId) && wantsLongCache(options);
		if (wireId === model.id && !marksCache) return options;
		return withPayload(options, (payload) => {
			payload.model = wireId;
			if (marksCache) markLongCache(payload);
		});
	};
	const register = (model: Model<Api>, discovered?: ModelInfo[string]) => {
		// A discovered Chat Completions entry takes the levels of the credential, as a converted one does.
		if (!hasApi(model, "openai-completions") || discovered) convertedIds.add(model.id);
		if (hasApi(model, "anthropic-messages") || discovered?.vendor === "Anthropic") claudeIds.add(model.id);
		if (hasApi(model, "openai-responses")) responsesIds.add(model.id);
		for (const suffix of ["-long", "-ws", "-ws-long"]) catalogIds.set(`${model.id}${suffix}`, model.id);
	};
	for (const model of catalog) register(model);
	// Pi's built-in catalog, plus each model the credential's catalog allows that Pi does not know yet.
	const modelsFor = (limits: CatalogLimits) => {
		const discovered = discoveredModels(known, limits);
		for (const model of discovered) register(model, limits.modelInfo[model.id]);
		return exposedModels([...catalog, ...discovered], limits);
	};
	// A request of a Fusion session carries its token to the routed model, which Copilot then bills as Fusion.
	// Copilot bills a request with another model's token at list price, so this check is the only guard.
	const sessionToken = (model: Model<Api>, options: StreamOptions | undefined) => {
		const route = options?.sessionId === undefined ? undefined : fusion.liveRoute(options.sessionId);
		return route?.modelId === catalogId(model.id) ? route.sessionToken : undefined;
	};
	const completionsOptions = <T extends StreamOptions>(model: Model<Api>, context: TranscriptContext, options?: T) => {
		const sent = withCopilotHeaders(context, forWire(model, options));
		const token = sessionToken(model, options);
		if (token === undefined) return sent;
		// Copilot answers a Fusion request on Chat Completions with a 400 below API version 2025-07-16.
		const fusionHeaders = { "Copilot-Session-Token": token, "X-GitHub-Api-Version": "2026-09-21" };
		return { ...sent, headers: { ...sent.headers, ...fusionHeaders } };
	};
	const webSocketOptions = <T extends StreamOptions & { canDispatchCacheWarm?: () => boolean }>(
		model: Model<Api>,
		context: TranscriptContext,
		options?: T,
	) => {
		const wireId = catalogIds.get(model.id);
		if (!wireId) throw new Error(`Unknown Copilot WebSocket model: ${model.id}`);
		const token = sessionToken(model, options);
		const fusionHeaders: ProviderHeaders = token === undefined ? {} : { "Copilot-Session-Token": token };
		const warm = options?.canDispatchCacheWarm && webSocketWarm(options.canDispatchCacheWarm, options.signal);
		return {
			...withCopilotHeaders(context, { ...options, headers: { ...options?.headers, ...fusionHeaders } }),
			signal: warm?.signal ?? options?.signal,
			fetch: copilotResponsesWebSocketFetch(
				model.baseUrl,
				wireId,
				options?.websocketConnectTimeoutMs,
				options?.timeoutMs,
				// A replay such as Pi's cache warm goes on a socket of its own, so it never becomes the session's
				// continuation and the next real request still sends only its new items.
				options?.disableContinuation ? undefined : options?.sessionId,
				warm?.canSend,
			),
			maxRetries: 0,
		};
	};
	let current = modelsFor(catalogLimitsOf(undefined));
	// A model this provider serves over Responses runs on the WebSocket or not at all: `mai-code-2-flash` also
	// lists /chat/completions and answers 400 there. A Chat Completions entry has the levels its requests accept.
	const routesOf = (models: readonly Model<Api>[], allowed: Routes, context: FusionContext = "recommended") => {
		const variant = fusionVariant(models, context);
		return new Map(
			models.flatMap((model): [string, Model<Api>][] => {
				const wireId = catalogId(model.id);
				if (responsesIds.has(wireId)) {
					return model.id === `${wireId}-ws` && allowed.webSocket.has(wireId) ? [[wireId, variant(model)]] : [];
				}
				return model.id === wireId && allowed.chatCompletions.has(wireId) ? [[wireId, forRequest(variant(model))]] : [];
			}),
		);
	};
	const fusionLimitsOf = (models: readonly Model<Api>[], credential: Credential | undefined): FusionLimitsByContext => {
		const allowed = credential?.type === "oauth" ? allowedRoutes(credential) : noRoutes;
		const reachable = [...routesOf(models, allowed).values()].filter((model) => hasApi(model, "openai-responses"));
		const plain = reachable.length > 0 ? reachable : plainWebSocketModels(models);
		return { recommended: smallestLimits(plain), long: smallestLimits(plain.map(fusionVariant(models, "long"))) };
	};
	let fusionLimits = fusionLimitsOf(current, undefined);
	const allowedModels = <M extends Model<Api>>(models: readonly M[], next: typeof access): M[] => {
		const allowed = next.routes;
		return models.flatMap((model) => {
			if (hasApi(model, "openai-completions")) {
				return allowed.chatCompletions.has(catalogId(model.id)) ? [forRequest(model, next)] : [];
			}
			return allowed.webSocket.has(catalogId(model.id)) ? [model] : [];
		});
	};
	// Pi applies `filterModels` only to its built-in providers, so the list Pi shows for this one is filtered here, at
	// each refresh. Without a credential it is empty. Before the first refresh it is the whole catalog: Pi refreshes
	// before it resolves a session's model.
	let available: Model<CopilotApi>[] = current;
	const provider = createProvider<CopilotApi>({
		id,
		name,
		baseUrl: copilot.baseUrl,
		auth: {
			oauth: {
				...oauth,
				name,
				login: (interaction, options) =>
					safeOAuth(() => oauth.login(interaction, options), interaction.signal),
				refresh: (credential, signal) =>
					safeOAuth(() => oauth.refresh(credential, signal), signal),
				toAuth(credential) {
					access = accessOf(credential);
					if (access.routes.chatCompletions.size === 0 && access.routes.webSocket.size === 0) {
						throw new Error(
							"No verified Copilot Chat Completions or WebSocket models. Check access or sign in again.",
						);
					}
					return oauth.toAuth(credential);
				},
			},
		},
		models: current,
		filterModels(models, credential) {
			if (credential?.type !== "oauth" || credential.expires <= Date.now()) return [];
			return allowedModels(models, accessOf(credential));
		},
		api: {
			"openai-completions": {
				stream: (model, transcript, options) => {
					const context = withinBodyLimit(transcript);
					const request = forRequest(model);
					// The provider map types this entry for any API, but it only ever receives Chat Completions options.
					const sent: OpenAICompletionsOptions = completionsOptions(model, context, options);
					sent.reasoningEffort = acceptedLevel(request, sent.reasoningEffort);
					return withErrorHints(request, sent, (hinted) =>
						withCacheWrites(request, hinted, (counted) => completions.stream(request, context, counted)),
					);
				},
				streamSimple: (model, transcript, options) => {
					const context = withinBodyLimit(transcript);
					const request = forRequest(model);
					const sent = {
						...completionsOptions(model, context, options),
						reasoning: acceptedLevel(request, options?.reasoning),
					};
					return withErrorHints(request, sent, (hinted) =>
						withCacheWrites(request, hinted, (counted) => completions.streamSimple(request, context, counted)),
					);
				},
			},
			"openai-responses": {
				stream: (model, transcript, options) => {
					const context = withinBodyLimit(transcript);
					return withErrorHints(model, webSocketOptions(model, context, options), (hinted) =>
						responses.stream(model, context, hinted),
					);
				},
				streamSimple: (model, transcript, options) => {
					const context = withinBodyLimit(transcript);
					return withErrorHints(model, webSocketOptions(model, context, options), (hinted) =>
						responses.streamSimple(model, context, hinted),
					);
				},
			},
		},
	});
	// The sizes depend on the credential, which only a refresh sees. A refresh needs no network.
	return {
		...provider,
		getModels: () => available,
		getAllModels: () => classifier && access.classifier ? [...available, classifier] : available,
		async classify(model, context, options) {
			// Auth resolution can renew the credential between lookup and dispatch.
			if (classifier && access.classifier && model.provider === id && model.id === classifier.id &&
				model.api === classifier.api && copilot.classify) {
				return copilot.classify(model, context, options);
			}
			return {
				api: model.api, provider: id, model: model.id, answers: {}, timestamp: Date.now(),
				stopReason: "error", errorMessage: "Copilot Decisions is unavailable",
			};
		},
		automaticLevels(model) {
			if (model.provider !== id || !access.classifier) return [];
			const wire = catalogId(model.id);
			const route = hasApi(model, "openai-responses") ? access.routes.webSocket : access.routes.chatCompletions;
			if (!route.has(wire)) return [];
			// The wire ID can also back a converted chat entry. Its Chat Completions restrictions
			// do not apply to the WebSocket model.
			const request = hasApi(model, "openai-completions") ? forRequest(model) : model;
			const efforts = stringList(asRecord(access.modelInfo?.[wire])?.efforts);
			const selectable = getSupportedThinkingLevels(model);
			return getSupportedThinkingLevels(request).filter((level) =>
				selectable.includes(level) && efforts.includes(request.thinkingLevelMap?.[level] ?? level),
			);
		},
		catalogModels: () => current,
		async refreshModels(context) {
			const next = modelsFor(catalogLimitsOf(context.credential));
			const limits = fusionLimitsOf(next, context.credential);
			const credential = context.credential;
			const nextAccess = accessOf(credential?.type === "oauth" ? credential : undefined);
			const nextAvailable = allowedModels(next, nextAccess);
			await context.publish({
				update: () => {
					access = nextAccess;
					current = next;
					available = nextAvailable;
					fusionLimits = limits;
				},
			});
		},
		fusionModels: (context) => routesOf(current, access.routes, context),
		// The credential's catalog is read at sign-in and refresh. When it does not list the routed model, the model
		// /auto returns can still show that it takes the one API this provider has an entry for, as VS Code reads it.
		fusionModel(route, context) {
			const { modelId, endpoints } = route;
			const allowed = this.fusionModels(context).get(modelId);
			if (allowed || !endpoints || route.toolCalls === false) return allowed;
			const listed = { chatCompletions: new Set<string>(), webSocket: new Set<string>() };
			if (endpoints.includes("ws:/responses")) listed.webSocket.add(modelId);
			if (endpoints.includes("/chat/completions") && !endpoints.includes("/responses")) listed.chatCompletions.add(modelId);
			return routesOf(current, listed, context).get(modelId);
		},
		canReplay(sessionId, route, target, context) {
			if (fusion.liveRoute(sessionId) !== route || access.origin !== route.origin) return false;
			const current = this.fusionModel(route, context);
			return current?.id === target.model.id && current.api === target.model.api &&
				clampThinkingLevel(current, target.thinkingLevel) === target.thinkingLevel;
		},
		fusionLimits: () => fusionLimits,
	};
}

// Pi asks `route` for a model before each request of a session whose selection is `fusion`, and sends the request
// to the model it returns with the session's ID, so the provider finds the session's token.
function fusionModel(
	provider: CopilotCompatProvider,
	fusion: FusionRouter,
	limits: FusionLimits,
	effort: FusionEffort,
	savedLevel: (model: Model<Api>) => ModelThinkingLevel | undefined,
	auto: AutoEffort,
): ExtensionVirtualModel {
	const webSocket = plainWebSocketModels(provider.catalogModels());
	const resolve = (route: Route) => provider.fusionModel(route, effort.context);
	return {
		provider: id,
		id: effort.id,
		name: effort.name,
		thinkingLevels: ["off", ...EFFORT_LEVELS],
		...limits,
		async route(request, ctx) {
			const sessionId = ctx.sessionManager.getSessionId();
			const decision = auto.forRoute(request, ctx);
			// The level saved for the routed model wins over the one selected for Fusion, as when that model is picked.
			// Pi clamps the level again against its catalog entry, which for a converted model has Pi's built-in levels
			// and not the ones Copilot declares, so the level is clamped here against the entry as a request sees it.
			const routed = async (model: Model<Api>) => {
				const level = await decision?.level(model) ?? savedLevel(model) ?? request.thinkingLevel;
				return { model, thinkingLevel: clampThinkingLevel(model, level) };
			};
			if (request.reason === "direct") {
				const live = fusion.liveRoute(sessionId);
				const model = (live && resolve(live)) ?? request.previous?.model;
				if (model) return routed(model);
			}
			const [sample] = webSocket;
			if (!sample) throw new Error(NO_FUSION_MODEL);
			// Resolving the credential also records which models Fusion can reach with it.
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(sample);
			if (!auth.ok) throw new Error(auth.error);
			if (!auth.apiKey) throw new Error("Copilot Fusion requires a Copilot token");
			const reachable = provider.fusionModels(effort.context);
			if (reachable.size === 0) throw new Error(NO_FUSION_MODEL);
			const routeMessages = () => {
				if (request.reason !== "user") return request.messages;
				// Pi's chat conversion presents extension messages and shell output as user text.
				const users = ctx.sessionManager.buildSessionProjection?.().messages.filter((m) => m.role === "user");
				return users?.length ? users : request.messages;
			};
			const previous = fusion.liveRoute(sessionId)?.modelId;
			const checkEarly = decision?.checkEarly;
			const chosen = await fusion.route({
				checkEarly: checkEarly && (async (route) => {
					const model = resolve(route);
					return !!model && checkEarly(model);
				}),
				sessionId,
				origin: auth.baseUrl ?? sample.baseUrl,
				headers: { ...auth.headers, Authorization: `Bearer ${auth.apiKey}` },
				messages: routeMessages,
				userTurn: request.reason === "user",
				// Every image in the context goes with the request, as the Copilot-Vision-Request header counts them.
				hasImage: hasImages(request.messages),
				reachable: (route) => resolve(route) !== undefined,
				signal: request.signal,
			});
			const model = resolve(chosen);
			if (!model) throw new Error("Copilot Fusion routed the session to a model this credential no longer allows");
			const selected = () => ctx.model?.provider === id && ctx.model.id === effort.id;
			if (ctx.hasUI && request.reason === "user" && selected()) {
				const current = chosen.modelId;
				const result = !previous ? current : previous === current ? `${current} (kept)` : `${previous} → ${current}`;
				ctx.ui.setStatus(FUSION_STATUS, `Fusion: ${result}`);
			}
			const target = await routed(model);
			if (request.reason === "direct") return target;
			const { thinkingLevel } = request;
			const sameEffort = auto.trackRouteEffort(request.model, model, ctx);
			return {
				...target,
				canWarmCache: () =>
					selected() && ctx.thinkingLevel === thinkingLevel && ctx.sessionManager.getSessionId() === sessionId &&
					fusion.canReuse(sessionId, chosen) && provider.canReplay(sessionId, chosen, target, effort.context) && sameEffort(),
			};
		},
	};
}

function exposedModels(catalog: readonly Model<Api>[], limits: CatalogLimits): Model<CopilotApi>[] {
	return catalog.flatMap((builtin) => {
		const model: Model<Api> = {
			...builtin,
			headers: { ...COPILOT_HEADERS },
			maxTokens: limits.maxOutputTokens[builtin.id] ?? builtin.maxTokens,
			cost: limits.tokenPrices[builtin.id] ?? builtin.cost,
			inputLimits: withImageLimits(builtin, limits.imageLimits[builtin.id]),
		};
		const variants: Model<CopilotApi>[] = [chatCompletionsModel(model)];
		if (hasApi(model, "openai-responses")) {
			// Measured on Copilot: an entry was still read after 30 minutes and gone after 45, so Pi warms it at 27.
			// Nothing measured says how long Copilot keeps the entry under long retention, so that tier declares no
			// lifetime and Pi does not warm it.
			variants.push({
				...model,
				id: `${model.id}-ws`,
				provider: id,
				name: `${model.name} (WebSocket)`,
				promptCache: { short: 1800 },
				compat: model.id === "mai-code-2" || model.id === "mai-code-2-flash"
					? { ...model.compat, supportsLongCacheRetention: false }
					: model.compat,
			});
		}
		const window = limits.contextWindows[model.id];
		return variants.flatMap((variant) => (window ? sizedByWindow(variant, window) : contextSizes(variant)));
	});
}

// An entry for a model that Copilot's catalog lists and Pi's built-in catalog does not. It needs the catalog's name,
// context window, output limit and prices; without one of them the model stays out of the picker. Compatibility
// flags that Pi sets per model are left at their defaults.
function discoveredModels(known: ReadonlySet<string>, limits: CatalogLimits): Model<Api>[] {
	const ids = new Set([...limits.chatCompletions, ...limits.webSocket]);
	return [...ids].flatMap((modelId): Model<Api>[] => {
		const info = limits.modelInfo[modelId];
		const window = limits.contextWindows[modelId];
		const maxTokens = limits.maxOutputTokens[modelId];
		const cost = limits.tokenPrices[modelId];
		if (known.has(modelId) || !info || !window || maxTokens === undefined || !cost) return [];
		const base = {
			id: modelId,
			name: info.name,
			provider: id,
			baseUrl: DISCOVERED_BASE_URL,
			reasoning: info.efforts.length > 0,
			input: info.vision ? (["text", "image"] as const satisfies Model<Api>["input"]) : (["text"] as const satisfies Model<Api>["input"]),
			cost,
			contextWindow: window.full,
			maxTokens,
			headers: { ...COPILOT_HEADERS },
		};
		if (limits.webSocket.has(modelId)) {
			const model: Model<"openai-responses"> = { ...base, api: "openai-responses" };
			return [info.efforts.length > 0 ? withReasoningEffort(model, new Set(info.efforts)) : model];
		}
		// `chatCompletionsModel` gives a Claude entry its cache lifetimes only when its API is Anthropic Messages.
		return [
			{
				...base,
				api: "openai-completions",
				...(info.vendor === "Anthropic" ? { promptCache: { short: 300, long: 3600 } } : {}),
				compat: CONVERTED_COMPAT,
			},
		];
	});
}

function plainWebSocketModels(models: readonly Model<Api>[]): Model<Api>[] {
	return models.filter((model) => hasApi(model, "openai-responses") && model.id.endsWith("-ws"));
}

function fusionVariant(models: readonly Model<Api>[], context: FusionContext) {
	const byId = context === "long" ? new Map(models.map((model) => [model.id, model])) : undefined;
	return (plain: Model<Api>) => byId?.get(`${plain.id}-long`) ?? plain;
}

function smallestLimits(models: readonly Model<Api>[]): FusionLimits {
	return {
		contextWindow: Math.min(...models.map((model) => model.contextWindow)),
		maxTokens: Math.min(...models.map((model) => model.maxTokens)),
	};
}

// The plain entry holds the recommended size, so Pi compacts early, and `-long` holds the whole prompt budget.
function sizedByWindow<M extends Model<Api>>(model: M, window: ContextWindows[string]): M[] {
	const size = (contextWindow: number) => ({ contextWindow, maxTokens: Math.min(model.maxTokens, contextWindow) });
	if (window.recommended === undefined) return [{ ...model, ...size(window.full) }];
	return [
		{ ...model, ...size(window.recommended) },
		{ ...model, ...size(window.full), ...longContext(model) },
	];
}

// The smaller size is the default, so a fuzzy `--model` or a `/model` search ranks the `-long` entry below it.
// Without a rank, Pi's fuzzy `--model opus-5.5` picks `claude-opus-5.5-long`, the ID that sorts last.
function longContext(model: Model<Api>) {
	return { id: `${model.id}-long`, name: `${model.name} (long context)`, rank: LONG_CONTEXT_RANK };
}

function chatCompletionsModel(model: Model<Api>): Model<"openai-completions"> {
	if (hasApi(model, "openai-completions")) return { ...model, provider: id };
	return {
		...model,
		api: "openai-completions",
		provider: id,
		// Measured on Copilot: a Claude prompt cache entry lasts five minutes, or one hour when the request asks.
		promptCache: hasApi(model, "anthropic-messages") ? { short: 300, long: 3600 } : undefined,
		compat: CONVERTED_COMPAT,
	};
}

// How Copilot's Chat Completions takes a model that Pi's catalog serves on another API.
const CONVERTED_COMPAT: Model<"openai-completions">["compat"] = {
	supportsReasoningEffort: true,
	thinkingFormat: "openai",
	supportsStore: false,
	supportsUsageInStreaming: false,
	supportsLongCacheRetention: false,
	maxTokensField: "max_tokens",
};

// Copilot rejects a reasoning_effort outside the levels it declares, so every other level is hidden.
function withReasoningEffort<M extends Model<Api>>(model: M, levels: ReadonlySet<string>): M {
	const thinkingLevelMap: ThinkingLevelMap = { off: levels.has("none") ? "none" : null };
	for (const level of EFFORT_LEVELS) thinkingLevelMap[level] = levels.has(level) ? level : null;
	return {
		...model,
		reasoning: true,
		thinkingLevelMap,
	};
}

// Pi sends a level the map hides as is, and Copilot answers that with a 400.
function acceptedLevel<L extends keyof ThinkingLevelMap>(model: Model<Api>, level: L | undefined): L | undefined {
	if (level === undefined || !model.reasoning) return undefined;
	return model.thinkingLevelMap?.[level] === null ? undefined : level;
}

// The first price tier's limit is the context VS Code offers by default; `-long` is the model's whole window, at
// the higher price Copilot charges a request above that limit.
function contextSizes<M extends Model<Api>>(model: M): M[] {
	const limit = Math.min(...(model.cost.tiers ?? []).map((tier) => tier.inputTokensAbove));
	if (limit >= model.contextWindow) return [model];
	return [
		{ ...model, contextWindow: limit, maxTokens: Math.min(model.maxTokens, limit) },
		{ ...model, ...longContext(model) },
	];
}

function wantsLongCache(options: StreamOptions | undefined): boolean {
	const retention = options?.cacheRetention ?? options?.env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION;
	return retention === "long";
}

// Edits the request body before the caller's own hook sees it.
function withPayload<T extends StreamOptions>(options: T | undefined, edit: (payload: Record<string, unknown>) => void) {
	const next = options?.onPayload;
	const onPayload: StreamOptions["onPayload"] = async (payload, model) => {
		const body = asRecord(payload);
		if (body) edit(body);
		return next ? next(payload, model) : payload;
	};
	return { ...options, onPayload };
}

// Copilot caches a Claude prompt for five minutes by itself. With long retention the request marks the system
// prompt and the last message, and Copilot keeps the prefix up to each mark for one hour, at the higher write price.
function markLongCache(payload: Record<string, unknown>): void {
	const messages = payload.messages;
	if (!Array.isArray(messages)) return;
	const system = messages.find((message) => {
		const role = asRecord(message)?.role;
		return role === "system" || role === "developer";
	});
	for (const message of [system, messages.at(-1)]) {
		const record = asRecord(message);
		if (record) record.copilot_cache_control = { type: "ephemeral", ttl: "1h" };
	}
}

type CacheWrites = { total: number; oneHour?: number };

// Pi reads only `usage`, which can omit cache writes and does not say how long they last.
function withCacheWrites<T extends StreamOptions>(
	model: Model<Api>,
	options: T,
	start: (options: T) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	let writes: CacheWrites | undefined;
	const observe = options.onProviderStreamEvent;
	const source = start({
		...options,
		onProviderStreamEvent: (data, eventModel) => {
			const chunk = asRecord(data);
			// Pi takes the usage of the last chunk that has one, so the count is the one listed with it.
			if (chunk?.usage) writes = billedCacheWrites(chunk.copilot_usage);
			return observe?.(data, eventModel);
		},
	});
	async function* counted() {
		for await (const event of source) {
			if (writes && event.type === "done") countCacheWrites(model, event.message.usage, writes);
			yield event;
		}
	}
	return lazyStream(model, async () => counted(), undefined, options.signal);
}

// A failed request's message gets a hint for the last HTTP status Copilot answered, such as a 402 when the premium
// requests are used up. The WebSocket answers no HTTP status after its handshake, so its errors get none.
function withErrorHints<T extends StreamOptions>(
	model: Model<Api>,
	options: T,
	start: (options: T) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	let status: number | undefined;
	const observe = options.onResponse;
	const source = start({
		...options,
		onResponse: (response, responseModel) => {
			status = response.status;
			return observe?.(response, responseModel);
		},
	});
	async function* hinted() {
		for await (const event of source) {
			if (event.type === "error" && event.reason === "error" && event.error.errorMessage) {
				event.error.errorMessage = withHint(event.error.errorMessage, status);
			}
			yield event;
		}
	}
	return lazyStream(model, async () => hinted(), undefined, options.signal);
}

function billedCacheWrites(copilotUsage: unknown): CacheWrites | undefined {
	const details = asRecord(copilotUsage)?.token_details;
	if (!Array.isArray(details)) return undefined;
	let writes: CacheWrites | undefined;
	for (const detail of details) {
		const row = asRecord(detail);
		if (row?.token_type !== "cache_write" && row?.token_type !== "cache_write_1h") continue;
		const count = row.token_count;
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
		writes ??= { total: 0 };
		writes.total += count;
		if (!Number.isSafeInteger(writes.total)) return undefined;
		if (row.token_type === "cache_write_1h") writes.oneHour = (writes.oneHour ?? 0) + count;
	}
	return writes;
}

// `prompt_tokens` includes every write. Move only the writes Pi still counts as input.
function countCacheWrites(model: Model<Api>, usage: Usage, writes: CacheWrites): void {
	if (!Number.isSafeInteger(usage.cacheWrite) || usage.cacheWrite < 0) return;
	const unnamed = Math.max(0, writes.total - usage.cacheWrite);
	if (unnamed > usage.input) return;
	usage.input -= unnamed;
	usage.cacheWrite += unnamed;
	if (writes.oneHour !== undefined) usage.cacheWrite1h = writes.oneHour;
	calculateCost(model, usage);
}

// Responses classifies a rejected fetch by its signal, not by the name of the error.
// Only the transport's refusal cancels this warm, never a route lookup or another request.
function webSocketWarm(canDispatch: () => boolean, signal?: AbortSignal) {
	const veto = new AbortController();
	return {
		signal: signal ? AbortSignal.any([signal, veto.signal]) : veto.signal,
		canSend() {
			try {
				if (canDispatch() === true) return true;
			} catch {
				// An unavailable route also vetoes the send.
			}
			veto.abort();
			return false;
		},
	};
}

function withCopilotHeaders<T extends StreamOptions>(context: TranscriptContext, options?: T) {
	return { ...options, headers: { ...dynamicHeaders(context), ...options?.headers } };
}

async function safeOAuth(getCredential: () => Promise<OAuthCredential>, signal: AbortSignal): Promise<OAuthCredential> {
	try {
		return await getCredential();
	} catch {
		signal.throwIfAborted();
		// The native OAuth error can include an upstream response body.
		throw new Error("GitHub Copilot OAuth failed");
	}
}

function noCatalogRoutes(): CatalogRoutes {
	return {
		availableClassifierModelIds: [],
		chatCompletionsModelIds: [],
		webSocketModelIds: [],
		reasoningEffortLevels: {},
		contextWindows: {},
		maxOutputTokens: {},
		tokenPrices: {},
		imageLimits: {},
		modelInfo: {},
	};
}

// The catalog fields a credential already has. Every reader validates them again, so they are copied as stored.
// A field the credential lacks, as in one from an older version, stays empty.
function catalogRoutesOf(credential: OAuthCredential): CatalogRoutes {
	const routes = noCatalogRoutes();
	const stored = credential as Record<string, unknown>;
	for (const key of Object.keys(routes) as (keyof CatalogRoutes)[]) {
		if (stored[key] !== undefined) Object.assign(routes, { [key]: stored[key] });
	}
	return routes;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function stringList(value: unknown): readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : [];
}

function readCatalogRoutes(
	payload: unknown,
	availableModelIds: unknown,
	builtinCosts: ReadonlyMap<string, ModelCost>,
): CatalogRoutes {
	const data = asRecord(payload)?.data;
	const chatCompletions = new Set<string>();
	const webSocket = new Set<string>();
	const efforts = new Map<string, string[]>();
	const windows = new Map<string, ContextWindows[string]>();
	const outputs = new Map<string, number>();
	const prices = new Map<string, ModelCost>();
	const images = new Map<string, ImageLimits[string]>();
	const info = new Map<string, ModelInfo[string]>();
	const available = new Set(stringList(availableModelIds));
	let decisions = false;
	let denied = false;
	const now = Date.now();
	for (const raw of Array.isArray(data) ? data : []) {
		const item = asRecord(raw);
		if (!item || typeof item.id !== "string") continue;
		if (item.id === DECISION_MODEL) {
			const policy = asRecord(item.policy)?.state;
			if (policy !== undefined && policy !== "enabled") denied = true;
			if (asRecord(item.capabilities)?.type === "decisions" && stringList(item.supported_endpoints).includes("/v1/decisions")) {
				decisions = true;
			}
			continue;
		}
		const supports = asRecord(asRecord(item.capabilities)?.supports);
		if (asRecord(item.policy)?.state === "disabled" || supports?.tool_calls === false) {
			// A contradictory duplicate cannot re-add a denied ID.
			available.delete(item.id);
			chatCompletions.delete(item.id);
			webSocket.delete(item.id);
			efforts.delete(item.id);
			windows.delete(item.id);
			outputs.delete(item.id);
			prices.delete(item.id);
			images.delete(item.id);
			info.delete(item.id);
		} else if (available.has(item.id)) {
			const endpoints = stringList(item.supported_endpoints);
			// VS Code never calls a model that lists /responses on Chat Completions. `mai-code-2` and
			// `mai-code-2-flash` list both, and Copilot answers a Chat Completions request to either with a 400.
			if (endpoints.includes("/chat/completions") && !endpoints.includes("/responses")) {
				chatCompletions.add(item.id);
				const levels = stringList(supports?.reasoning_effort);
				if (levels.length > 0) efforts.set(item.id, [...levels]);
			}
			if (endpoints.includes("ws:/responses")) webSocket.add(item.id);
			const window = readContextWindow(item);
			if (window) windows.set(item.id, window);
			const output = positive(asRecord(asRecord(item.capabilities)?.limits)?.max_output_tokens);
			if (output !== undefined) outputs.set(item.id, output);
			const cost = readTokenPrices(asRecord(item.billing), now, builtinCosts.get(item.id));
			if (cost) prices.set(item.id, cost);
			const vision = readVisionLimits(item);
			if (vision) images.set(item.id, vision);
			if (typeof item.name === "string" && item.name.trim()) {
				info.set(item.id, {
					name: item.name.trim(),
					...(typeof item.vendor === "string" ? { vendor: item.vendor } : {}),
					vision: supports?.vision === true,
					efforts: [...stringList(supports?.reasoning_effort)],
				});
			}
		}
	}
	return {
		availableClassifierModelIds: decisions && !denied ? [DECISION_MODEL] : [],
		chatCompletionsModelIds: [...chatCompletions],
		webSocketModelIds: [...webSocket],
		reasoningEffortLevels: Object.fromEntries(efforts),
		contextWindows: Object.fromEntries(windows),
		maxOutputTokens: Object.fromEntries(outputs),
		tokenPrices: Object.fromEntries(prices),
		imageLimits: Object.fromEntries(images),
		modelInfo: Object.fromEntries(info),
	};
}

function servesEndpoint(item: Record<string, unknown>): boolean {
	const endpoints = stringList(item.supported_endpoints);
	return endpoints.includes("ws:/responses") || (endpoints.includes("/chat/completions") && !endpoints.includes("/responses"));
}

function readVisionLimits(item: Record<string, unknown>): ImageLimits[string] | undefined {
	return storedImageLimits(asRecord(asRecord(item.capabilities)?.limits)?.vision, "max_prompt_image_size", "max_prompt_images");
}

function storedImageLimits(value: unknown, bytesKey: string, countKey: string): ImageLimits[string] | undefined {
	const vision = asRecord(value);
	const maxBytes = positive(vision?.[bytesKey]);
	const maxImages = positive(vision?.[countKey]);
	if (maxBytes === undefined && maxImages === undefined) return undefined;
	return {
		...(maxBytes === undefined ? {} : { maxBytes: Math.floor(maxBytes) }),
		...(maxImages === undefined ? {} : { maxImages: Math.floor(maxImages) }),
	};
}

// Pi resizes an image before it enters the session until its base64 fits `resize.maxBytes`. Copilot's limit is in
// bytes without saying whether it counts the file or its base64, so the base64 gets the smaller of the two limits,
// which holds under either reading. Pi 1.9.1 reads `maxPerMessage` into the model but does not act on it yet.
function withImageLimits(model: Model<Api>, limits: ImageLimits[string] | undefined): Model<Api>["inputLimits"] {
	if (!limits || !model.input.includes("image")) return model.inputLimits;
	const images = model.inputLimits?.images;
	const resize = images?.resize;
	return {
		...model.inputLimits,
		images: {
			...images,
			...(limits.maxBytes === undefined
				? {}
				: { resize: { ...resize, maxBytes: Math.min(resize?.maxBytes ?? PI_IMAGE_MAX_BYTES, limits.maxBytes) } }),
			...(limits.maxImages === undefined ? {} : { maxPerMessage: limits.maxImages }),
		},
	};
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// VS Code's rule: the full prompt budget leaves room for the output inside the context window. A model
// that bills a long-context tier gets its whole window as the base. The recommended size is the first
// tier's prompt limit, which an earlier catalog spelled `context_max`.
function readContextWindow(item: Record<string, unknown>): ContextWindows[string] | undefined {
	const limits = asRecord(asRecord(item.capabilities)?.limits);
	const prices = asRecord(asRecord(item.billing)?.token_prices);
	const contextWindow = positive(limits?.max_context_window_tokens);
	const base =
		prices?.long_context !== undefined && contextWindow !== undefined
			? contextWindow
			: (positive(limits?.max_prompt_tokens) ?? contextWindow);
	if (base === undefined) return undefined;
	const output = Math.floor(Math.min(positive(limits?.max_output_tokens) ?? 4096, base * 0.15));
	const full = Math.min(base, (contextWindow ?? base + output) - output);
	if (full <= 0) return undefined;
	const tier = asRecord(prices?.default);
	const recommended = positive(tier?.max_prompt_tokens) ?? positive(tier?.context_max);
	return recommended !== undefined && recommended < full ? { full, recommended } : { full };
}

// Copilot lists whole credits (USD 0.01) per batch_size tokens, before a running promotion's discount, and a
// batch_size of 0 where every price is 0. The listed number drops the fraction of a credit, so a built-in rate
// that rounds down to it is the exact one. The long-context tier starts above the default tier's prompt limit.
function readTokenPrices(
	billing: Record<string, unknown> | undefined,
	now: number,
	builtin: ModelCost | undefined,
): ModelCost | undefined {
	const prices = asRecord(billing?.token_prices);
	const promo = asRecord(billing?.promo);
	const discount = positive(promo?.discount_percent);
	const endsAt = promo?.ends_at;
	const running =
		discount !== undefined &&
		discount <= 100 &&
		(endsAt === undefined || (typeof endsAt === "string" && Date.parse(endsAt) > now));
	const paid = running ? 100 - discount : 100;
	const batch = positive(prices?.batch_size);
	const rate = (value: unknown, exact: number | undefined) => {
		const price = nonNegative(value);
		if (price === 0 && batch === undefined) return 0;
		if (price === undefined || batch === undefined) return undefined;
		// Compare credits per batch before the discount, as the catalog lists them.
		if (exact !== undefined && Math.floor((exact * batch) / 10_000 + 1e-9) === price) {
			return paid === 100 ? exact : (exact * paid) / 100;
		}
		return (price * paid * 100) / batch;
	};
	const tier = (value: unknown, exact: ModelCostRates | undefined): ModelCostRates | undefined => {
		const listed = asRecord(value);
		const input = rate(listed?.input_price, exact?.input);
		const output = rate(listed?.output_price, exact?.output);
		// API version 2026-09-21 renamed `cache_price` to `cache_read_price`.
		const cacheRead = rate(listed?.cache_read_price ?? listed?.cache_price, exact?.cacheRead);
		const cacheWrite = rate(listed?.cache_write_price, exact?.cacheWrite);
		if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
			return undefined;
		}
		return { input, output, cacheRead, cacheWrite };
	};
	const base = tier(prices?.default, builtin);
	if (!base || prices?.long_context === undefined) return base;
	const defaultTier = asRecord(prices.default);
	const limit = positive(defaultTier?.max_prompt_tokens) ?? positive(defaultTier?.context_max);
	const long = tier(prices.long_context, builtin?.tiers?.find((item) => item.inputTokensAbove === limit));
	if (!long) return undefined;
	const longTier = asRecord(prices.long_context);
	const same = ["input_price", "output_price", "cache_price", "cache_read_price", "cache_write_price"].every(
		(key) => longTier?.[key] === defaultTier?.[key],
	);
	return same || limit === undefined ? base : { ...base, tiers: [{ inputTokensAbove: limit, ...long }] };
}

function catalogLimitsOf(credential: unknown): CatalogLimits {
	const stored = asRecord(credential);
	const allowed = credential !== undefined && asRecord(credential)?.type === "oauth" ? allowedRoutes(credential as OAuthCredential) : noRoutes;
	const limits: CatalogLimits = {
		contextWindows: {},
		maxOutputTokens: {},
		tokenPrices: {},
		imageLimits: {},
		modelInfo: {},
		...allowed,
	};
	for (const [modelId, value] of Object.entries(asRecord(stored?.contextWindows) ?? {})) {
		const window = asRecord(value);
		const full = positive(window?.full);
		if (full === undefined) continue;
		const recommended = positive(window?.recommended);
		limits.contextWindows[modelId] = recommended !== undefined && recommended < full ? { full, recommended } : { full };
	}
	for (const [modelId, value] of Object.entries(asRecord(stored?.maxOutputTokens) ?? {})) {
		const tokens = positive(value);
		if (tokens !== undefined) limits.maxOutputTokens[modelId] = tokens;
	}
	for (const [modelId, value] of Object.entries(asRecord(stored?.tokenPrices) ?? {})) {
		const cost = storedCost(value);
		if (cost) limits.tokenPrices[modelId] = cost;
	}
	for (const [modelId, value] of Object.entries(asRecord(stored?.imageLimits) ?? {})) {
		const images = storedImageLimits(value, "maxBytes", "maxImages");
		if (images) limits.imageLimits[modelId] = images;
	}
	for (const [modelId, value] of Object.entries(asRecord(stored?.modelInfo) ?? {})) {
		const entry = asRecord(value);
		if (typeof entry?.name !== "string" || !entry.name) continue;
		limits.modelInfo[modelId] = {
			name: entry.name,
			...(typeof entry.vendor === "string" ? { vendor: entry.vendor } : {}),
			vision: entry.vision === true,
			efforts: [...stringList(entry.efforts)],
		};
	}
	return limits;
}

function storedCost(value: unknown): ModelCost | undefined {
	const rates = storedRates(value);
	const stored = asRecord(value)?.tiers;
	if (!rates || stored === undefined) return rates;
	if (!Array.isArray(stored)) return undefined;
	const tiers = stored.flatMap((item) => {
		const tierRates = storedRates(item);
		const inputTokensAbove = positive(asRecord(item)?.inputTokensAbove);
		return tierRates && inputTokensAbove !== undefined ? [{ ...tierRates, inputTokensAbove }] : [];
	});
	return tiers.length === stored.length ? { ...rates, tiers } : undefined;
}

function storedRates(value: unknown): ModelCostRates | undefined {
	const stored = asRecord(value);
	const input = nonNegative(stored?.input);
	const output = nonNegative(stored?.output);
	const cacheRead = nonNegative(stored?.cacheRead);
	const cacheWrite = nonNegative(stored?.cacheWrite);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
		return undefined;
	}
	return { input, output, cacheRead, cacheWrite };
}

function effortLevels(credential: OAuthCredential): Map<string, ReadonlySet<string>> {
	const levels = new Map<string, ReadonlySet<string>>();
	for (const [modelId, value] of Object.entries(asRecord(credential.reasoningEffortLevels) ?? {})) {
		const declared = stringList(value);
		if (declared.length > 0) levels.set(modelId, new Set(declared));
	}
	return levels;
}

function allowedRoutes(credential: OAuthCredential): Routes {
	const available = new Set(stringList(credential.availableModelIds));
	const select = (value: unknown) => new Set(stringList(value).filter((modelId) => available.has(modelId)));
	return {
		chatCompletions: select(credential.chatCompletionsModelIds),
		webSocket: select(credential.webSocketModelIds),
	};
}
