import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { closeCopilotWebSocketSessions, copilotResponsesWebSocketFetch } from "./websocket.ts";

const base = "https://copilot.example.test";
const endpoint = `${base}/responses`;
const sdkBody = { model: "display-model", input: [{ role: "user", content: "Hello" }], stream: true };
const request: RequestInit = {
	method: "POST",
	headers: { "X-Initiator": "user" },
	body: JSON.stringify(sdkBody),
};

function mockTransport(t: TestContext) {
	const opened = Promise.withResolvers<MockSocket>();
	const sockets: MockSocket[] = [];
	class MockSocket extends EventTarget {
		readonly url: string;
		readonly headers: Headers;
		readonly sent: string[] = [];
		closed = false;

		get readyState() {
			return this.closed ? 3 : 1;
		}

		constructor(url: string, options: { headers: Headers }) {
			super();
			this.url = url;
			this.headers = new Headers(options.headers);
			sockets.push(this);
			opened.resolve(this);
		}

		open() {
			this.dispatchEvent(new Event("open"));
		}

		send(frame: string) {
			this.sent.push(frame);
		}

		message(data: string) {
			this.dispatchEvent(new MessageEvent("message", { data }));
		}

		close() {
			this.closed = true;
			this.dispatchEvent(new Event("close"));
		}
	}

	const nativeSocket = globalThis.WebSocket;
	Object.defineProperty(globalThis, "WebSocket", { value: MockSocket });
	t.after(() => {
		closeCopilotWebSocketSessions();
		Object.defineProperty(globalThis, "WebSocket", { value: nativeSocket });
	});
	t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected HTTP request"));
	return { sockets, first: opened.promise };
}

test("opens a WebSocket with Copilot headers and reframes Responses messages as SSE", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(`${base}/`, "wire-model");
	const init = {
		method: "POST",
		headers: {
			Authorization: "Bearer example",
			"Copilot-Integration-Id": "vscode-chat",
			"Copilot-Vision-Request": "true",
			"OpenAI-Intent": "conversation-edits",
			"X-Initiator": "agent",
			"X-GitHub-Api-Version": "2025-01-01",
			Accept: "application/json",
			"Content-Type": "application/json",
			"Content-Length": "100",
			"Sec-WebSocket-Key": "not-a-handshake-key",
		},
		body: JSON.stringify({ ...sdkBody, type: "not-the-frame-type", previous_response_id: "stale", store: false }),
	};
	let resolved = false;
	const pending = fetch(endpoint, init).then((response) => {
		resolved = true;
		return response;
	});
	const socket = await first;
	await setImmediate();
	assert.equal(resolved, false);
	assert.deepEqual(socket.sent, []);
	assert.equal(socket.url, "wss://copilot.example.test/responses");
	for (const [name, expected] of Object.entries({
		authorization: "Bearer example",
		"copilot-integration-id": "vscode-chat",
		"copilot-vision-request": "true",
		"openai-intent": "conversation-edits",
		"x-initiator": "agent",
		"x-interaction-type": "conversation-edits",
		"x-github-api-version": "2025-05-01",
	})) {
		assert.equal(socket.headers.get(name), expected, name);
	}
	for (const name of ["accept", "content-type", "content-length", "sec-websocket-key"]) {
		assert.equal(socket.headers.has(name), false, name);
	}
	for (const name of ["x-request-id", "x-agent-task-id", "x-interaction-id"]) {
		assert.match(socket.headers.get(name) ?? "", /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i, name);
	}

	socket.open();
	const response = await pending;
	assert.equal(socket.sent.length, 1);
	assert.deepEqual(JSON.parse(socket.sent[0]), {
		type: "response.create",
		model: "wire-model",
		input: sdkBody.input,
		initiator: "agent",
		store: false,
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Content-Type"), "text/event-stream");
	const text = response.text();
	socket.message('{\n  "type": "response.output_text.delta",\n  "delta": "Olá\u00a0😊"\n}');
	assert.equal(socket.closed, false);
	socket.message('{"type":"response.completed","response":{"status":"completed"}}');
	assert.equal(
		await text,
		'data: {\ndata:   "type": "response.output_text.delta",\ndata:   "delta": "Olá\u00a0😊"\ndata: }\n\n' +
			'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
	);
	assert.equal(socket.closed, true);
	assert.equal(sockets.length, 1);
});

test("a request with a session token handshakes at the API version that reads it", async (t) => {
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, {
		...request,
		headers: { "X-Initiator": "user", "Copilot-Session-Token": "fake-token" },
	});
	const socket = await first;
	assert.equal(socket.headers.get("copilot-session-token"), "fake-token");
	assert.equal(socket.headers.get("x-github-api-version"), "2026-09-21");
	socket.open();
	const response = await pending;
	socket.message('{"type":"response.completed"}');
	await response.text();
});

