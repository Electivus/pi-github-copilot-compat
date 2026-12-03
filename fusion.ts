export const FUSION_MODEL_ID = "fusion";

// Some corporate proxies block a large upload on every path except /chat/completions.
const PROMPT_LIMIT = 2_000;
const TIMEOUT_MS = 5_000;

export type Route = { modelId: string; sessionToken: string; expiresAt: number };

export type RoutingRequest = {
	sessionId: string | undefined;
	origin: string;
	headers: Record<string, string>;
	prompt: string;
	hasImage: boolean;
	reachable: ReadonlySet<string>;
	fetch: typeof globalThis.fetch;
	signal?: AbortSignal;
};

type Session =
	| { state: "routing"; route: Promise<Route> }
	| { state: "ready"; route: Route }
	| { state: "compacted"; route: Route };

export type FusionRouter = {
	route(request: RoutingRequest): Promise<Route>;
	compacted(sessionId: string): void;
};

export function createFusionRouter(): FusionRouter {
	const sessions = new Map<string, Session>();
	const track = (sessionId: string, route: Promise<Route>, onReject: () => void) => {
		sessions.set(sessionId, { state: "routing", route });
		route.then((ready) => sessions.set(sessionId, { state: "ready", route: ready }), onReject);
		return route;
	};
	return {
		async route(request) {
			const { sessionId } = request;
			if (sessionId === undefined) return requestRoute(request);
			const session = sessions.get(sessionId);
			if (session?.state === "routing") return session.route;
			if (!session || Date.now() >= session.route.expiresAt) {
				return track(sessionId, requestRoute(request), () => sessions.delete(sessionId));
			}
			switch (session.state) {
				case "ready":
					return session.route;
				case "compacted":
					return track(sessionId, routeAgain(session.route, request), () => sessions.set(sessionId, session));
			}
		},
		compacted(sessionId) {
			const session = sessions.get(sessionId);
			if (session?.state === "ready") sessions.set(sessionId, { state: "compacted", route: session.route });
		},
	};
}

async function routeAgain(previous: Route, request: RoutingRequest): Promise<Route> {
	try {
		return await requestRoute(request);
	} catch (error) {
		if (request.signal?.aborted) throw error;
		return previous;
	}
}

async function requestRoute(request: RoutingRequest): Promise<Route> {
	const route = await select(request);
	if (!request.reachable.has(route.modelId)) {
		throw new Error(
			`Copilot Fusion picked ${route.modelId}, which this provider cannot reach. Pick another model for this turn.`,
		);
	}
	return route;
}

async function select({ origin, headers, prompt, hasImage, fetch, signal }: RoutingRequest): Promise<Route> {
	const url = URL.parse("/auto", origin);
	if (url?.protocol !== "https:") throw new Error("Fusion routing requires an HTTPS origin");
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-09-21" },
			body: JSON.stringify({
				prompt: Array.from(prompt).slice(0, PROMPT_LIMIT).join(""),
				tier: "balance",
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
		route = parseRoute(await response.json());
	} catch {
		signal?.throwIfAborted();
	}
	if (!route) throw new Error("Fusion routing returned an invalid response");
	return route;
}

function parseRoute(body: unknown): Route | undefined {
	if (!isRecord(body) || !isRecord(body.selected_model)) return undefined;
	const modelId = body.selected_model.id;
	const { session_token: sessionToken, expires_at: expiresAt } = body;
	if (typeof modelId !== "string" || modelId === "") return undefined;
	if (typeof sessionToken !== "string" || sessionToken === "") return undefined;
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
	return { modelId, sessionToken, expiresAt: expiresAt * 1_000 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
