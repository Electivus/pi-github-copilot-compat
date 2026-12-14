import { randomUUID } from "node:crypto";

const HTTP_ONLY_HEADERS = new Set([
	"accept",
	"accept-encoding",
	"connection",
	"content-encoding",
	"content-length",
	"content-type",
	"expect",
	"host",
	"keep-alive",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

// Pi's own default for `timeoutMs`, which its HTTP transports use as the idle limit on a response body.
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
// Pi passes this, the largest delay setTimeout takes, when its HTTP idle timeout is disabled.
const MAX_TIMER_MS = 2_147_483_647;
const MAX_ERROR_CODE_LENGTH = 100;
const MAX_ERROR_MESSAGE_LENGTH = 1_000;

// Headers that change on every request. A reused socket keeps the ones of its handshake, and the frame carries the
// initiator, so none of them decides whether a socket can be reused.
const PER_REQUEST_HEADERS = new Set(["x-request-id", "x-agent-task-id", "x-interaction-id", "x-initiator"]);

// The same limits as Pi's Codex WebSocket: an idle socket closes after 5 minutes, and a socket older than 45 minutes
// takes no new request, because the server closes a socket at 60 minutes, even mid-response.
const IDLE_MS = 5 * 60_000;
const MAX_AGE_MS = 45 * 60_000;
// WebSocket.OPEN, read without the global, which a test may replace.
const OPEN = 1;

type Continuation = {
	// The request without its input, as JSON. A later request continues this one only if it matches.
	settings: string;
	// The whole input of the request, one JSON string per item.
	input: string[];
	responseId: string;
	// What identifies each output item of the response once Pi replays it as input.
	output: string[];
};

type PooledSocket = {
	sessionId: string;
	socket: WebSocket;
	signature: string;
	createdAt: number;
	busy: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
	continuation?: Continuation;
	onClose: () => void;
};

const pool = new Map<string, PooledSocket>();
// Sessions where Copilot refused a continued request. They keep reusing their socket but send the whole input.
const refused = new Set<string>();

/** Closes the sockets kept for a session, or for every session without an ID. */
export function closeCopilotWebSocketSessions(sessionId?: string): void {
	if (sessionId === undefined) refused.clear();
	else refused.delete(sessionId);
	for (const entry of sessionId === undefined ? [...pool.values()] : [pool.get(sessionId)]) {
		if (entry) drop(entry);
	}
}

export function copilotResponsesWebSocketFetch(
	baseUrl: string,
	wireModelId: string,
	connectTimeoutMs = 15_000,
	idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
	sessionId?: string,
	canDispatchCacheWarm?: () => boolean,
): typeof globalThis.fetch {
	const base = URL.parse(baseUrl);
	if (!base || base.protocol !== "https:" || base.href !== `${base.origin}/`) {
		throw new Error("Copilot WebSocket requires an HTTPS origin as its base URL");
	}
	const responsesUrl = `${base.origin}/responses`;
	const socketUrl = `wss://${base.host}/responses`;

	return async (input, init) => {
		let request: Request;
		try {
			request = new Request(input, init);
		} catch {
			throw new Error("Invalid Copilot WebSocket request");
		}
		if (request.method !== "POST" || request.url !== responsesUrl) {
			throw new Error("Copilot WebSocket only handles POST to the configured /responses endpoint");
		}
		const { signal } = request;
		if (signal.aborted) throw abortError();

		const initiator = request.headers.get("x-initiator");
		if (initiator !== "agent" && initiator !== "user") {
			throw new Error("Copilot WebSocket request requires X-Initiator: agent or user");
		}
		let payload: unknown;
		try {
			payload = await request.json();
		} catch {
			throw new Error("Invalid Copilot WebSocket request JSON");
		}
		if (signal.aborted) throw abortError();
		if (!isJsonObject(payload) || payload.stream !== true || typeof payload.model !== "string") {
			throw new Error("Copilot WebSocket requires a streaming Responses request");
		}
		delete payload.stream;
		delete payload.previous_response_id;
		const body: Record<string, unknown> = { ...payload, type: "response.create", model: wireModelId, initiator };
		const frame = JSON.stringify(body);

		const headers = new Headers(request.headers);
		for (const name of HTTP_ONLY_HEADERS) headers.delete(name);
		for (const [name] of request.headers) {
			if (name.startsWith("sec-websocket-")) headers.delete(name);
		}
		// Copilot ignores a session token, without an error, on a handshake at the older version.
		headers.set("X-GitHub-Api-Version", headers.has("Copilot-Session-Token") ? "2026-09-21" : "2025-05-01");
		headers.set("OpenAI-Intent", "conversation-edits");
		headers.set("X-Interaction-Type", "conversation-edits");
		headers.set("X-Request-Id", randomUUID());
		headers.set("X-Agent-Task-Id", randomUUID());
		headers.set("X-Interaction-Id", randomUUID());

		if (sessionId === undefined || canDispatchCacheWarm !== undefined) {
			if (!canSend(signal, canDispatchCacheWarm)) throw abortError();
			const socket = await connect(socketUrl, headers, signal, connectTimeoutMs);
			return exchange(socket, frame, signal, idleTimeoutMs, false, () => socket.close(), canDispatchCacheWarm);
		}

		const items = Array.isArray(body.input) ? body.input.map((item: unknown) => JSON.stringify(item)) : undefined;
		const settings = settingsOf(body);
		const signature = signatureOf(socketUrl, wireModelId, headers);
		const remember = (entry: PooledSocket) => (result: ExchangeResult) => {
			entry.continuation =
				result.kind === "completed" && items !== undefined
					? { settings, input: items, responseId: result.responseId, output: result.output.map(replayKey) }
					: undefined;
			if (result.kind === "failed") drop(entry);
			else release(entry);
		};

		const reused = take(sessionId, signature);
		if (reused) {
			const previous = reused.continuation;
			reused.continuation = undefined;
			const delta = previous && items && !refused.has(sessionId) && deltaOf(previous, settings, items);
			if (delta && previous) {
				const continued = JSON.stringify({ ...body, input: delta, previous_response_id: previous.responseId });
				try {
					return await exchange(reused.socket, continued, signal, idleTimeoutMs, true, remember(reused));
				} catch (error) {
					if (!(error instanceof ContinuationRefused) || signal.aborted) throw error;
					refused.add(sessionId);
					// Copilot answered before any output, so Pi has seen nothing: send the whole input on a new socket.
				}
			} else {
				return exchange(reused.socket, frame, signal, idleTimeoutMs, false, remember(reused));
			}
		}

		const socket = await connect(socketUrl, headers, signal, connectTimeoutMs);
		const entry = keep(sessionId, socket, signature);
		return exchange(socket, frame, signal, idleTimeoutMs, false, entry ? remember(entry) : () => socket.close());
	};
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Pi decides from the error text whether to compact the context or retry, so the text keeps the frame's status, code
// and message. Other fields of the frame stay out of it.
function protocolError(frame: Record<string, unknown>): Error {
	const nested = isJsonObject(frame.error) ? frame.error : {};
	const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
	const field = (name: string) => text(nested[name]) ?? text(frame[name]);
	// The frame's own `type` is always "error". The nested one names the class, such as `rate_limit_error`.
	const code = field("code") ?? text(nested.type);
	const message = field("message");
	const status = [frame.status, nested.status].find((value) => Number.isInteger(value));
	// Not "WebSocket error": Pi retries any error with that text, and a request Copilot rejects would fail again.
	let summary = "Copilot WebSocket returned an error";
	if (status !== undefined) summary += ` (${status})`;
	if (code !== undefined) summary += `: ${truncate(code, MAX_ERROR_CODE_LENGTH)}`;
	if (message !== undefined) summary += `${code === undefined ? ":" : " -"} ${truncate(message, MAX_ERROR_MESSAGE_LENGTH)}`;
	return new Error(summary);
}

function truncate(text: string, max: number): string {
	const characters = Array.from(text);
	return characters.length <= max ? text : `${characters.slice(0, max).join("")}…`;
}

function canSend(signal: AbortSignal, canDispatchCacheWarm?: () => boolean): boolean {
	if (signal.aborted) return false;
	if (canDispatchCacheWarm === undefined) return true;
	try {
		return canDispatchCacheWarm() === true && !signal.aborted;
	} catch {
		return false;
	}
}

function abortError(): DOMException {
	return new DOMException("Copilot WebSocket request aborted", "AbortError");
}

// A continued request may change only its input and its output limit, which Pi derives from the input's size.
function settingsOf(body: Record<string, unknown>): string {
	const { input: _input, max_output_tokens: _limit, initiator: _initiator, ...settings } = body;
	return JSON.stringify(settings);
}

function signatureOf(url: string, wireModelId: string, headers: Headers): string {
	const kept = [...headers].filter(([name]) => !PER_REQUEST_HEADERS.has(name));
	return JSON.stringify([url, wireModelId, kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
}

// Pi replays a response's reasoning as the item it received, a message as its text under an ID it may shorten, and
// a tool call under its call ID with arguments it parses and serializes again. Each key holds only what survives that,
// so an edited tool call or message no longer matches and the request goes out whole.
function replayKey(item: unknown): string {
	if (!isJsonObject(item)) return JSON.stringify(item);
	switch (item.type) {
		case "reasoning":
			return JSON.stringify(["reasoning", item.id]);
		case "message": {
			const parts = Array.isArray(item.content) ? item.content : [];
			const text = parts.map((part) => (isJsonObject(part) && part.type === "output_text" ? part.text : "")).join("");
			return JSON.stringify(["message", item.role, text]);
		}
		case "function_call":
			return JSON.stringify([item.type, item.call_id, item.name, reparsed(item.arguments)]);
		case "custom_tool_call":
			return JSON.stringify([item.type, item.call_id, item.name, item.input]);
		default:
			return JSON.stringify(["other", item.type, item.id]);
	}
}

function reparsed(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

// The items a request adds after the previous request's input and the previous response's output. Anything else in
// the transcript changed, so Copilot's copy of the conversation no longer matches and the request goes out whole.
function deltaOf(previous: Continuation, settings: string, input: string[]): unknown[] | undefined {
	if (settings !== previous.settings) return undefined;
	const start = previous.input.length + previous.output.length;
	if (input.length <= start) return undefined;
	for (let index = 0; index < previous.input.length; index++) {
		if (input[index] !== previous.input[index]) return undefined;
	}
	for (let index = 0; index < previous.output.length; index++) {
		const item = input[previous.input.length + index];
		if (replayKey(JSON.parse(item)) !== previous.output[index]) return undefined;
	}
	return input.slice(start).map((item) => JSON.parse(item));
}

function take(sessionId: string, signature: string): PooledSocket | undefined {
	const entry = pool.get(sessionId);
	if (!entry || entry.busy) return undefined;
	const open = entry.socket.readyState === undefined || entry.socket.readyState === OPEN;
	if (entry.signature !== signature || !open || Date.now() - entry.createdAt >= MAX_AGE_MS) {
		drop(entry);
		return undefined;
	}
	clearTimeout(entry.idleTimer);
	entry.busy = true;
	return entry;
}

// A session with a request in flight on its socket gets a socket of its own for a second request.
function keep(sessionId: string, socket: WebSocket, signature: string): PooledSocket | undefined {
	if (pool.get(sessionId)?.busy) return undefined;
	const old = pool.get(sessionId);
	if (old) drop(old);
	const entry: PooledSocket = { sessionId, socket, signature, createdAt: Date.now(), busy: true, onClose: () => {} };
	entry.onClose = () => drop(entry);
	socket.addEventListener("close", entry.onClose);
	pool.set(sessionId, entry);
	return entry;
}

function release(entry: PooledSocket): void {
	if (pool.get(entry.sessionId) !== entry) {
		drop(entry);
		return;
	}
	entry.busy = false;
	clearTimeout(entry.idleTimer);
	entry.idleTimer = setTimeout(() => drop(entry), IDLE_MS);
	entry.idleTimer.unref?.();
}

function drop(entry: PooledSocket): void {
	clearTimeout(entry.idleTimer);
	entry.socket.removeEventListener("close", entry.onClose);
	if (pool.get(entry.sessionId) === entry) pool.delete(entry.sessionId);
	entry.socket.close();
}

function connect(url: string, headers: Headers, signal: AbortSignal, connectTimeoutMs: number): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		let socket: WebSocket;
		try {
			// Node supports handshake headers, but the DOM constructor type does not expose them.
			const NodeWebSocket = WebSocket as typeof WebSocket & {
				new (url: string, options: { headers: Headers }): WebSocket;
			};
			socket = new NodeWebSocket(url, { headers });
		} catch {
			reject(new Error("Could not create Copilot WebSocket"));
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;

		function cleanup() {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
		}

		function fail(error: Error) {
			cleanup();
			socket.close();
			reject(error);
		}

		function onOpen() {
			if (signal.aborted) {
				onAbort();
				return;
			}
			cleanup();
			resolve(socket);
		}

		function onAbort() {
			fail(abortError());
		}

		function onError() {
			fail(new Error("Copilot WebSocket network error"));
		}

		function onClose() {
			fail(new Error("Copilot WebSocket closed before a terminal response"));
		}

		socket.addEventListener("open", onOpen, { once: true });
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal.addEventListener("abort", onAbort, { once: true });
		if (connectTimeoutMs > 0) {
			timer = setTimeout(() => fail(new Error("Copilot WebSocket handshake timed out")), connectTimeoutMs);
		}
	});
}

type ExchangeResult =
	| { kind: "completed"; responseId: string; output: unknown[] }
	| { kind: "ended" }
	| { kind: "failed" };

// An error frame that answers a continued request may mean Copilot cannot continue it. A rate limit, a context overflow
// or an access error would fail the whole request too, so it reaches Pi unchanged.
function refusesContinuation(frame: Record<string, unknown>): boolean {
	const nested = isJsonObject(frame.error) ? frame.error : {};
	const status = [frame.status, nested.status].find((value) => Number.isInteger(value));
	if (status === 401 || status === 403 || status === 429) return false;
	const text = [nested.code, nested.type, nested.message, frame.code, frame.message].filter((v) => typeof v === "string");
	return !/rate.?limit|context.?length|too.?many|quota|insufficient/i.test(text.join(" "));
}

// A continued request that fails before its first event. The caller sends the whole input again.
class ContinuationRefused extends Error {}

// Sends one request on an open socket and returns its events as server-sent events. `done` runs once, after the
// terminal event or a failure, and decides what happens to the socket.
function exchange(
	socket: WebSocket,
	frame: string,
	signal: AbortSignal,
	idleTimeoutMs: number,
	continued: boolean,
	done: (result: ExchangeResult) => void,
	canDispatchCacheWarm?: () => boolean,
): Promise<Response> {
	return new Promise((resolve, reject) => {
		let state:
			| { kind: "waiting" }
			| { kind: "streaming"; controller: ReadableStreamDefaultController<Uint8Array> }
			| { kind: "finished" } = { kind: "waiting" };
		let pending: Uint8Array[] = [];
		const output: unknown[] = [];
		const encoder = new TextEncoder();
		let timer: ReturnType<typeof setTimeout> | undefined;

		// Without this limit, an open socket that stops sending frames leaves the request waiting. It runs from the request frame to the
		// first response frame and between frames, as Pi's HTTP idle timeout does for a response body.
		function armIdleTimer() {
			clearTimeout(timer);
			if (idleTimeoutMs <= 0 || idleTimeoutMs >= MAX_TIMER_MS) return;
			timer = setTimeout(
				() => fail(new Error(`Copilot WebSocket idle timeout: no frame for ${idleTimeoutMs}ms`)),
				idleTimeoutMs,
			);
		}

		function stop(result: ExchangeResult) {
			state = { kind: "finished" };
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			socket.removeEventListener("message", onMessage);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			done(result);
		}

		function fail(error: Error, refusable = false) {
			const previous = state;
			if (previous.kind === "finished") return;
			stop({ kind: "failed" });
			if (previous.kind === "waiting") {
				reject(continued && refusable && output.length === 0 ? new ContinuationRefused(error.message) : error);
			}
			if (previous.kind === "streaming") previous.controller.error(error);
		}

		function start() {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					for (const chunk of pending) controller.enqueue(chunk);
					pending = [];
					if (state.kind === "waiting") state = { kind: "streaming", controller };
				},
				cancel: () => fail(abortError()),
			});
			resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
		}

		function onMessage(event: MessageEvent) {
			if (state.kind === "finished") return;
			const text: unknown = event.data;
			let message: unknown;
			try {
				if (typeof text === "string") message = JSON.parse(text);
			} catch {
				// Report malformed frames without exposing the provider payload.
			}
			if (!isJsonObject(message) || typeof message.type !== "string" || typeof text !== "string") {
				fail(new Error("Invalid Copilot WebSocket response frame"));
				return;
			}
			if (message.type === "error") {
				fail(protocolError(message), refusesContinuation(message));
				return;
			}
			armIdleTimer();
			if (message.type === "response.output_item.done" && message.item !== undefined) output.push(message.item);
			const chunk = encoder.encode(`data: ${text.replace(/\r\n|\r|\n/g, "\ndata: ")}\n\n`);
			if (state.kind === "waiting") {
				pending.push(chunk);
				start();
			} else {
				state.controller.enqueue(chunk);
			}
			if (state.kind !== "streaming") return;
			const { controller } = state;
			switch (message.type) {
				case "response.completed": {
					const response = isJsonObject(message.response) ? message.response : {};
					stop(
						typeof response.id === "string"
							? { kind: "completed", responseId: response.id, output }
							: { kind: "ended" },
					);
					controller.close();
					break;
				}
				case "response.incomplete":
				case "response.failed":
					stop({ kind: "ended" });
					controller.close();
			}
		}

		function onAbort() {
			fail(abortError());
		}

		function onError() {
			fail(new Error("Copilot WebSocket network error"), true);
		}

		function onClose() {
			fail(new Error("Copilot WebSocket closed before a terminal response"), true);
		}

		socket.addEventListener("message", onMessage);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal.addEventListener("abort", onAbort, { once: true });
		if (!canSend(signal, canDispatchCacheWarm)) {
			fail(abortError());
			return;
		}
		try {
			socket.send(frame);
		} catch {
			fail(new Error("Could not send Copilot WebSocket request"), true);
			return;
		}
		armIdleTimer();
		if (!continued) start();
	});
}