for (const type of ["response.incomplete", "response.failed"]) {
	test(`passes ${type} to Pi as a terminal event`, async (t) => {
		const { first } = mockTransport(t);
		const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
		const pending = fetch(new Request(endpoint, request));
		const socket = await first;
		socket.open();
		const response = await pending;
		assert.equal(JSON.parse(socket.sent[0]).initiator, "user");
		const frame = JSON.stringify({ type, response: { status: type.slice("response.".length) } });
		socket.message(frame);
		assert.equal(await response.text(), `data: ${frame}\n\n`);
		assert.equal(socket.closed, true);
	});
}

test("rejects unexpected URLs, methods, and malformed payloads before connecting", async (t) => {
	const { sockets } = mockTransport(t);
	for (const invalidBase of ["not a URL", "http://copilot.example.test", `${base}/v1`, `${base}/?q=1`]) {
		assert.throws(() => copilotResponsesWebSocketFetch(invalidBase, "wire-model"), /requires an HTTPS origin/);
	}
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	for (const url of [
		"https://other.example.test/responses",
		"http://copilot.example.test/responses",
		`${endpoint}/`,
		`${endpoint}?`,
		`${endpoint}#fragment`,
		`${base}/v1/responses`,
	]) {
		await assert.rejects(fetch(url, request), /only handles POST/);
	}
	await assert.rejects(fetch(endpoint), /only handles POST/);
	await assert.rejects(fetch("not a URL", request), /Invalid Copilot WebSocket request/);
	await assert.rejects(fetch(endpoint, { ...request, body: "not JSON" }), /Invalid Copilot WebSocket request JSON/);
	await assert.rejects(fetch(endpoint, { ...request, body: "[]" }), /requires a streaming Responses request/);
	await assert.rejects(fetch(endpoint, { ...request, headers: {} }), /requires X-Initiator/);
	assert.equal(sockets.length, 0);
});

test("abort before connecting or before open never sends response.create", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	await assert.rejects(fetch(endpoint, { ...request, signal: AbortSignal.abort() }), { name: "AbortError" });
	assert.equal(sockets.length, 0);

	const controller = new AbortController();
	const pending = fetch(endpoint, { ...request, signal: controller.signal });
	const socket = await first;
	controller.abort();
	socket.open();
	await assert.rejects(pending, { name: "AbortError" });
	assert.deepEqual(socket.sent, []);
	assert.equal(socket.closed, true);
});

for (const reason of ["veto", "exception", "abort"]) {
	test(`a cache warm rejected during the handshake sends no frame (${reason})`, async (t) => {
		const { first, sockets } = mockTransport(t);
		const controller = new AbortController();
		let current = true;
		const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, undefined, () => {
			if (!current && reason === "exception") throw new Error("route unavailable");
			return current;
		});
		const pending = fetch(endpoint, { ...request, signal: controller.signal });
		const socket = await first;
		if (reason === "abort") controller.abort();
		else current = false;
		socket.open();
		await assert.rejects(pending, { name: "AbortError" });
		assert.deepEqual(socket.sent, []);
		assert.equal(socket.closed, true);
		assert.equal(sockets.length, 1);
	});
}

test("a warm that expires after dispatch still receives its response", async (t) => {
	const { first } = mockTransport(t);
	let current = true;
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, undefined, () => current);
	const pending = fetch(endpoint, request);
	const socket = await first;
	socket.open();
	const response = await pending;
	assert.equal(socket.sent.length, 1);
	current = false;
	assert.match(await complete(socket, response, answer(1)), /response.completed/);
	assert.equal(socket.closed, true);
});

test("abort after open errors the body and closes the socket", async (t) => {
	const { first } = mockTransport(t);
	const controller = new AbortController();
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, { ...request, signal: controller.signal });
	const socket = await first;
	socket.open();
	const response = await pending;
	const rejected = assert.rejects(response.text(), { name: "AbortError" });
	controller.abort();
	await rejected;
	assert.equal(socket.closed, true);
});

