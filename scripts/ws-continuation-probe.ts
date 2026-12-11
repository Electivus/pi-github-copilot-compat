// Checks on a real login whether Copilot continues a `-ws` request that sends only its new items with
// `previous_response_id`, on a socket the session keeps, as `websocket.ts` does.
//
// Run from a checkout with Node 24, after `npm ci --ignore-scripts`:
//   node scripts/ws-continuation-probe.ts [--model <id>-ws]
// It reads Pi's stored credential for `github-copilot-compat` into memory (nothing is written), then runs one Pi
// session through this provider: a user turn that calls a tool, the agent turn with the tool result, and a second
// user turn. That is three model requests, two of them user-initiated. A fourth raw request names a response ID that
// does not exist, to record how Copilot refuses a continuation. Tokens are never printed.
//
// Output: a JSON report on stdout.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	createModels,
	InMemoryCredentialStore,
	type OAuthCredential,
} from "@earendil-works/pi-ai";
import { createCopilotCompatProvider } from "../index.ts";
import { closeCopilotWebSocketSessions } from "../websocket.ts";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

const PROVIDER_ID = "github-copilot-compat";
const COPILOT_HEADERS = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
};

function argument(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	return index === -1 ? undefined : process.argv[index + 1];
}

function storedCredential(): OAuthCredential {
	const dir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const auth: unknown = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
	const entry = isRecord(auth) ? auth[PROVIDER_ID] : undefined;
	if (!isRecord(entry) || typeof entry.access !== "string") {
		throw new Error(`No ${PROVIDER_ID} credential in auth.json. Sign in with this provider in Pi first.`);
	}
	return { ...entry, type: "oauth" } as OAuthCredential;
}

// What each socket and frame carried. Frames are summarized, never printed.
const sockets: { url: string; frames: Json[] }[] = [];
const NativeSocket = globalThis.WebSocket;
class RecordingSocket extends NativeSocket {
	readonly record: { url: string; frames: Json[] };

	constructor(url: string | URL, options?: unknown) {
		// @ts-expect-error Node's WebSocket takes handshake headers in a second argument the DOM type lacks.
		super(url, options);
		this.record = { url: String(url), frames: [] };
		sockets.push(this.record);
		this.addEventListener("message", (event) => {
			let frame: unknown;
			try {
				frame = JSON.parse(String(event.data));
			} catch {
				return;
			}
			if (!isRecord(frame)) return;
			const last = this.record.frames.at(-1);
			if (!last) return;
			if (frame.type === "error") last.error = redact(frame);
			if (frame.type === "response.completed" && isRecord(frame.response)) last.usage = frame.response.usage;
		});
	}

	send(data: string) {
		const frame: unknown = JSON.parse(data);
		if (isRecord(frame)) {
			this.record.frames.push({
				bytes: Buffer.byteLength(data, "utf8"),
				initiator: frame.initiator,
				continued: typeof frame.previous_response_id === "string",
				inputItems: Array.isArray(frame.input) ? frame.input.length : undefined,
				inputTypes: Array.isArray(frame.input)
					? frame.input.map((item) => (isRecord(item) ? (item.type ?? item.role) : typeof item))
					: undefined,
			});
		}
		super.send(data);
	}
}
Object.defineProperty(globalThis, "WebSocket", { value: RecordingSocket, configurable: true, writable: true });

function redact(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redact);
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, /token|secret|authorization/i.test(key) ? "<redacted>" : redact(item)]),
	);
}

