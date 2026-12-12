import { excerpt } from "./prompt.ts";

export const FUSION_MODEL_ID = "fusion";

// The `/auto` tier of each Fusion effort. Copilot bills a request with a token from `balance` as Fusion (Standard) and
// one from `intelligence` as Fusion (High); it rejects `efficiency` with `fusion: true`.
export type FusionTier = "balance" | "intelligence";

export type FusionEffort = { id: string; name: string; tier: FusionTier };

export const FUSION_EFFORTS: readonly FusionEffort[] = [
	{ id: FUSION_MODEL_ID, name: "Copilot Fusion (Standard)", tier: "balance" },
	{ id: "fusion-high", name: "Copilot Fusion (High)", tier: "intelligence" },
];

// Some corporate proxies block a large upload on every path except /chat/completions.
const PROMPT_LIMIT = 2_000;
const TIMEOUT_MS = 5_000;
// VS Code routes a session again five minutes before its token expires, so a long request does not outlive it.
const RENEW_BEFORE_MS = 5 * 60 * 1_000;

export type Route = {
	modelId: string;
	sessionToken: string;
	expiresAt: number;
	// Whether the routing call said the session has an image.
	withImage: boolean;
	// From the model /auto returns, when it sends them.
	endpoints?: readonly string[];
	vision?: boolean;
	toolCalls?: boolean;
};

export type RoutingRequest = {
	sessionId: string;
	origin: string;
	headers: Record<string, string>;
	prompt: string;
	hasImage: boolean;
	reachable: (route: Route) => boolean;
	signal?: AbortSignal;
};

type Session =
	| { state: "routing"; route: Promise<Route> }
	| { state: "ready"; route: Route }
	| { state: "compacted"; route: Route };

export type FusionRouter = {
	route(request: RoutingRequest): Promise<Route>;
	compacted(sessionId: string): void;
	liveRoute(sessionId: string): Route | undefined;
	forget(sessionId: string): void;
};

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
			if (!session || Date.now() >= session.route.expiresAt - RENEW_BEFORE_MS) {
				return track(sessionId, requestRoute(request, tier), undefined);
			}
			switch (session.state) {
				case "ready":
					// VS Code routes again when a turn brings an image and the session's model may not read it.
					if (request.hasImage && !seesImages(session.route)) {
						return track(sessionId, routeAgain(session.route, request, tier), session);
					}
					return session.route;
				case "compacted":
					return track(sessionId, routeAgain(session.route, request, tier), session);
			}
		},
		compacted(sessionId) {
			const session = sessions.get(sessionId);
			if (session?.state === "ready") sessions.set(sessionId, { state: "compacted", route: session.route });
		},
		liveRoute(sessionId) {
			const session = sessions.get(sessionId);
			if (!session || session.state === "routing" || Date.now() >= session.route.expiresAt) return undefined;
			return session.route;
		},
		forget(sessionId) {
			sessions.delete(sessionId);
		},
	};
}

function seesImages(route: Route): boolean {
	return route.vision ?? route.withImage;
}

async function routeAgain(previous: Route, request: RoutingRequest, tier: FusionTier): Promise<Route> {
	try {
		return await requestRoute(request, tier);
	} catch (error) {
		if (request.signal?.aborted) throw error;
		return previous;
	}
}

async function requestRoute(request: RoutingRequest, tier: FusionTier): Promise<Route> {
	const route = await select(request, tier);
	if (!request.reachable(route)) {
		throw new Error(
			`Copilot Fusion picked ${route.modelId}, which this provider cannot reach. Pick another model for this turn.`,
		);
	}
	return route;
}

async function select({ origin, headers, prompt, hasImage, signal }: RoutingRequest, tier: FusionTier): Promise<Route> {
	const url = URL.parse("/auto", origin);
	if (url?.protocol !== "https:") throw new Error("Fusion routing requires an HTTPS origin");
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-09-21" },
			body: JSON.stringify({
				prompt: excerpt(prompt, PROMPT_LIMIT, "codePoint"),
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
		route = parseRoute(await response.json(), hasImage);
	} catch {
		signal?.throwIfAborted();
	}
	if (!route) throw new Error("Fusion routing returned an invalid response");
	return route;
}

function parseRoute(body: unknown, withImage: boolean): Route | undefined {
	if (!isRecord(body) || !isRecord(body.selected_model)) return undefined;
	const modelId = body.selected_model.id;
	const { session_token: sessionToken, expires_at: expiresAt } = body;
	if (typeof modelId !== "string" || modelId === "") return undefined;
	if (typeof sessionToken !== "string" || sessionToken === "") return undefined;
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
	const { supported_endpoints: endpoints, capabilities } = body.selected_model;
	const supports = isRecord(capabilities) && isRecord(capabilities.supports) ? capabilities.supports : {};
	return {
		modelId,
		sessionToken,
		expiresAt: expiresAt * 1_000,
		withImage,
		...(Array.isArray(endpoints) ? { endpoints: endpoints.filter((item) => typeof item === "string") } : {}),
		...(typeof supports.vision === "boolean" ? { vision: supports.vision } : {}),
		...(typeof supports.tool_calls === "boolean" ? { toolCalls: supports.tool_calls } : {}),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