test("cancelling the response reader closes the socket", async (t) => {
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, request);
	const socket = await first;
	socket.open();
	const response = await pending;
	assert.ok(response.body);
	await response.body.getReader().cancel();
	assert.equal(socket.closed, true);
});

test("a rejected handshake does not create a response or fall back to HTTP", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, request);
	const socket = await first;
	socket.dispatchEvent(new Event("error"));
	await assert.rejects(pending, /Copilot WebSocket network error/);
	assert.deepEqual(socket.sent, []);
	assert.equal(socket.closed, true);
	assert.equal(sockets.length, 1);
});

for (const [description, event, expected] of [
	["premature close", new Event("close"), "Copilot WebSocket closed before a terminal response"],
	["network failure", new Event("error"), "Copilot WebSocket network error"],
	[
		"protocol error",
		new MessageEvent("message", { data: '{"type":"error","code":"server_error","message":"Try again","extra":"private"}' }),
		"Copilot WebSocket returned an error: server_error - Try again",
	],
	["error frame without details", new MessageEvent("message", { data: '{"type":"error"}' }), "Copilot WebSocket returned an error"],
	[
		"invalid JSON",
		new MessageEvent("message", { data: '{"payload":"private"' }),
		"Invalid Copilot WebSocket response frame",
	],
] as const) {
	test(`${description} fails the response body without reconnecting`, async (t) => {
		const { first, sockets } = mockTransport(t);
		const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
		const pending = fetch(endpoint, request);
		const socket = await first;
		socket.open();
		const response = await pending;
		const rejected = assert.rejects(response.text(), { message: expected });
		socket.dispatchEvent(event);
		await rejected;
		assert.equal(socket.closed, true);
		assert.equal(sockets.length, 1);
	});
}

test("the default timeout applies only while connecting", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, request);
	const socket = await first;
	const rejected = assert.rejects(pending, /handshake timed out/);
	t.mock.timers.tick(14_999);
	assert.equal(socket.closed, false);
	t.mock.timers.tick(1);
	await rejected;
	assert.equal(socket.closed, true);
});

for (const timeout of [0, 1]) {
	test(`timeout ${timeout} does not run during streaming`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { first } = mockTransport(t);
		const fetch = copilotResponsesWebSocketFetch(base, "wire-model", timeout);
		const pending = fetch(endpoint, request);
		const socket = await first;
		if (timeout === 0) t.mock.timers.tick(60_000);
		socket.open();
		const response = await pending;
		t.mock.timers.tick(60_000);
		assert.equal(socket.closed, false);
		socket.message('{"type":"response.completed"}');
		assert.equal(await response.text(), 'data: {"type":"response.completed"}\n\n');
	});
}

// Frames Copilot answers a request with: one reasoning item, one message, and the terminal event.
function answer(n: number, id: string | undefined = `resp_${n}`): string[] {
	const reasoning = { type: "reasoning", id: `rs_${n}`, summary: [] };
	const message = {
		type: "message",
		id: `msg_${n}`,
		role: "assistant",
		content: [{ type: "output_text", text: `reply ${n}`, annotations: [] }],
	};
	return [
		JSON.stringify({ type: "response.output_item.done", output_index: 0, item: reasoning }),
		JSON.stringify({ type: "response.output_item.done", output_index: 1, item: message }),
		JSON.stringify({ type: "response.completed", response: { id, status: "completed" } }),
	];
}

// The items Pi sends back for `answer(n)`: the reasoning as received, the message under another ID.
function replayed(n: number) {
	return [
		{ type: "reasoning", id: `rs_${n}`, summary: [] },
		{
			type: "message",
			id: `msg_pi_${n}`,
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: `reply ${n}`, annotations: [] }],
		},
	];
}

function sessionRequest(input: unknown[], headers: Record<string, string> = {}, signal?: AbortSignal): RequestInit {
	return {
		method: "POST",
		headers: { "X-Initiator": "agent", Authorization: "Bearer example", ...headers },
		body: JSON.stringify({ model: "display-model", input, stream: true, max_output_tokens: 1000 - input.length }),
		signal,
	};
}

async function complete(socket: { message(data: string): void }, response: Response, frames: string[]) {
	const text = response.text();
	for (const frame of frames) socket.message(frame);
	return text;
}

