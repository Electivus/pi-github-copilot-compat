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

export function copilotResponsesWebSocketFetch(
	baseUrl: string,
	wireModelId: string,
	connectTimeoutMs = 15_000,
	idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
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
		const frame = JSON.stringify({ ...payload, type: "response.create", model: wireModelId, initiator });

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

		return streamSocket(socketUrl, headers, frame, signal, connectTimeoutMs, idleTimeoutMs);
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

function abortError(): DOMException {
	return new DOMException("Copilot WebSocket request aborted", "AbortError");
}

function streamSocket(
	url: string,
	headers: Headers,
	frame: string,
	signal: AbortSignal,
	connectTimeoutMs: number,
	idleTimeoutMs: number,
): Promise<Response> {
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

		let state:
			| { kind: "connecting" }
			| { kind: "streaming"; controller: ReadableStreamDefaultController<Uint8Array> }
			| { kind: "finished" } = { kind: "connecting" };
		let timer: ReturnType<typeof setTimeout> | undefined;
		const encoder = new TextEncoder();

		function stop() {
			state = { kind: "finished" };
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("message", onMessage);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			socket.close();
		}

		function fail(error: Error) {
			const previous = state;
			stop();
			if (previous.kind === "connecting") reject(error);
			if (previous.kind === "streaming") previous.controller.error(error);
		}

		function onOpen() {
			if (signal.aborted) {
				onAbort();
				return;
			}
			clearTimeout(timer);
			try {
				socket.send(frame);
			} catch {
				fail(new Error("Could not send Copilot WebSocket request"));
				return;
			}
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					state = { kind: "streaming", controller };
				},
				cancel: stop,
			});
			resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
			armIdleTimer();
		}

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

		function onMessage(event: MessageEvent) {
			if (state.kind !== "streaming") return;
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
				fail(protocolError(message));
				return;
			}
			armIdleTimer();
			state.controller.enqueue(encoder.encode(`data: ${text.replace(/\r\n|\r|\n/g, "\ndata: ")}\n\n`));
			switch (message.type) {
				case "response.completed":
				case "response.incomplete":
				case "response.failed":
					state.controller.close();
					stop();
			}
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
		socket.addEventListener("message", onMessage);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal.addEventListener("abort", onAbort, { once: true });
		if (connectTimeoutMs > 0) {
			timer = setTimeout(() => fail(new Error("Copilot WebSocket handshake timed out")), connectTimeoutMs);
		}
	});
}