async function premiumQuota(githubToken: string | undefined): Promise<unknown> {
	if (!githubToken) return "no GitHub token in the credential";
	try {
		const response = await fetch("https://api.github.com/copilot_internal/user", {
			headers: { Accept: "application/json", Authorization: `token ${githubToken}`, ...COPILOT_HEADERS },
			signal: AbortSignal.timeout(30_000),
		});
		const body: unknown = await response.json().catch(() => undefined);
		const snapshots = isRecord(body) && isRecord(body.quota_snapshots) ? body.quota_snapshots : undefined;
		return { status: response.status, premium: snapshots?.premium_interactions, plan: isRecord(body) ? body.copilot_plan : undefined };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function turnSummary(message: AssistantMessage) {
	const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ");
	const calls = message.content.flatMap((block) => (block.type === "toolCall" ? [{ name: block.name, arguments: block.arguments }] : []));
	return { stopReason: message.stopReason, error: message.errorMessage, text: text.slice(0, 300), calls, usage: message.usage };
}

async function refusalShape(baseUrl: string, wireId: string, token: string): Promise<unknown> {
	const host = new URL(baseUrl).host;
	return new Promise((resolve) => {
		const socket = new NativeSocket(`wss://${host}/responses`, {
			// @ts-expect-error Node's WebSocket takes handshake headers.
			headers: {
				...COPILOT_HEADERS,
				Authorization: `Bearer ${token}`,
				"X-GitHub-Api-Version": "2025-05-01",
				"OpenAI-Intent": "conversation-edits",
				"X-Initiator": "agent",
			},
		});
		const frames: unknown[] = [];
		const finish = (extra: Json) => {
			clearTimeout(timer);
			socket.close();
			resolve({ frames, ...extra });
		};
		const timer = setTimeout(() => finish({ timedOut: true }), 60_000);
		socket.addEventListener("open", () =>
			socket.send(
				JSON.stringify({
					type: "response.create",
					model: wireId,
					initiator: "agent",
					store: false,
					previous_response_id: "resp_does_not_exist_probe",
					input: [{ role: "user", content: "Reply with OK." }],
				}),
			),
		);
		socket.addEventListener("message", (event) => {
			let frame: unknown;
			try {
				frame = JSON.parse(String(event.data));
			} catch {
				frame = String(event.data).slice(0, 500);
			}
			frames.push(redact(isRecord(frame) && frame.type !== "error" ? { type: frame.type } : frame));
			if (isRecord(frame) && ["error", "response.completed", "response.failed", "response.incomplete"].includes(String(frame.type))) {
				finish({});
			}
		});
		socket.addEventListener("close", (event) => finish({ closeCode: (event as CloseEvent).code, closeReason: (event as CloseEvent).reason }));
		socket.addEventListener("error", () => finish({ networkError: true }));
	});
}

async function main() {
	const report: Json = { startedAt: new Date().toISOString(), node: process.version };
	const credential = storedCredential();
	const provider = createCopilotCompatProvider();
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider(provider);
	await credentials.modify(provider.id, async () => credential);
	const available = (await models.getAvailable(provider.id)).map((model) => model.id);
	const webSocketIds = available.filter((id) => id.endsWith("-ws"));
	report.webSocketModels = webSocketIds;
	const wanted = argument("--model") ?? webSocketIds[0];
	const model = (await models.getAvailable(provider.id)).find((entry) => entry.id === wanted);
	if (!model) throw new Error(`Model ${wanted} is not available. Pick one of: ${webSocketIds.join(", ")}`);
	report.model = model.id;
	report.quotaBefore = await premiumQuota(credential.refresh);

	const fullBytes: number[] = [];
	const sessionId = `ws-probe-${Date.now()}`;
	const options = {
		sessionId,
		reasoning: "low" as const,
		signal: AbortSignal.timeout(180_000),
		onPayload: (payload: unknown) => {
			fullBytes.push(Buffer.byteLength(JSON.stringify(payload), "utf8"));
			return undefined;
		},
	};
	const context: Context = {
		systemPrompt: "You are a terse assistant. Use the tool when asked.",
		messages: [
			{ role: "user", content: "Call lookup_code with name 'alpha', then tell me the code it returns.", timestamp: Date.now() },
		],
		tools: [
			{
				name: "lookup_code",
				description: "Returns the secret code for a name",
				parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
			},
		],
	};
	const turns: unknown[] = [];
	const first = await models.completeSimple(model, context, options);
	turns.push(turnSummary(first));
	context.messages.push(first);
	for (const block of first.content) {
		if (block.type !== "toolCall") continue;
		context.messages.push({
			role: "toolResult",
			toolCallId: block.id,
			toolName: block.name,
			content: [{ type: "text", text: "The code for alpha is 7319." }],
			isError: false,
			timestamp: Date.now(),
		});
	}
	if (first.stopReason === "toolUse") {
		const second = await models.completeSimple(model, context, options);
		turns.push(turnSummary(second));
		context.messages.push(second, {
			role: "user",
			content: "Which name did you look up, and what was its code? Answer in five words or fewer.",
			timestamp: Date.now(),
		});
		const third = await models.completeSimple(model, context, options);
		turns.push(turnSummary(third));
	}
	report.turns = turns;
	report.wholeRequestBytes = fullBytes;
	report.sockets = sockets.map(({ url, frames }) => ({ host: new URL(url).host, frames }));
	closeCopilotWebSocketSessions();

	const resolution = await models.getAuth(model);
	const token = resolution?.auth.apiKey;
	const wireId = model.id.replace(/-ws$/, "");
	report.refusal = token
		? await refusalShape(resolution.auth.baseUrl ?? model.baseUrl, wireId, token)
		: "no token for the refusal probe";

	await new Promise((resolve) => setTimeout(resolve, 20_000));
	report.quotaAfter = await premiumQuota(credential.refresh);
	report.finishedAt = new Date().toISOString();
	console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