const firstInput = [{ role: "user", content: "Hello" }];
const toolResult = { type: "function_call_output", call_id: "call_1", output: "found" };

test("a session keeps its socket and sends only the new items after the previous response", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-a");
	const pending = fetch(endpoint, sessionRequest(firstInput, { "X-Initiator": "user" }));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, answer(1));
	assert.equal(socket.closed, false);

	const second = [...firstInput, ...replayed(1), toolResult];
	const response = await complete(socket, await startContinued(fetch(endpoint, sessionRequest(second)), socket), answer(2));
	assert.match(response, /reply 2/);
	assert.equal(sockets.length, 1);
	assert.deepEqual(JSON.parse(socket.sent[1]), {
		type: "response.create",
		model: "wire-model",
		input: [toolResult],
		previous_response_id: "resp_1",
		initiator: "agent",
		max_output_tokens: 1000 - second.length,
	});
	assert.equal(JSON.parse(socket.sent[0]).initiator, "user");

	t.mock.timers.tick(5 * 60_000 - 1);
	assert.equal(socket.closed, false);
	t.mock.timers.tick(1);
	assert.equal(socket.closed, true);
});

// A continued request resolves on its first event, so the test sends that event before it awaits the response.
async function startContinued(pending: Promise<Response>, socket: { message(data: string): void; sent: string[] }) {
	await setImmediate();
	assert.ok(JSON.parse(socket.sent.at(-1) ?? "{}").previous_response_id, "expected a continued request");
	socket.message(JSON.stringify({ type: "response.created", response: {} }));
	return pending;
}

test("rejecting a warm after open leaves the session socket and its continuation alone", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-warm");
	const pending = fetch(endpoint, sessionRequest(firstInput));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, answer(1));

	let current = true;
	const warm = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-warm", () => current);
	const replay = warm(endpoint, sessionRequest(firstInput));
	await setImmediate();
	assert.equal(sockets.length, 2);
	sockets[1].open();
	current = false;
	await assert.rejects(replay, { name: "AbortError" });
	assert.deepEqual(sockets[1].sent, []);
	assert.equal(sockets[1].closed, true);
	assert.equal(socket.closed, false);

	const next = fetch(endpoint, sessionRequest([...firstInput, ...replayed(1), toolResult]));
	await complete(socket, await startContinued(next, socket), answer(2));
	assert.equal(JSON.parse(socket.sent[1]).previous_response_id, "resp_1");
	assert.equal(sockets.length, 2);
});

test("a session opens a new socket on each wire model change and continues on the same model", async (t) => {
	const { sockets } = mockTransport(t);
	const turns = [
		["model-a", 1, undefined],
		["model-a", 1, "resp_1"],
		["model-b", 2, undefined],
		["model-b", 2, "resp_3"],
		["model-a", 3, undefined],
	] as const;
	const input: unknown[] = [];
	for (const [index, [model, connections, previous]] of turns.entries()) {
		const user = { role: "user", content: `turn ${index + 1}` };
		input.push(user);
		const fetch = copilotResponsesWebSocketFetch(base, model, 15_000, 0, "session-switch");
		const pending = fetch(endpoint, sessionRequest(input));
		await setImmediate();
		assert.equal(sockets.length, connections, `connections on turn ${index + 1}`);
		const socket = sockets[connections - 1];
		if (!previous) socket.open();
		const response = previous ? await startContinued(pending, socket) : await pending;
		const frame = JSON.parse(socket.sent.at(-1) ?? "{}");
		assert.equal(frame.model, model);
		assert.equal(frame.previous_response_id, previous);
		assert.deepEqual(frame.input, previous ? [user] : input);
		await complete(socket, response, answer(index + 1));
		input.push(...replayed(index + 1));
	}
	assert.deepEqual(sockets.map((socket) => socket.closed), [true, true, false]);
});

