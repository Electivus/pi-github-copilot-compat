// Copilot's request allowance, as it reports it on each reply, and hints for the HTTP statuses that need the user.

import { createHash } from "node:crypto";

export type CopilotQuota = {
	kind: "premium_models" | "premium_interactions" | "chat";
	// Requests in the allowance, or -1 when it has no limit.
	entitlement: number;
	percentRemaining: number;
	// Paid requests beyond the allowance this period.
	overage: number;
	overagePermitted: boolean;
	// The day the allowance renews, as YYYY-MM-DD.
	resets?: string;
};

// VS Code's order: a paid plan reports `premium_models` or `premium_interactions`, the free plan `chat`.
const KINDS = ["premium_models", "premium_interactions", "chat"] as const;

// Copilot sends `x-quota-snapshot-<kind>` on an HTTP reply as URL-encoded `ent`, `rem`, `ov`, `ovPerm` and `rst`.
export function quotaFromHeaders(headers: Readonly<Record<string, string>>): CopilotQuota | undefined {
	const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
	for (const kind of KINDS) {
		const value = lower.get(`x-quota-snapshot-${kind}`);
		if (value === undefined || value.length > 4096) continue;
		const params = new URLSearchParams(value);
		return checked(kind, {
			entitlement: params.get("ent"),
			percentRemaining: params.get("rem"),
			overage: params.get("ov") ?? "0",
			overagePermitted: params.get("ovPerm"),
			resets: params.get("rst"),
		});
	}
	return undefined;
}

// Copilot sends `copilot_quota_snapshots` on the `response.completed` frame of the WebSocket. A Chat Completions chunk,
// which has no `type`, is read the same way in case it carries them.
export function quotaFromStreamEvent(data: unknown): CopilotQuota | undefined {
	const event = record(data);
	if (!event || (event.type !== undefined && event.type !== "response.completed")) return undefined;
	const snapshots = record(event.copilot_quota_snapshots);
	for (const kind of KINDS) {
		const snapshot = record(snapshots?.[kind]);
		if (!snapshot) continue;
		return checked(kind, {
			entitlement: snapshot.entitlement,
			percentRemaining: snapshot.percent_remaining,
			overage: snapshot.overage_count ?? 0,
			overagePermitted: String(snapshot.overage_permitted ?? false),
			resets: snapshot.reset_date ?? null,
		});
	}
	return undefined;
}

type RawQuota = { entitlement: unknown; percentRemaining: unknown; overage: unknown; overagePermitted: unknown; resets: unknown };

// A value that does not fit is dropped whole, so the status never shows a made-up figure.
function checked(kind: CopilotQuota["kind"], raw: RawQuota): CopilotQuota | undefined {
	const entitlement = numeric(raw.entitlement);
	const percentRemaining = numeric(raw.percentRemaining);
	const overage = numeric(raw.overage);
	if (entitlement === undefined || (entitlement < 0 && entitlement !== -1)) return undefined;
	if (percentRemaining === undefined || percentRemaining < 0 || percentRemaining > 100) return undefined;
	if (overage === undefined || overage < 0) return undefined;
	if (raw.overagePermitted !== "true" && raw.overagePermitted !== "false" && raw.overagePermitted !== null) return undefined;
	let resets: string | undefined;
	if (raw.resets !== null && raw.resets !== undefined) {
		const match = typeof raw.resets === "string" ? /^(\d{4}-\d{2}-\d{2})(T[\d:.]+Z)?$/.exec(raw.resets) : null;
		if (!match?.[1] || !Number.isFinite(Date.parse(raw.resets as string))) return undefined;
		resets = match[1];
	}
	return {
		kind,
		entitlement,
		percentRemaining,
		overage,
		overagePermitted: raw.overagePermitted === "true",
		...(resets ? { resets } : {}),
	};
}

