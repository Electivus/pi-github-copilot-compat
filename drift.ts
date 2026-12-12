const dimensions = ["code_gen", "debugging", "reasoning", "tool_use"] as const;
type Scores = Record<(typeof dimensions)[number], number>;

export type Drift = {
	anchor: Scores;
	sigma: Scores;
	threshold: number;
	context: number;
	factor: number;
	max: number;
	turns: number;
	remaining: number;
	window: number;
};

function count(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scores(value: unknown, valid: (n: number) => boolean): Scores | undefined {
	if (!record(value)) return;
	const { code_gen, debugging, reasoning, tool_use } = value;
	const accepts = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && valid(n);
	if (accepts(code_gen) && accepts(debugging) && accepts(reasoning) && accepts(tool_use)) {
		return { code_gen, debugging, reasoning, tool_use };
	}
}

export function readDrift(body: Record<string, unknown>): Drift | undefined {
	const config = body.multi_turn;
	if (body.multi_turn_mode !== "model_cards" || !record(config)) return;
	const { enabled, sigma, initial_skip, anchor_skip, backoff_coefficient, max_skip, context_window, escalate_threshold } = config;
	if (enabled !== true || !count(initial_skip) || !count(anchor_skip) || !count(max_skip) ||
		!count(context_window) || initial_skip > max_skip || anchor_skip > max_skip ||
		typeof backoff_coefficient !== "number" || !Number.isFinite(backoff_coefficient) || backoff_coefficient < 1 ||
		typeof escalate_threshold !== "number" || !Number.isFinite(escalate_threshold) || escalate_threshold <= 0) return;
	const scale = scores(sigma, (n) => n > 0);
	const anchor = scores(body.hydra_scores, (n) => n >= 0 && n <= 1);
	if (!scale || !anchor) return;
	return {
		anchor, sigma: scale, threshold: escalate_threshold, context: context_window,
		factor: backoff_coefficient, max: max_skip, turns: 0, remaining: anchor_skip, window: initial_skip,
	};
}

// Inferred policy: only increases from the accepted route contribute to the distance.
export function escalates(current: Drift, next: Drift): boolean {
	const increases = dimensions.map((key) =>
		Math.max(0, next.anchor[key] - current.anchor[key]) / current.sigma[key]);
	return Math.hypot(...increases) >= current.threshold;
}

export function hold(current: Drift, next: Drift): Drift {
	return {
		...next, anchor: current.anchor, turns: current.turns,
		remaining: Math.min(current.window, next.max),
		window: Math.min(Math.floor(current.window * next.factor), next.max),
	};
}
