import type { Message } from "@earendil-works/pi-ai";
import { escalates, hold, readDrift, type Drift } from "./drift.ts";
import { excerpt, priorRequests, requestText } from "./prompt.ts";

export const FUSION_MODEL_ID = "fusion";

// The `/auto` tier of each Fusion effort. Copilot bills a request with a token from `balance` as Fusion (Standard) and
// one from `intelligence` as Fusion (High); it rejects `efficiency` with `fusion: true`.
export type FusionTier = "balance" | "intelligence";

export type FusionContext = "recommended" | "long";
export type FusionEffort = { id: string; name: string; tier: FusionTier; context: FusionContext };

export const FUSION_EFFORTS: readonly FusionEffort[] = [
	{ id: FUSION_MODEL_ID, name: "Copilot Fusion (Standard)", tier: "balance", context: "recommended" },
	{ id: "fusion-high", name: "Copilot Fusion (High)", tier: "intelligence", context: "recommended" },
	{ id: "fusion-long", name: "Copilot Fusion (Standard) (long context)", tier: "balance", context: "long" },
	{ id: "fusion-high-long", name: "Copilot Fusion (High) (long context)", tier: "intelligence", context: "long" },
];

// Some corporate proxies block a large upload on every path except /chat/completions.
const PROMPT_LIMIT = 2_000;
const TIMEOUT_MS = 5_000;
// VS Code routes a session again five minutes before its token expires, so a long request does not outlive it.
const RENEW_BEFORE_MS = 5 * 60 * 1_000;

export type Route = {
	origin: string;
	modelId: string;
	sessionToken: string;
	expiresAt: number;
	// Whether the routing call said the session has an image.
	withImage: boolean;
	// From the model /auto returns, when it sends them.
	endpoints?: readonly string[];
	vision?: boolean;
	toolCalls?: boolean;
	drift?: Drift;
};

export type RoutingRequest = {
	sessionId: string;
	origin: string;
	headers: Record<string, string>;
	messages: () => readonly Message[];
	userTurn: boolean;
	checkEarly?: (route: Route) => Promise<boolean>;
	hasImage: boolean;
	reachable: (route: Route) => boolean;
	signal?: AbortSignal;
};

type Session =
	| { state: "routing"; route: Promise<Route> }
	| { state: "ready" | "requested"; route: Route }
	| { state: "compacted"; route: Route };

export type FusionRouter = {
	route(request: RoutingRequest): Promise<Route>;
	compacted(sessionId: string): void;
	requestSelection(sessionId: string): void;
	liveRoute(sessionId: string): Route | undefined;
	canReuse(sessionId: string, route: Route): boolean;
	forget(sessionId: string): void;
};

function needsRenewal(route: Route): boolean {
	return Date.now() >= route.expiresAt - RENEW_BEFORE_MS;
}

export function createFusionRouter(tier: FusionTier = "balance"): FusionRouter {
	const sessions = new Map<string, Session>();
	const track = (sessionId: string, route: Promise<Route>, onFailure: Session | undefined) => {
		const routing: Session = { state: "routing", route };
		sessions.set(sessionId, routing);
		const settle = (next: Session | undefined) => {
			if (sessions.get(sessionId) !== routing) return;
			if (next) sessions.set(sessionId, next);
			else sessions.delete(sessionId);
		};
		route.then(
			(ready) => settle({ state: "ready", route: ready }),
			() => settle(onFailure),
		);
		return route;
	};
	return {
		async route(request) {
			const { sessionId } = request;
			const session = sessions.get(sessionId);
			if (session?.state === "routing") return session.route;
			if (!session || needsRenewal(session.route)) {
				return track(sessionId, requestRoute(request, tier), undefined);
			}
			switch (session.state) {
				case "requested":
				case "ready":
					if (session.state === "requested" && request.userTurn) {
						return track(sessionId, routeAgain(session.route, request, tier), { state: "ready", route: session.route });
					}
					// VS Code routes again when a turn brings an image and the session's model may not read it.
					if (request.hasImage && !seesImages(session.route)) {
						return track(sessionId, routeAgain(session.route, request, tier), session);
					}
					if (request.userTurn && session.route.drift) {
						const drift = session.route.drift;
						const scheduled = drift.remaining === 0;
						const next = {
							...session.route,
							drift: { ...drift, turns: drift.turns + 1, remaining: Math.max(0, drift.remaining - 1) },
						};
						if (scheduled || request.checkEarly) {
							return track(sessionId, checkDrift(next, request, tier, scheduled), session);
						}
						session.route = next;
					}
					return session.route;
				case "compacted":
					return track(sessionId, routeAgain(session.route, request, tier), session);
			}
		},
		requestSelection(sessionId) {
			const session = sessions.get(sessionId);
			if (session?.state === "ready") session.state = "requested";
		},
		compacted(sessionId) {
			const session = sessions.get(sessionId);
			if (session && session.state !== "routing") sessions.set(sessionId, { state: "compacted", route: session.route });
		},
		liveRoute(sessionId) {
			const session = sessions.get(sessionId);
			if (!session || session.state === "routing" || Date.now() >= session.route.expiresAt) return undefined;
			return session.route;
		},
		canReuse(sessionId, route) {
			const session = sessions.get(sessionId);
			return session?.state === "ready" && session.route === route && !needsRenewal(route);
		},
		forget(sessionId) {
			sessions.delete(sessionId);
		},
	};
}