function numeric(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	return typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

// Copilot bills each reply in nano AIU and lists the total in `copilot_usage.total_nano_aiu`: on the last chunk of a
// Chat Completions reply and on the WebSocket's `response.completed` frame. An account with no fixed allowance, such as
// Copilot Business billed by token, reports an unlimited allowance on every reply, so this total is what moves.
export function nanoAiuFromStreamEvent(data: unknown): number | undefined {
	const event = record(data);
	if (!event || (event.type !== undefined && event.type !== "response.completed")) return undefined;
	const usage = record(event.copilot_usage) ?? record(record(event.response)?.copilot_usage);
	const total = usage?.total_nano_aiu;
	return typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

export const USAGE_ENTRY = "github-copilot-compat/usage-v1";
export type UsageEntry = { scope: string; call: string; nano: number } | { scope: string; partial: true };

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

// Count the whole Pi session, including other branches of its tree. A fork may copy the entries
// but gets a different session ID, so the parent's charges stay with the parent.
export class SessionSpend {
	readonly sessionId: string;
	private readonly scope: string;
	private readonly charges = new Map<string, number>();
	private sum = 0n;
	partial = false;

	constructor(sessionId: string, entries: readonly unknown[]) {
		this.sessionId = sessionId;
		this.scope = digest(sessionId);
		for (const entry of entries) {
			const item = record(entry);
			if (item?.type !== "custom" || item.customType !== USAGE_ENTRY) continue;
			const data = record(item.data);
			if (data?.scope !== this.scope) continue;
			if (data.partial === true) {
				this.partial = true;
				continue;
			}
			const { call, nano } = data;
			if (typeof call !== "string" || !/^[0-9a-f]{64}$/.test(call) ||
				typeof nano !== "number" || !Number.isSafeInteger(nano) || nano < 0) {
				this.partial = true;
				continue;
			}
			this.add(call, nano);
		}
	}

	get total(): number {
		return Number(this.sum);
	}

	// Pi can also report the response ID on the final assistant message. Use it to notice a
	// completed reply for which Copilot supplied no usable charge.
	finish(api: string, responseId: string | undefined): UsageEntry | undefined {
		if (responseId && this.charges.has(this.key(api, responseId))) return undefined;
		return this.incomplete();
	}

	observe(api: string, data: unknown, nano: number): UsageEntry | undefined {
		const event = record(data);
		const id = record(event?.response)?.id ?? event?.id;
		if (typeof id !== "string" || !id) return this.incomplete();
		return this.add(this.key(api, id), nano);
	}

	private key(api: string, id: string): string {
		return digest(JSON.stringify([this.scope, api, id]));
	}

	private add(call: string, nano: number): UsageEntry | undefined {
		const previous = this.charges.get(call);
		if (previous !== undefined) return previous === nano ? undefined : this.incomplete();
		this.charges.set(call, nano);
		this.sum += BigInt(nano);
		return { scope: this.scope, call, nano };
	}

	private incomplete(): UsageEntry | undefined {
		if (this.partial) return undefined;
		this.partial = true;
		return { scope: this.scope, partial: true };
	}
}

// The footer line: the allowance when Copilot reported one, then what this session's replies cost.
export function formatStatus(quota: CopilotQuota | undefined, sessionNanoAiu: number, partial = false): string | undefined {
	const parts = quota ? [formatQuota(quota)] : [];
	if (sessionNanoAiu > 0) parts.push(`${formatAiu(sessionNanoAiu)} AIU this session${partial ? " (partial)" : ""}`);
	else if (partial) parts.push("Copilot session cost unavailable");
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatAiu(nanoAiu: number): string {
	const aiu = nanoAiu / 1e9;
	return aiu < 0.01 ? "<0.01" : aiu.toFixed(2);
}

// One line for Pi's footer, such as `Copilot 58% of 300 premium requests left · resets 2027-01-01`.
export function formatQuota(quota: CopilotQuota): string {
	const unit = quota.kind === "chat" ? "chat messages" : "premium requests";
	if (quota.entitlement === -1) return `Copilot ${unit} unlimited`;
	const parts = [`Copilot ${Number(quota.percentRemaining.toFixed(1))}% of ${quota.entitlement} ${unit} left`];
	if (quota.overage > 0) parts.push(`${Number(quota.overage.toFixed(1))} paid beyond it`);
	if (quota.resets) parts.push(`resets ${quota.resets}`);
	return parts.join(" · ");
}

// What the user can do about a status. Pi decides whether to retry and whether to compact from the error text, so a
// hint never names a status, a limit or a price in words those checks look for: `quota.test.ts` holds each hint to
// that for every status.
export function hintForStatus(status: number): string | undefined {
	switch (status) {
		case 401:
			return "Copilot did not accept the sign-in. Run /login github-copilot-compat again.";
		case 402:
			return (
				"Copilot says this account's monthly premium requests are used up. Wait for the monthly reset, allow paid " +
				"premium requests at https://github.com/settings/copilot, or pick a model that needs no premium requests."
			);
		case 403:
			return (
				"Copilot refused access to this model. Check the Copilot plan and the organization's model policy, then run " +
				"/login github-copilot-compat to refresh the model list."
			);
		case 429:
			return "Copilot is holding back requests from this account or model for now. Wait a moment or pick another model.";
		default:
			return undefined;
	}
}

export function withHint(message: string, status: number | undefined): string {
	const hint = status === undefined ? undefined : hintForStatus(status);
	return hint && !message.includes(hint) ? `${message}\n${hint}` : message;
}