test("a request that changes the transcript, the settings, or follows a response without an ID goes out whole", async (t) => {
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-b");
	const pending = fetch(endpoint, sessionRequest(firstInput));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, answer(1));

	// The replayed message has other text than the response had.
	const edited = [...firstInput, replayed(1)[0], { ...replayed(1)[1], content: [{ type: "output_text", text: "x" }] }, toolResult];
	await complete(socket, await fetch(endpoint, sessionRequest(edited)), answer(2));
	assert.equal(JSON.parse(socket.sent[1]).previous_response_id, undefined);
	assert.equal(JSON.parse(socket.sent[1]).input.length, edited.length);

	// The previous request was not continued, but it is the baseline now. Other settings go out whole.
	const next = [...edited, ...replayed(2), toolResult];
	const init = sessionRequest(next);
	init.body = JSON.stringify({ ...JSON.parse(String(init.body)), reasoning: { effort: "low" } });
	await complete(socket, await fetch(endpoint, init), answer(3, undefined));
	assert.equal(JSON.parse(socket.sent[2]).previous_response_id, undefined);

	// Without a response ID there is nothing to continue.
	await complete(socket, await fetch(endpoint, sessionRequest([...next, ...replayed(3), toolResult])), answer(4));
	assert.equal(JSON.parse(socket.sent[3]).previous_response_id, undefined);
});

test("a continued request that Copilot refuses goes out whole on a new socket", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-c");
	const pending = fetch(endpoint, sessionRequest(firstInput));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, answer(1));

	const second = [...firstInput, ...replayed(1), toolResult];
	const retried = fetch(endpoint, sessionRequest(second));
	await setImmediate();
	assert.equal(JSON.parse(socket.sent[1]).previous_response_id, "resp_1");
	socket.message('{"type":"error","error":{"code":"previous_response_not_found"}}');
	assert.equal(socket.closed, true);
	await setImmediate();
	assert.equal(sockets.length, 2);
	sockets[1].open();
	const text = await complete(sockets[1], await retried, answer(2));
	assert.doesNotMatch(text, /error/);
	assert.deepEqual(JSON.parse(sockets[1].sent[0]).input, second);
	assert.equal(JSON.parse(sockets[1].sent[0]).previous_response_id, undefined);

	// The session stops continuing requests but keeps its socket.
	const third = [...second, ...replayed(2), toolResult];
	await complete(sockets[1], await fetch(endpoint, sessionRequest(third)), answer(3));
	assert.equal(sockets.length, 2);
	assert.deepEqual(JSON.parse(sockets[1].sent[1]).input, third);
});

test("a session opens a new socket for new handshake headers, a second request in flight, or after an abort", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-d");
	const pending = fetch(endpoint, sessionRequest(firstInput));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, answer(1));

	// A renewed token needs a new handshake.
	const renewed = fetch(endpoint, sessionRequest(firstInput, { Authorization: "Bearer renewed" }));
	await setImmediate();
	assert.equal(socket.closed, true);
	assert.equal(sockets.length, 2);
	sockets[1].open();
	const inFlight = await renewed;

	// The session's socket is busy, so a concurrent request gets a socket of its own that closes after it.
	const concurrent = fetch(endpoint, sessionRequest(firstInput, { Authorization: "Bearer renewed" }));
	await setImmediate();
	assert.equal(sockets.length, 3);
	sockets[2].open();
	await complete(sockets[2], await concurrent, answer(3));
	assert.equal(sockets[2].closed, true);
	await complete(sockets[1], inFlight, answer(2));
	assert.equal(sockets[1].closed, false);

	const controller = new AbortController();
	const aborted = await fetch(endpoint, sessionRequest(firstInput, { Authorization: "Bearer renewed" }, controller.signal));
	assert.equal(sockets.length, 3);
	const rejected = assert.rejects(aborted.text(), { name: "AbortError" });
	controller.abort();
	await rejected;
	assert.equal(sockets[1].closed, true);

	const after = fetch(endpoint, sessionRequest(firstInput, { Authorization: "Bearer renewed" }));
	await setImmediate();
	assert.equal(sockets.length, 4);
	sockets[3].open();
	await complete(sockets[3], await after, answer(4));
	closeCopilotWebSocketSessions("session-d");
	assert.equal(sockets[3].closed, true);
});