function seesImages(route: Route): boolean {
	return route.vision ?? route.withImage;
}

async function checkDrift(previous: Route & { drift: Drift }, request: RoutingRequest, tier: FusionTier, scheduled: boolean): Promise<Route> {
	if (!scheduled) {
		const early = await request.checkEarly?.(previous);
		request.signal?.throwIfAborted();
		if (!early) return previous;
	}
	const { drift } = previous;
	try {
		const candidate = await requestRoute(request, tier, drift);
		if (!candidate.drift) return { ...previous, drift: undefined };
		if (escalates(drift, candidate.drift)) return candidate;
		return scheduled ? { ...previous, drift: hold(drift, candidate.drift) } : previous;
	} catch (error) {
		if (request.signal?.aborted) throw error;
		return previous;
	}
}

async function routeAgain(previous: Route, request: RoutingRequest, tier: FusionTier): Promise<Route> {
	try {
		return await requestRoute(request, tier);
	} catch (error) {
		if (request.signal?.aborted) throw error;
		return previous;
	}
}

async function requestRoute(request: RoutingRequest, tier: FusionTier, drift?: Drift): Promise<Route> {
	const route = await select(request, tier, drift);
	if (!request.reachable(route)) {
		throw new Error(
			`Copilot Fusion picked ${route.modelId}, which this provider cannot reach. Pick another model for this turn.`,
		);
	}
	return route;
}

function routingPrompt(messages: readonly Message[], drift?: Drift): string {
	const user = messages.findLast((m) => m.role === "user");
	let prompt = user ? excerpt(requestText(user), PROMPT_LIMIT, "codePoint") : "";
	if (!drift) return prompt;
	let remaining = PROMPT_LIMIT - Array.from(prompt).length;
	for (const text of priorRequests(messages, drift.context)) {
		if (remaining <= 2) break;
		const points = Array.from(text).slice(2 - remaining);
		prompt = points.join("") + "\n\n" + prompt;
		remaining -= points.length + 2;
	}
	return prompt;
}

async function select({ origin, headers, messages, hasImage, signal }: RoutingRequest, tier: FusionTier, drift?: Drift): Promise<Route> {
	const url = URL.parse("/auto", origin);
	if (url?.protocol !== "https:") throw new Error("Fusion routing requires an HTTPS origin");
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-09-21" },
			body: JSON.stringify({
				prompt: routingPrompt(messages(), drift),
				multi_turn: drift && {
					routing_intent: "drift_check",
					turns_since_anchor: drift.turns,
					current_skip_window: drift.window,
					anchor_cap_vector: drift.anchor,
				},
				tier,
				fusion: true,
				...(hasImage ? { has_image: true } : {}),
			}),
			redirect: "error",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} catch {
		signal?.throwIfAborted();
		throw new Error(timeout.aborted ? "Fusion routing timed out" : "Fusion routing failed");
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Fusion routing failed with HTTP ${response.status}`);
	}
	let route: Route | undefined;
	try {
		route = parseRoute(await response.json(), url.origin, hasImage);
	} catch {
		signal?.throwIfAborted();
	}
	if (!route) throw new Error("Fusion routing returned an invalid response");
	return route;
}

function parseRoute(body: unknown, origin: string, withImage: boolean): Route | undefined {
	if (!isRecord(body) || !isRecord(body.selected_model)) return undefined;
	const modelId = body.selected_model.id;
	const { session_token: sessionToken, expires_at: expiresAt } = body;
	if (typeof modelId !== "string" || modelId === "") return undefined;
	if (typeof sessionToken !== "string" || sessionToken === "") return undefined;
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
	const { supported_endpoints: endpoints, capabilities } = body.selected_model;
	const supports = isRecord(capabilities) && isRecord(capabilities.supports) ? capabilities.supports : {};
	return {
		origin,
		modelId,
		sessionToken,
		expiresAt: expiresAt * 1_000,
		drift: readDrift(body),
		withImage,
		...(Array.isArray(endpoints) ? { endpoints: endpoints.filter((item) => typeof item === "string") } : {}),
		...(typeof supports.vision === "boolean" ? { vision: supports.vision } : {}),
		...(typeof supports.tool_calls === "boolean" ? { toolCalls: supports.tool_calls } : {}),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