test("a replayed tool call continues the response only with the same arguments", async (t) => {
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-e");
	const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path": "a"}' };
	const callAnswer = (n: number) => [
		JSON.stringify({ type: "response.output_item.done", output_index: 0, item: call }),
		JSON.stringify({ type: "response.completed", response: { id: `resp_${n}`, status: "completed" } }),
	];
	const pending = fetch(endpoint, sessionRequest(firstInput));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, callAnswer(1));

	// Pi serializes the arguments again without the space: the same call.
	const same = [...firstInput, { ...call, arguments: '{"path":"a"}', status: "completed" }, toolResult];
	await complete(socket, await startContinued(fetch(endpoint, sessionRequest(same)), socket), callAnswer(2));
	assert.deepEqual(JSON.parse(socket.sent[1]).input, [toolResult]);

	// An edited call no longer matches what Copilot holds.
	const edited = [...same, { ...call, arguments: '{"path":"b"}' }, toolResult];
	await complete(socket, await fetch(endpoint, sessionRequest(edited)), callAnswer(3));
	assert.equal(JSON.parse(socket.sent[2]).previous_response_id, undefined);
	assert.equal(JSON.parse(socket.sent[2]).input.length, edited.length);
});

test("an error frame keeps only its status, a bounded code and a bounded message", async (t) => {
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, request);
	const socket = await first;
	socket.open();
	const response = await pending;
	const rejected = assert.rejects(response.text(), (error: Error) => {
		assert.equal(error.message, `Copilot WebSocket returned an error (503): ${"c".repeat(100)}… - ${"😊".repeat(1_000)}…`);
		return true;
	});
	socket.message(
		JSON.stringify({
			type: "error",
			status: 503,
			error: { code: "c".repeat(101), message: "😊".repeat(1_001), param: "private" },
		}),
	);
	await rejected;
	assert.equal(socket.closed, true);
});

test("the idle timeout runs until the first frame and again between frames", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 1_000);
	const pending = fetch(endpoint, request);
	const socket = await first;
	socket.open();
	const response = await pending;
	const rejected = assert.rejects(response.text(), { message: "Copilot WebSocket idle timeout: no frame for 1000ms" });
	t.mock.timers.tick(999);
	socket.message('{"type":"response.created"}');
	t.mock.timers.tick(999);
	assert.equal(socket.closed, false);
	t.mock.timers.tick(1);
	await rejected;
	assert.equal(socket.closed, true);
});

for (const idle of [0, 2_147_483_647, 2_147_483_648]) {
	test(`idle timeout ${idle} turns the limit off`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { first } = mockTransport(t);
		const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, idle);
		const pending = fetch(endpoint, request);
		const socket = await first;
		socket.open();
		const response = await pending;
		t.mock.timers.tick(3_600_000);
		assert.equal(socket.closed, false);
		socket.message('{"type":"response.completed"}');
		assert.equal(await response.text(), 'data: {"type":"response.completed"}\n\n');
	});
}

test("the default idle timeout matches Pi's default of five minutes", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { first } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model");
	const pending = fetch(endpoint, request);
	const socket = await first;
	socket.open();
	const response = await pending;
	const rejected = assert.rejects(response.text(), /idle timeout: no frame for 300000ms/);
	t.mock.timers.tick(299_999);
	assert.equal(socket.closed, false);
	t.mock.timers.tick(1);
	await rejected;
});

test("a continued request that hits a rate limit reaches Pi without a retry", async (t) => {
	const { first, sockets } = mockTransport(t);
	const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, "session-f");
	const pending = fetch(endpoint, sessionRequest(firstInput));
	const socket = await first;
	socket.open();
	await complete(socket, await pending, answer(1));

	const limited = fetch(endpoint, sessionRequest([...firstInput, ...replayed(1), toolResult]));
	await setImmediate();
	assert.equal(JSON.parse(socket.sent[1]).previous_response_id, "resp_1");
	socket.message('{"type":"error","status":429,"error":{"code":"rate_limit_exceeded","message":"slow down"}}');
	await assert.rejects(limited, /Copilot WebSocket returned an error \(429\): rate_limit_exceeded - slow down/);
	assert.equal(sockets.length, 1);
});

for (const sessionId of [undefined, "session-g"]) {
	test(`an abort right after the handshake opens never sends response.create (${sessionId ?? "no session"})`, async (t) => {
		const { first } = mockTransport(t);
		const controller = new AbortController();
		const fetch = copilotResponsesWebSocketFetch(base, "wire-model", 15_000, 0, sessionId);
		const pending = fetch(endpoint, { ...request, signal: controller.signal });
		const socket = await first;
		socket.addEventListener("open", () => controller.abort(), { once: true });
		socket.open();
		await assert.rejects(pending, { name: "AbortError" });
		assert.deepEqual(socket.sent, []);
		assert.equal(socket.closed, true);
	});
}
