import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { InMemoryCredentialStore, type ModelThinkingLevel, type OAuthCredential } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	createEventBus,
	initTheme,
	ModelRuntime,
	parseArgs,
	SessionManager,
	SettingsManager,
	type SessionStartEvent,
	type ThinkingLevelSelectEvent,
} from "@earendil-works/pi-coding-agent";
import { DECISION_MODEL, effortForScore, explicitThinking } from "./effort.ts";
import extension from "./index.ts";
import { closeCopilotWebSocketSessions } from "./websocket.ts";

const id = "github-copilot-compat";
const claude = "claude-haiku-5.5";
const luna = "gpt-6-luna";
const host = "api.business.githubcopilot.test";
const levels = ["low", "medium", "high"] as const;

function account(extra: Partial<OAuthCredential> = {}): OAuthCredential {
	return {
		type: "oauth",
		access: "tid=fake;proxy-ep=proxy.business.githubcopilot.test;",
		refresh: "fake-github-token",
		expires: Date.now() + 3600_000,
		availableModelIds: [claude, luna],
		availableClassifierModelIds: [DECISION_MODEL],
		webSocketModelIds: [luna],
		chatCompletionsModelIds: [claude],
		reasoningEffortLevels: { [claude]: [...levels] },
		modelInfo: { [claude]: { name: "Haiku", efforts: [...levels] }, [luna]: { name: "Luna", efforts: [...levels] } },
		...extra,
	};
}

test("the score margin holds the previous automatic level and only picks supported levels", () => {
	assert.equal(effortForScore(0.51, levels), "medium");
	assert.equal(effortForScore(0.74, levels, "low"), "low");
	assert.equal(effortForScore(0.75, levels, "low"), "medium");
	assert.equal(effortForScore(1.26, levels, "high"), "high");
	assert.equal(effortForScore(1.25, levels, "high"), "medium");
	assert.equal(effortForScore(1.1, ["low", "high"], "medium"), "high");
	assert.equal(effortForScore(1, ["low", "high"]), "low");
	for (const invalid of [-1, NaN, Infinity, 2.1]) assert.equal(effortForScore(invalid, levels), undefined);
});

test("an explicit CLI thinking level takes precedence over the auto flag", () => {
	assert.equal(explicitThinking(["--model", "x", "--thinking", "off"]), true);
	assert.equal(explicitThinking(["--model", "github-copilot-compat/gpt-6-luna-ws:low"]), true);
	assert.equal(explicitThinking(["--model", "x", "-p", "explain --thinking"]), false);
});

function decision(score: number, route?: string) {
	return Response.json({ answers: [
		{ type: "score", name: "effort", score, confidence: 1 },
		...(route ? [{ type: "choice", name: "route", choice: route, confidence: 1, probabilities: [{ value: route, probability: 1 }] }] : []),
	] });
}

async function sessionFixture(t: TestContext, opts: {
	credential?: OAuthCredential;
	modelId?: string;
	saved?: Record<string, ModelThinkingLevel>;
	args?: string[];
	template?: string;
	routeReply?: (body: { multi_turn?: unknown }) => Response;
	ui?: boolean;
	read?: boolean;
	reads?: string[];
	retryAt?: number;
	retry?: boolean;
	agentDir?: string;
	reason?: SessionStartEvent["reason"];
	delayThinking?: (event: ThinkingLevelSelectEvent) => Promise<void> | undefined;
} = {}) {
	const cli = opts.args && parseArgs(opts.args);
	if (opts.args) t.mock.property(process, "argv", [...process.argv.slice(0, 2), ...opts.args]);
	const root = mkdtempSync(join(tmpdir(), "pi-auto-effort-"));
	const agentDir = opts.agentDir ?? join(root, "agent");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});
	writeFileSync(join(root, "example.txt"), "read the test fixture");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(id, async () => opts.credential ?? account());
	if (opts.template) {
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		writeFileSync(join(agentDir, "prompts", "example.md"), opts.template);
	}
	const routes: string[] = [];
	const chats: string[] = [];
	const requests: string[] = [];
	const questions: { name: string; instructions: string; levels?: { label: string }[]; choices?: { value: string }[] }[][] = [];
	const otherBodies: string[] = [];
	const answers: ((request: Request) => Response | Promise<Response>)[] = [];
	const sent: (string | undefined)[] = [];
	const errors: string[] = [];
	const notifications: { message: string; type?: string }[] = [];
	t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		assert.equal(new URL(request.url).host, host);
		switch (new URL(request.url).pathname) {
			case "/v1/decisions": {
				const body = await request.json();
				assert.equal(body.model, DECISION_MODEL);
				questions.push(body.questions);
				requests.push(body.input);
				const answer = answers.shift();
				assert.ok(answer, "extra classification");
				return answer(request);
			}
			case "/auto": {
				const route = await request.json();
				otherBodies.push(JSON.stringify(route));
				routes.push(route.prompt);
				if (opts.routeReply) return opts.routeReply(route);
				return Response.json({
					selected_model: { id: claude }, session_token: "fake-fusion", expires_at: Date.now() / 1000 + 3600,
				});
			}
			case "/chat/completions": {
				const body = await request.json();
				chats.push(body.messages.findLast((m: { role: string }) => m.role === "user").content[0].text);
				otherBodies.push(JSON.stringify(body));
				sent.push(body.reasoning_effort);
				if (sent.length === (opts.retryAt ?? (opts.retry ? 1 : 0))) return new Response("busy", { status: 503 });
				const read = opts.read && sent.length === 1 ? "example.txt" : opts.reads?.shift();
				const call = {
					index: 0, id: `call_${sent.length}`, type: "function",
					function: { name: "read", arguments: JSON.stringify({ path: read }) },
				};
				const delta = read ? { tool_calls: [call] } : { content: "ok" };
				const chunk = { id: `fake-${sent.length}`, choices: [{ index: 0, delta, finish_reason: read ? "tool_calls" : "stop" }] };
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			default:
				throw new Error("unexpected network request");
		}
	});
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
	const settingsManager = SettingsManager.inMemory({
		defaultThinkingLevel: "high",
		modelThinkingLevels: opts.saved,
		retry: { enabled: !!opts.retry || !!opts.retryAt, maxRetries: 1, baseDelayMs: 1 },
	});
	const eventBus = createEventBus();
	const services = await createAgentSessionServices({
		cwd: root,
		agentDir,
		modelRuntime,
		settingsManager,
		extensionFlagValues: cli?.unknownFlags,
		resourceLoaderOptions: {
			eventBus,
			extensionFactories: [
				// Delivery to the provider can be asynchronous even though setThinkingLevel is synchronous.
				{ name: "earlier", factory: (pi) => { pi.on("thinking_level_select", async (event) => opts.delayThinking?.(event)); } },
				{ name: "copilot", factory: extension },
			],
			noExtensions: true, noSkills: true, noPromptTemplates: !opts.template, noThemes: true, noContextFiles: true,
		},
	});
	const model = modelRuntime.getModel(id, opts.modelId ?? claude);
	assert.ok(model);
	const { session } = await createAgentSessionFromServices({
		services, sessionManager: SessionManager.inMemory(root), model, thinkingLevel: cli?.thinking,
		tools: opts.read || opts.reads ? ["read"] : [],
		sessionStartEvent: opts.reason ? { type: "session_start", reason: opts.reason } : undefined,
	});
	t.after(() => session.dispose());
	if (opts.ui) initTheme("dark", false);
	const statuses = new Map<string, string>();
	const uiContext = opts.ui ? {
		...session.extensionRunner.getUIContext(),
		setStatus(key: string, text?: string) {
			if (text === undefined) statuses.delete(key);
			else statuses.set(key, text);
		},
	} : undefined;
	await session.bindExtensions({ uiContext, mode: opts.ui ? "tui" : "print", onError: (error) => errors.push(error.error) });
	t.mock.method(session.extensionRunner.getUIContext(), "notify", (message: string, type?: string) => {
		notifications.push({ message, type });
	});
	const prompt = async (text: string) => {
		await session.prompt(text);
		assert.deepEqual(errors, []);
	};
	const queryAutoEffort = (modelId = claude, sessionId = session.sessionId) => {
		let enabled: boolean | undefined;
		eventBus.emit(`${id}:query-auto-effort`, { sessionId, modelId, reply: (value: boolean) => { enabled = value; } });
		assert.deepEqual(errors, []);
		return enabled;
	};
	return {
		session, prompt, statuses, routes, chats, queryAutoEffort, settingsManager, requests, questions, otherBodies,
		answers, sent, credentials, modelRuntime, notifications,
	};
}

test("the effort query replies synchronously for the active parent session and eligible child models", async (t) => {
	const { prompt, queryAutoEffort, requests, session } = await sessionFixture(t);
	assert.equal(queryAutoEffort(), false);
	await prompt("/copilot-effort auto");
	for (const modelId of [claude, `${luna}-ws`, "fusion", "fusion-high"]) {
		assert.equal(queryAutoEffort(modelId), true, modelId);
	}
	for (const modelId of ["unknown", DECISION_MODEL, `github-copilot/${claude}`]) {
		assert.equal(queryAutoEffort(modelId), false, modelId);
	}
	assert.equal(queryAutoEffort(claude, `${session.sessionId}-other`), false);
	await prompt("/copilot-effort off");
	assert.equal(queryAutoEffort(), false);
	assert.deepEqual(requests, []);
});

test("the effort query recognizes the CLI opt-in and honors explicit CLI thinking", async (t) => {
	for (const explicit of [false, true]) {
		await t.test(explicit ? "explicit thinking" : "auto only", async (t) => {
			const { prompt, queryAutoEffort, requests, answers, sent } = await sessionFixture(t, {
				args: explicit ? ["--copilot-auto-effort", "--thinking", "high"] : ["--copilot-auto-effort"],
			});
			assert.equal(queryAutoEffort(), !explicit);
			if (!explicit) answers.push(() => decision(0));
			await prompt("Find the current branch");
			assert.deepEqual(sent, [explicit ? "high" : "low"]);
			assert.equal(requests.length, explicit ? 0 : 1);
		});
	}
});

test("the effort query honors live saved and scoped levels on the requested child model", async (t) => {
	const targetId = `${luna}-ws`;
	const { prompt, queryAutoEffort, session, settingsManager, modelRuntime } = await sessionFixture(t);
	const target = modelRuntime.getModel(id, targetId);
	assert.ok(target);
	await prompt("/copilot-effort auto");
	assert.equal(queryAutoEffort(targetId), true);
	session.setScopedModels([{ model: target, thinkingLevel: "off" }]);
	assert.equal(queryAutoEffort(targetId), false);
	assert.equal(queryAutoEffort(), true);
	session.setScopedModels([{ model: target }]);
	assert.equal(queryAutoEffort(targetId), true);
	settingsManager.setModelThinkingLevel(id, targetId, "medium");
	assert.equal(queryAutoEffort(targetId), false);
	assert.equal(queryAutoEffort(), true);
});

test("the effort query rejects a child model with only one automatic level", async (t) => {
	const { prompt, queryAutoEffort } = await sessionFixture(t, {
		credential: account({
			modelInfo: { [claude]: { name: "Haiku", efforts: [...levels] }, [luna]: { name: "Luna", efforts: ["high"] } },
		}),
	});
	await prompt("/copilot-effort auto");
	assert.equal(queryAutoEffort(), true);
	assert.equal(queryAutoEffort(`${luna}-ws`), false);
});

test("a Pi session opts in, dispatches and records the chosen level, and restores the manual setting", async (t) => {
	const { session, prompt, settingsManager, requests, answers, sent } = await sessionFixture(t);
	await prompt("Before");
	assert.deepEqual(sent, ["high"]);
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0));
	await prompt("Rename a local variable");
	assert.deepEqual(sent, ["high", "low"]);
	assert.deepEqual(requests, [JSON.stringify({ request: "Rename a local variable" })]);
	assert.equal(session.thinkingLevel, "high");
	assert.equal(settingsManager.getDefaultThinkingLevel(), "high");
	const assistant = session.messages.findLast((m) => m.role === "assistant");
	assert.equal(assistant?.thinkingLevel, "low");
	await prompt("Pode continuar.");
	assert.deepEqual(sent, ["high", "low", "low"]);
	assert.equal(requests.length, 1);
	await prompt("/copilot-effort off");
	await prompt("Again");
	assert.deepEqual(sent, ["high", "low", "low", "high"]);
	assert.equal(requests.length, 1);
});

test("a Pi session can opt in to automatic effort immediately after reload", async (t) => {
	for (const args of [undefined, ["--thinking", "high"]]) {
		await t.test(args ? "explicit thinking" : "default thinking", async (t) => {
			const { session, prompt, answers, requests, queryAutoEffort, sent } = await sessionFixture(t, { args });
			await prompt("First");
			await session.reload();
			assert.equal(queryAutoEffort(), false);
			await prompt("/copilot-effort auto");
			assert.equal(queryAutoEffort(), true);
			answers.push(() => decision(1));
			await prompt("Second");
			assert.deepEqual(requests, [JSON.stringify({ request: "Second" })]);
			assert.deepEqual(sent, ["high", "medium"]);
		});
	}
});

test("a manual change, even while a decision is pending, wins and disarms auto", async (t) => {
	const { session, prompt, queryAutoEffort, requests, answers, sent } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<Response>();
	answers.push(() => {
		started.resolve();
		return reply.promise;
	});
	const running = prompt("Give a short answer");
	await started.promise;
	session.setThinkingLevel("medium");
	reply.resolve(decision(0));
	await running;
	assert.equal(queryAutoEffort(), false);
	await prompt("Do more");
	assert.deepEqual(sent, ["medium", "medium"]);
	assert.equal(session.thinkingLevel, "medium");
	assert.equal(requests.length, 1);
});

test("switching away and back does not re-enable automatic effort", async (t) => {
	const { session, prompt, queryAutoEffort, requests, answers, sent, modelRuntime } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0));
	await prompt("Show the branch");
	await session.setModel(modelRuntime.getModel(id, "fusion")!);
	await session.setModel(modelRuntime.getModel(id, claude)!);
	assert.equal(queryAutoEffort(), false);
	await prompt("Next question");
	assert.deepEqual(sent, ["low", "high"]);
	assert.equal(requests.length, 1);
});

function sharedAgentDir(t: TestContext): string {
	const path = mkdtempSync(join(tmpdir(), "pi-auto-effort-default-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

const optionsOff = "Context off. Global default off.\nEarly Fusion checks off. Global default off.";

test("only the global opt-in persists across Pi sessions, and global off clears it", async (t) => {
	const agentDir = sharedAgentDir(t);
	await t.test("temporary opt-in", async (t) => {
		const { prompt, queryAutoEffort } = await sessionFixture(t, { agentDir });
		await prompt("/copilot-effort auto");
		assert.equal(queryAutoEffort(), true);
	});
	await t.test("save the global default and pause this session", async (t) => {
		const { prompt, queryAutoEffort, notifications, session, modelRuntime } = await sessionFixture(t, { agentDir });
		assert.equal(queryAutoEffort(), false);
		await prompt("/copilot-effort auto --global");
		await prompt("/copilot-effort auto --global");
		assert.equal(queryAutoEffort(), true);
		await prompt("/copilot-effort off");
		await session.setModel(modelRuntime.getModel(id, "fusion-high")!);
		assert.equal(queryAutoEffort(), false);
		await prompt("/copilot-effort status");
		assert.deepEqual(notifications.at(-1), {
			message: `Copilot automatic effort off. Global default on.\n${optionsOff}`, type: "info",
		});
	});
	for (const reason of ["startup", "new", "resume", "fork"] as const) {
		await t.test(reason, async (t) => {
			const { prompt, queryAutoEffort, answers, sent, session } = await sessionFixture(t, { agentDir, reason });
			assert.equal(queryAutoEffort(), true);
			answers.push(() => decision(0));
			await prompt("List the branches");
			assert.deepEqual(sent, ["low"]);
			await prompt("/copilot-effort off");
			assert.equal(queryAutoEffort(), false);
			await session.reload();
			assert.equal(queryAutoEffort(), true);
		});
	}
	await t.test("clear the global default", async (t) => {
		const { prompt, queryAutoEffort, notifications } = await sessionFixture(t, { agentDir });
		await prompt("/copilot-effort off --global");
		await prompt("/copilot-effort off --global");
		await prompt("/copilot-effort status");
		assert.equal(queryAutoEffort(), false);
		assert.deepEqual(notifications.at(-1), {
			message: `Copilot automatic effort off. Global default off.\n${optionsOff}`, type: "info",
		});
	});
	await t.test("later session stays off", async (t) => {
		const { prompt, requests, sent } = await sessionFixture(t, { agentDir });
		await prompt("List the branches");
		assert.deepEqual(requests, []);
		assert.deepEqual(sent, ["high"]);
	});
});

test("global auto follows eligible models and drops the previous choice at each switch", async (t) => {
	const delayed = Promise.withResolvers<void>();
	const { prompt, queryAutoEffort, answers, sent, session, modelRuntime, settingsManager } = await sessionFixture(t, {
		modelId: "fusion",
		delayThinking: ({ previousLevel, level }) => previousLevel === "high" && level === "medium" ? delayed.promise : undefined,
		credential: account({
			modelInfo: { [claude]: { name: "Haiku", efforts: [...levels] }, [luna]: { name: "Luna", efforts: ["high"] } },
		}),
	});
	const select = (model: string) => session.setModel(modelRuntime.getModel(id, model)!);
	await prompt("/copilot-effort auto --global");
	answers.push(() => decision(0));
	await prompt("List the branches");
	settingsManager.setDefaultThinkingLevel("medium");
	await select("fusion-high");
	assert.equal(session.thinkingLevel, "medium");
	delayed.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(queryAutoEffort(), true);
	answers.push(() => decision(0.74));
	await prompt("Explain the current branch policy");
	assert.deepEqual(sent, ["low", "medium"]);
	await select(`${luna}-ws`);
	assert.equal(queryAutoEffort(), false);
	await select(claude);
	assert.equal(queryAutoEffort(), true);
	answers.push(() => decision(0));
	await prompt("Show only the current branch");
	assert.deepEqual(sent, ["low", "medium", "low"]);
	const beforeSwitch = session.thinkingLevel;
	await select("fusion");
	assert.equal(session.thinkingLevel, beforeSwitch);
	session.setThinkingLevel("high");
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(queryAutoEffort(), false);
	await select(claude);
	assert.equal(queryAutoEffort(), false);
	await prompt("Check the current branch");
	assert.deepEqual(sent, ["low", "medium", "low", "medium"]);
	await prompt("/copilot-effort auto");
	await select("fusion-high");
	assert.equal(queryAutoEffort(), true);
});

test("explicit CLI or saved thinking takes precedence over the global default", async (t) => {
	const agentDir = sharedAgentDir(t);
	await t.test("enable", async (t) => {
		const { prompt } = await sessionFixture(t, { agentDir });
		await prompt("/copilot-effort auto --global");
	});
	for (const args of [["--thinking", "high"], ["--model", `${id}/${claude}:high`]]) {
		await t.test(args[0], async (t) => {
			const { prompt, queryAutoEffort, requests, sent, session, modelRuntime } = await sessionFixture(t, { agentDir, args });
			assert.equal(queryAutoEffort(), false);
			await session.setModel(modelRuntime.getModel(id, "fusion")!);
			assert.equal(queryAutoEffort(), false);
			await session.reload();
			assert.equal(queryAutoEffort(), false);
			await prompt("Check the answer");
			assert.deepEqual(requests, []);
			assert.deepEqual(sent, ["high"]);
		});
	}
	await t.test("saved thinking on the direct or routed model", async (t) => {
		const { prompt, queryAutoEffort, requests, sent, session, modelRuntime } = await sessionFixture(t, {
			agentDir, saved: { [`${id}/${claude}`]: "medium" },
		});
		assert.equal(queryAutoEffort("fusion"), false);
		await prompt("Check the direct answer");
		await session.setModel(modelRuntime.getModel(id, "fusion-high")!);
		assert.equal(queryAutoEffort("fusion"), true);
		await prompt("Check the routed answer");
		assert.deepEqual(requests, []);
		assert.deepEqual(sent, ["medium", "medium"]);
	});
});

test("an unrelated file at the preference path is neither an opt-in nor overwritten or removed", async (t) => {
	const agentDir = sharedAgentDir(t);
	const marker = join(agentDir, "copilot-auto-effort");
	writeFileSync(marker, "unrelated content");
	const { prompt, queryAutoEffort, notifications } = await sessionFixture(t, { agentDir });
	assert.equal(queryAutoEffort(), false);
	for (const [command, action] of [["status", "read"], ["auto --global", "save"], ["off --global", "clear"]]) {
		await prompt(`/copilot-effort ${command}`);
		assert.equal(notifications.at(-1)?.type, "warning");
		assert.match(notifications.at(-1)?.message ?? "", new RegExp(`Could not ${action}`));
	}
	assert.equal(queryAutoEffort(), false);
	assert.equal(readFileSync(marker, "utf8"), "unrelated content");
});

test("invalid optional markers do not opt in and cannot be replaced or removed by a command", async (t) => {
	const agentDir = sharedAgentDir(t);
	const contextMarker = join(agentDir, "copilot-effort-context");
	const earlyMarker = join(agentDir, "copilot-fusion-early");
	writeFileSync(contextMarker, "unrelated content");
	writeFileSync(join(agentDir, "empty"), "");
	symlinkSync("empty", earlyMarker);
	const { prompt, notifications, answers, requests } = await sessionFixture(t, { agentDir, ui: true });

	await prompt("/copilot-effort status");
	assert.equal(notifications.at(-1)?.type, "warning");
	assert.match(notifications.at(-1)?.message ?? "", /Context off\. Global default unknown\.\nEarly Fusion checks off\. Global default unknown\./);
	for (const option of ["context", "early"]) {
		for (const [value, action] of [["on", "save"], ["off", "clear"]]) {
			await prompt(`/copilot-effort ${option} ${value} --global`);
			assert.equal(notifications.at(-1)?.type, "warning");
			assert.match(notifications.at(-1)?.message ?? "", new RegExp(`Could not ${action} the Copilot effort ${option} default`));
		}
	}
	assert.equal(readFileSync(contextMarker, "utf8"), "unrelated content");
	assert.equal(readlinkSync(earlyMarker), "empty");
	assert.equal(readFileSync(earlyMarker, "utf8"), "");
	await prompt("First");
	await prompt("/copilot-effort auto");
	answers.push(() => decision(1));
	await prompt("Second");
	assert.deepEqual(requests.map((r) => JSON.parse(r)), [{ request: "Second" }]);
});

test("reroute on a direct model explains the requirement without sending a request", async (t) => {
	const { prompt, routes, sent, notifications } = await sessionFixture(t, { ui: true });
	await prompt("/copilot-reroute");
	assert.deepEqual(routes, []);
	assert.deepEqual(sent, []);
	assert.match(notifications.at(-1)?.message ?? "", /Select a Copilot Fusion model/);
});

test("the footer reports each effort decision and a manual change clears it", async (t) => {
	const { session, prompt, answers, statuses } = await sessionFixture(t, { ui: true });
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0), () => decision(2), () => decision(2));
	await prompt("Show the branch");
	assert.equal(statuses.get("copilot-effort"), "Copilot effort: auto · low");
	await prompt("Prove the invariant");
	assert.equal(statuses.get("copilot-effort"), "Copilot effort: auto · low → high");
	await prompt("Verify it again");
	assert.equal(statuses.get("copilot-effort"), "Copilot effort: auto · high (kept)");
	session.setThinkingLevel("medium");
	await prompt("Use my setting");
	assert.equal(statuses.has("copilot-effort"), false);
});

test("the Fusion footer distinguishes a kept model from a switch and reroutes only on the next prompt", async (t) => {
	const other = "claude-sonnet-4.6";
	for (const modelId of ["fusion", "fusion-high"]) {
		await t.test(modelId, async (t) => {
			let pick = claude;
			const { session, prompt, routes, statuses, modelRuntime } = await sessionFixture(t, {
				modelId, ui: true,
				credential: account({ availableModelIds: [claude, luna, other], chatCompletionsModelIds: [claude, other] }),
				routeReply: () => Response.json({
					selected_model: { id: pick }, session_token: "fixture", expires_at: Date.now() / 1000 + 3600,
				}),
			});
			await prompt("First");
			assert.equal(statuses.get("copilot-fusion"), `Fusion: ${claude}`);
			await prompt("Second");
			assert.equal(statuses.get("copilot-fusion"), `Fusion: ${claude} (kept)`);
			await prompt("/copilot-reroute");
			await prompt("/copilot-reroute");
			assert.deepEqual(routes, ["First"]);
			pick = other;
			await prompt("Change task");
			assert.equal(statuses.get("copilot-fusion"), `Fusion: ${claude} → ${other}`);
			await prompt("Another");
			assert.deepEqual(routes, ["First", "Change task"]);
			assert.equal(statuses.get("copilot-fusion"), `Fusion: ${other} (kept)`);
			const direct = modelRuntime.getModel(id, claude);
			assert.ok(direct);
			await session.setModel(direct);
			assert.equal(statuses.has("copilot-fusion"), false);
		});
	}
});

test("a failed manual reroute keeps the working route and consumes the request", async (t) => {
	let fail = false;
	const { prompt, sent, routes, statuses } = await sessionFixture(t, {
		modelId: "fusion", ui: true, routeReply: () => fail ? new Response("", { status: 503 }) : Response.json({
			selected_model: { id: claude }, session_token: "fixture", expires_at: Date.now() / 1000 + 3600,
		}),
	});
	await prompt("One");
	fail = true;
	await prompt("/copilot-reroute");
	await prompt("Two");
	await prompt("Three");
	assert.deepEqual(routes, ["One", "Two"]);
	assert.equal(sent.length, 3);
	assert.equal(statuses.get("copilot-fusion"), `Fusion: ${claude} (kept)`);
});

test("an explicit scope for the physical model on Fusion takes precedence", async (t) => {
	const { session, prompt, requests, sent, modelRuntime } = await sessionFixture(t, { modelId: "fusion" });
	session.setScopedModels([{ model: modelRuntime.getModel(id, claude)!, thinkingLevel: "medium" }]);
	await prompt("/copilot-effort auto");
	await prompt("Check the answer");
	assert.deepEqual(sent, ["medium"]);
	assert.deepEqual(requests, []);
});

test("a saved level suppresses classification on the direct and routed models", async (t) => {
	for (const modelId of [claude, "fusion", "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const { prompt, requests, sent } = await sessionFixture(t, {
				modelId, saved: { [`${id}/${claude}`]: "medium" },
			});
			await prompt("/copilot-effort auto");
			await prompt("Check the answer");
			assert.deepEqual(requests, []);
			assert.deepEqual(sent, ["medium"]);
		});
	}
});

test("a sole level, old login or revoked decision model makes no classification request", async (t) => {
	for (const [label, extra] of [
		["one", { reasoningEffortLevels: { [claude]: ["high"] } }],
		["old", { availableClassifierModelIds: undefined }],
		["revoked", { availableClassifierModelIds: [] }],
	] as const) {
		await t.test(label, async (t) => {
			const { prompt, queryAutoEffort, requests, sent } = await sessionFixture(t, { credential: account(extra) });
			await prompt("/copilot-effort auto");
			assert.equal(queryAutoEffort(), false);
			await prompt("Check the answer");
			assert.deepEqual(requests, []);
			assert.deepEqual(sent, ["high"]);
		});
	}
});

test("a classifier error falls back to the selected level, then to the last valid choice", async (t) => {
	const { prompt, requests, answers, sent } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	answers.push(
		() => new Response("", { status: 503 }),
		() => decision(0),
		() => decision(5),
		() => Response.json({ answers: [] }),
		() => decision(0.74),
		() => decision(0.75),
	);
	for (let n = 0; n < 6; n++) await prompt(`Task ${n}`);
	assert.deepEqual(sent, ["high", "low", "low", "low", "low", "medium"]);
	assert.equal(requests.length, 6);
});

const earlyFlag = "--copilot-fusion-early";
const autoEarly = ["--copilot-auto-effort", earlyFlag];
const secondModel = "claude-sonnet-4.6";
const twoModels = () => account({
	availableModelIds: [claude, luna, secondModel],
	chatCompletionsModelIds: [claude, secondModel],
	reasoningEffortLevels: { [claude]: [...levels], [secondModel]: ["low", "medium"] },
	modelInfo: {
		[claude]: { name: "Haiku", efforts: [...levels] },
		[secondModel]: { name: "Sonnet", efforts: ["low", "medium"] },
	},
});

const baseline = { reasoning: 0.2, debugging: 0.2, code_gen: 0.2, tool_use: 0.2 };
function modelCard(model = claude, reasoning = 0.2, context = 0) {
	return Response.json({
		selected_model: { id: model }, session_token: "fixture", expires_at: Date.now() / 1000 + 3600,
		multi_turn_mode: "model_cards", hydra_scores: { ...baseline, reasoning },
		multi_turn: {
			enabled: true, initial_skip: 2, anchor_skip: 0, max_skip: 8, backoff_coefficient: 2,
			context_window: context, escalate_threshold: 2, sigma: baseline,
		},
	});
}

test("the Fusion footer drops the previous automatic effort when the next model has a saved level", async (t) => {
	for (const modelId of ["fusion", "fusion-high"]) {
		await t.test(modelId, async (t) => {
			let pick = claude;
			const { session, prompt, requests, answers, sent, statuses } = await sessionFixture(t, {
				modelId, ui: true, credential: twoModels(), routeReply: () => modelCard(pick),
				saved: { [`${id}/${secondModel}`]: "medium" },
			});
			await prompt("/copilot-effort auto");
			answers.push(() => decision(0));
			await prompt("Show the branch");
			assert.equal(statuses.get("copilot-effort"), "Copilot effort: auto · low");

			pick = secondModel;
			await prompt("/copilot-reroute");
			await prompt("Review the changes");
			assert.deepEqual(sent, ["low", "medium"]);
			assert.equal(requests.length, 1);
			const reply = session.messages.findLast((m) => m.role === "assistant");
			assert.equal(reply?.model, secondModel);
			assert.equal(reply?.thinkingLevel, "medium");
			assert.equal(statuses.get("copilot-effort"), "Copilot effort: auto");
		});
	}
});

const routeFile = "copilot-effort-routes.json";
const allEfforts = [...levels, "xhigh", "max"];
const migration = { when: "Design a migration", effort: "xhigh" };
const proof = { when: "Prove an invariant", effort: "max" };

function agentWithRoutes(t: TestContext, ...routes: { when: string; effort: string }[]) {
	const agentDir = sharedAgentDir(t);
	writeFileSync(join(agentDir, routeFile), JSON.stringify({ routes }));
	return agentDir;
}

function withEfforts(efforts = allEfforts) {
	return account({
		reasoningEffortLevels: { [claude]: efforts },
		modelInfo: { [claude]: { name: "Haiku", efforts } },
	});
}

test("max and xhigh routes keep VS Code's ordinary effort criteria when neither matches", async (t) => {
	const agentDir = agentWithRoutes(t, proof, migration);
	const { prompt, questions, answers, sent } = await sessionFixture(t, { agentDir, credential: withEfforts() });
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0, "none"), () => decision(1, "none"), () => decision(2, "none"));
	await prompt("Find the version number");
	await prompt("Add a settings field and update the tests");
	await prompt("Debug an intermittent deadlock across workers");
	assert.deepEqual(questions[0][0].levels?.map(({ label }) => label), [
		"Low: a trivial lookup, mechanical edit, or simple explanation.",
		"Medium: a well-specified, multi-step task in a familiar area.",
		"High: complex reasoning or difficult coding; ambiguous, multi-file, or earlier attempts failed.",
	]);
	assert.deepEqual(questions[0][1].choices?.map(({ value }) => value), ["none", "max", "xhigh"]);
	assert.deepEqual(sent, ["low", "medium", "high"]);
});

test("effort routes persist without opting in and only matching rules override the ordinary score", async (t) => {
	const agentDir = agentWithRoutes(t,
		{ when: "  Design a migration  ", effort: "xhigh" }, { when: "Review a protocol", effort: "xhigh" },
		{ when: "Prove correctness", effort: "max" }, { when: "Change a label", effort: "low" },
		{ when: "Split a file", effort: "medium" }, { when: "Audit a plan", effort: "high" },
	);
	await t.test("disabled", async (t) => {
		const { prompt, requests, notifications } = await sessionFixture(t, { agentDir, credential: withEfforts() });
		await prompt("/copilot-effort status");
		assert.equal(notifications.at(-1)?.message, `Copilot automatic effort off. Global default off.\n${optionsOff}\nEffort routes: 6 (xhigh, max, low, medium, high).`);
		await prompt("Prove this");
		assert.deepEqual(requests, []);
		await prompt("/copilot-effort auto --global");
	});
	await t.test("restart and reload", async (t) => {
		const { session, prompt, requests, questions, answers, sent } = await sessionFixture(t, { agentDir, credential: withEfforts() });
		writeFileSync(join(agentDir, routeFile), '{"routes":[]}');
		for (const effort of [...allEfforts, "none"]) {
			answers.push(() => decision(2, effort));
			await prompt(`Work on ${effort}`);
			if (effort === "max") await prompt("Continue");
		}
		assert.deepEqual(sent, [...allEfforts, "max", "high"]);
		assert.equal(session.thinkingLevel, "high");
		assert.equal(requests.length, 6);
		assert.equal(requests[0], JSON.stringify({ request: "Work on low" }));
		assert.deepEqual(questions[0].map((q) => q.name), ["effort", "route"]);
		assert.match(questions[0][1].instructions, /"Design a migration".*Review a protocol.*Prove correctness/);
		await session.reload();
		answers.push(() => decision(0));
		await prompt("A new request");
		assert.equal(questions.at(-1)?.length, 1);
		assert.equal(sent.at(-1), "low");
	});
});

test("invalid effort routes are ignored as a whole without disclosing the file", async (t) => {
	const valid = { when: "private instruction", effort: "max" };
	for (const [name, contents] of [
		["malformed", '{"private instruction"'],
		["invalid effort", JSON.stringify({ routes: [valid, { ...valid, effort: "minimal" }] })],
		["blank", JSON.stringify({ routes: [{ ...valid, when: "  " }] })],
		["long condition", JSON.stringify({ routes: [{ ...valid, when: "a".repeat(513) }] })],
		["too many", JSON.stringify({ routes: Array(17).fill(valid) })],
		["oversized", " ".repeat(16385) + '{"routes":[]}'],
		["symlink", JSON.stringify({ routes: [valid] })],
	]) {
		await t.test(name, async (t) => {
			const agentDir = sharedAgentDir(t);
			const file = join(agentDir, routeFile);
			writeFileSync(name === "symlink" ? file + ".target" : file, contents);
			if (name === "symlink") symlinkSync(file + ".target", file);
			const warning = t.mock.method(console, "error", () => {});
			const { prompt, notifications, questions, answers, sent } = await sessionFixture(t, { agentDir, credential: withEfforts() });
			assert.deepEqual(warning.mock.calls.map((call) => call.arguments), [["Invalid copilot-effort-routes.json. Ignoring all effort routes."]]);
			await prompt("/copilot-effort status");
			assert.equal(notifications.at(-1)?.type, "warning");
			assert.doesNotMatch(notifications.at(-1)?.message ?? "", /private instruction/);
			await prompt("/copilot-effort auto");
			answers.push(() => decision(2));
			await prompt("A task");
			assert.deepEqual(sent, ["high"]);
			assert.equal(questions[0].length, 1);
		});
	}
});

test("continuations keep the matched effort but a failed new decision cannot inherit it", async (t) => {
	for (const modelId of [claude, "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const agentDir = agentWithRoutes(t, proof);
			const { prompt, answers, requests, sent } = await sessionFixture(t, {
				agentDir, modelId, credential: withEfforts(), args: ["--copilot-auto-effort"],
			});
			answers.push(() => decision(0, "max"), () => new Response("", { status: 503 }));
			await prompt("Prove that the algorithm terminates");
			await prompt("Continue");
			await prompt("Find the README");
			await prompt("Continue");
			assert.deepEqual(sent, ["max", "max", "high", "high"]);
			assert.equal(requests.length, 2);
		});
	}
});

test("a failed first decision on a sparse model cannot round the session default up to max", async (t) => {
	for (const modelId of [claude, "fusion"]) {
		await t.test(modelId, async (t) => {
			const agentDir = agentWithRoutes(t, proof);
			const { prompt, answers, sent } = await sessionFixture(t, {
				agentDir, modelId, credential: withEfforts(["low", "max"]), args: ["--copilot-auto-effort"],
			});
			answers.push(() => new Response("", { status: 503 }));
			await prompt("Continue");
			await prompt("Find the README");
			assert.deepEqual(sent, ["low", "low"]);
		});
	}
});

test("a Fusion retry cannot promote a routed level after the account catalog changes", async (t) => {
	for (const [remaining, expected] of [
		[["low", "high", "max"], ["xhigh", "high"]],
		[["xhigh"], ["xhigh", "xhigh"]],
		[["max"], ["xhigh"]],
	] as const) {
		await t.test(remaining.join("/"), async (t) => {
			const agentDir = agentWithRoutes(t, migration);
			const { prompt, answers, requests, sent, credentials, session } = await sessionFixture(t, {
				agentDir, modelId: "fusion", credential: withEfforts(), retry: true,
			});
			const fetch = globalThis.fetch;
			t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
				const response = await fetch(input, init);
				if (response.status === 503) await credentials.modify(id, async () => withEfforts([...remaining]));
				return response;
			});
			await prompt("/copilot-effort auto");
			answers.push(() => decision(2, "xhigh"));
			await prompt("Plan the migration");
			assert.deepEqual(sent, expected);
			assert.equal(requests.length, 1);
			const reply = session.messages.findLast((message) => message.role === "assistant");
			if (expected.length === 1) assert.match(reply?.errorMessage ?? "", /Select a thinking level manually/);
			else assert.equal(reply?.stopReason, "stop");
		});
	}
});

test("ordinary scores, unknown choices and tools never raise effort to a routed level", async (t) => {
	const agentDir = agentWithRoutes(t, migration);
	const { prompt, answers, questions, sent } = await sessionFixture(t, {
		agentDir, credential: withEfforts(["low", "xhigh", "max"]), reads: ["missing", "missing"], retryAt: 4,
	});
	await prompt("/copilot-effort auto");
	answers.push(() => decision(2, "none"), () => decision(0, "xhigh"), () => decision(2, "max"), () => decision(3, "xhigh"));
	await prompt("Explain the test");
	await prompt("Design a migration");
	await prompt("An ordinary change");
	await prompt("Bad score");
	assert.deepEqual(sent, ["low", "low", "low", "xhigh", "xhigh", "low", "low"]);
	assert.equal(questions.length, 4);
	assert.deepEqual(questions[0][1].choices?.map(({ value }) => value), ["none", "xhigh"]);
});

test("Fusion reuses a routed rise on the final model without promoting unsupported xhigh to max", async (t) => {
	for (const effort of ["xhigh", "max"]) {
		await t.test(effort, async (t) => {
			const agentDir = agentWithRoutes(t, { ...migration, effort });
			const supported = ["low", "max"];
			let checks = 0;
			const { prompt, answers, sent, requests, routes, otherBodies } = await sessionFixture(t, {
				agentDir, args: autoEarly, modelId: "fusion",
				credential: {
					...twoModels(), reasoningEffortLevels: { [claude]: [...levels], [secondModel]: supported },
					modelInfo: { [claude]: { name: "Haiku", efforts: [...levels] }, [secondModel]: { name: "Sonnet", efforts: supported } },
				},
				routeReply: () => ++checks === 3 ? modelCard(secondModel, 0.9) : modelCard(),
			});
			answers.push(() => decision(1, "none"), () => decision(1, "none"), () => decision(0, effort));
			await prompt("One");
			await prompt("Two");
			await prompt("Migrate the service");
			assert.deepEqual(routes, ["One", "Two", "Migrate the service"]);
			assert.equal(requests.length, 3);
			assert.deepEqual(sent, ["medium", "medium", effort === "max" ? "max" : "low"]);
			assert.doesNotMatch(otherBodies.join(""), /Design a migration/);
		});
	}
});

test("a strong effort increase can check Fusion early and reuses one decision on the resulting model", async (t) => {
	for (const modelId of ["fusion", "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const checks: unknown[] = [];
			const { prompt, routes, requests, answers, sent, statuses } = await sessionFixture(t, {
				modelId, ui: true, args: autoEarly, credential: twoModels(), retryAt: 3,
				routeReply: ({ multi_turn }) => {
					checks.push(multi_turn);
					return checks.length < 3 ? modelCard() : modelCard(secondModel, 0.9);
				},
			});
			answers.push(() => decision(0), () => decision(0), () => decision(1.75));
			await prompt("One");
			await prompt("Two");
			await prompt("Prove consistency");
			assert.deepEqual(routes, ["One", "Two", "Prove consistency"]);
			assert.deepEqual(checks[2], {
				routing_intent: "drift_check", turns_since_anchor: 2, current_skip_window: 4, anchor_cap_vector: baseline,
			});
			assert.equal(requests.length, 3);
			assert.deepEqual(sent, ["low", "low", "medium", "medium"]);
			assert.equal(statuses.get("copilot-fusion"), `Fusion: ${claude} → ${secondModel}`);
		});
	}
});

test("global effort options persist independently and respect invocation flags", async (t) => {
	const agentDir = sharedAgentDir(t);
	await t.test("save context on an ineligible model without enabling auto", async (t) => {
		const { prompt, notifications, requests, routes, sent } = await sessionFixture(t, {
			agentDir, saved: { [`${id}/${claude}`]: "high" },
		});
		for (const command of ["context on", "early on", "early --global", "context on --global extra"]) {
			await prompt(`/copilot-effort ${command}`);
			assert.equal(notifications.at(-1)?.type, "warning");
		}
		await prompt("/copilot-effort status");
		assert.equal(notifications.at(-1)?.message, `Copilot automatic effort off. Global default off.\n${optionsOff}`);
		await prompt("/copilot-effort context on --global");
		await prompt("/copilot-effort context on --global");
		assert.match(notifications.at(-1)?.message ?? "", /four earlier user requests to Copilot Decisions/);
		assert.deepEqual([requests, routes, sent], [[], [], []]);
	});

	const turns = ["Name the branch", "List its files", "Prove consistency"];
	for (const [name, commands, context, early] of [
		["restore only context", [], true, false],
		["add early checks", ["early on --global"], true, true],
		["restore both", [], true, true],
		["clear context without clearing early", ["context off --global"], false, true],
		["restore only early checks", [], false, true],
		["clear early checks", ["early off --global"], false, false],
	] as const) {
		await t.test(name, async (t) => {
			const checks: unknown[] = [];
			const { prompt, notifications, routes, requests, answers, queryAutoEffort } = await sessionFixture(t, {
				agentDir, modelId: "fusion-high", routeReply: ({ multi_turn }) => {
					checks.push(multi_turn);
					return modelCard();
				},
			});
			for (const command of commands) {
				await prompt(`/copilot-effort ${command}`);
				assert.equal(notifications.at(-1)?.type, "info");
				if (command === "early on --global") assert.match(notifications.at(-1)?.message ?? "", /routing context.*credits/);
			}
			assert.equal(queryAutoEffort(), false);
			assert.deepEqual(routes, []);
			await prompt(turns[0]);
			assert.deepEqual(requests, []);
			await prompt("/copilot-effort auto");
			answers.push(() => decision(0), () => decision(2));
			await prompt(turns[1]);
			await prompt(turns[2]);
			assert.equal(requests.length, 2);
			assert.deepEqual(JSON.parse(requests[1]), context
				? { request: turns[2], previousRequests: turns.slice(0, 2) }
				: { request: turns[2] });
			assert.deepEqual(routes, early ? turns : turns.slice(0, 2));
			if (early) assert.deepEqual(checks[2], {
				routing_intent: "drift_check", turns_since_anchor: 2, current_skip_window: 4, anchor_cap_vector: baseline,
			});
		});
	}

	await t.test("global off leaves explicit flags in effect for this invocation", async (t) => {
		const { prompt, notifications, requests, answers, routes } = await sessionFixture(t, {
			agentDir, modelId: "fusion", args: ["--copilot-effort-context", earlyFlag], routeReply: () => modelCard(),
		});
		for (const option of ["context", "early"]) {
			await prompt(`/copilot-effort ${option} on --global`);
			await prompt(`/copilot-effort ${option} off --global`);
			assert.match(notifications.at(-1)?.message ?? "", /on via --copilot-.*Global default off/);
		}
		await prompt("/copilot-effort status");
		assert.equal(notifications.at(-1)?.message, [
			"Copilot automatic effort off. Global default off.",
			"Context on via --copilot-effort-context. Global default off.",
			"Early Fusion checks on via --copilot-fusion-early. Global default off.",
		].join("\n"));
		await prompt("/copilot-effort auto");
		answers.push(() => decision(0), () => decision(0), () => decision(2));
		for (const turn of turns) await prompt(turn);
		assert.deepEqual(routes, turns);
		assert.deepEqual(JSON.parse(requests[2]), { request: turns[2], previousRequests: turns.slice(0, 2) });
	});

	await t.test("restore both defaults on reload without inheriting prior CLI flags", async (t) => {
		const { prompt, session, notifications, requests, routes, answers } = await sessionFixture(t, {
			agentDir, modelId: "fusion", routeReply: () => modelCard(),
		});
		await prompt("/copilot-effort status");
		assert.equal(notifications.at(-1)?.message, `Copilot automatic effort off. Global default off.\n${optionsOff}`);
		await prompt("/copilot-effort context on --global");
		await prompt("/copilot-effort early on --global");
		await prompt("/copilot-effort auto --global");
		await session.reload();
		answers.push(() => decision(0), () => decision(0), () => decision(2));
		for (const turn of turns) await prompt(turn);
		assert.deepEqual(routes, turns);
		assert.deepEqual(JSON.parse(requests[2]), { request: turns[2], previousRequests: turns.slice(0, 2) });
	});
});

test("an early check cannot force a switch or postpone the next scheduled check", async (t) => {
	for (const result of ["hold", "error"]) {
		await t.test(result, async (t) => {
			let attempt = 0;
			const { prompt, routes, requests, answers, sent, statuses } = await sessionFixture(t, {
				modelId: "fusion", ui: true, args: autoEarly, credential: twoModels(),
				routeReply: () => {
					if (++attempt !== 3) return modelCard();
					return result === "hold" ? modelCard(secondModel) : new Response("", { status: 503 });
				},
			});
			answers.push(() => decision(0), () => decision(0), () => decision(2), () => decision(2), () => decision(2));
			for (const task of ["One", "Two", "Three", "Four", "Five"]) await prompt(task);
			assert.deepEqual(routes, ["One", "Two", "Three", "Five"]);
			assert.equal(requests.length, 5);
			assert.deepEqual(sent, ["low", "low", "high", "high", "high"]);
			assert.equal(statuses.get("copilot-fusion"), `Fusion: ${claude} (kept)`);
		});
	}
});

test("native checks run independently and never duplicate a decision or an early check", async (t) => {
	for (const [name, args, scores] of [
		["default", ["--copilot-auto-effort"], [0, 0, 2, 0, 2]],
		["automatic effort off", [earlyFlag], []],
		["below threshold", autoEarly, [0, 0, 1.74, 0, 2]],
		["scheduled rise", autoEarly, [0, 2, 2, 0, 2]],
		["failed and invalid decisions", autoEarly, [0, 0, undefined, 5, 2]],
	] as const) {
		await t.test(name, async (t) => {
			const { prompt, routes, requests, answers } = await sessionFixture(t, {
				modelId: "fusion-high", args: [...args], routeReply: () => modelCard(),
			});
			for (const score of scores) answers.push(() => score === undefined ? new Response("", { status: 503 }) : decision(score));
			for (const task of ["One", "Two", "Three", "Four", "Five"]) await prompt(task);
			assert.deepEqual(routes, ["One", "Two", "Five"]);
			assert.equal(requests.length, scores.length);
		});
	}
});

test("without a policy an effort increase does not route, and a manual selection still runs once", async (t) => {
	const { prompt, routes, requests, answers } = await sessionFixture(t, { modelId: "fusion", args: autoEarly });
	answers.push(() => decision(0), () => decision(2), () => decision(0), () => decision(2));
	for (const task of ["One", "Two", "Three", "/copilot-reroute", "Four"]) await prompt(task);
	assert.deepEqual(routes, ["One", "Four"]);
	assert.equal(requests.length, 4);
});

test("Fusion history excludes extension messages that Pi presents as user text to the chat model", async (t) => {
	const { session, prompt, routes } = await sessionFixture(t, {
		modelId: "fusion", routeReply: () => modelCard(claude, 0.2, 2),
	});
	await prompt("Explain the queue");
	await session.sendCustomMessage({ customType: "fixture", content: "extension note", display: false });
	await prompt("Now test it");
	assert.deepEqual(routes, ["Explain the queue", "Explain the queue\n\nNow test it"]);
});

test("a question after a long expansion reaches both Fusion and Decisions without changing the chat", async (t) => {
	const question = "Where is the queue flushed?";
	const prefix = "Read the examples. ".repeat(300);
	for (const kind of ["skill", "template"]) {
		await t.test(kind, async (t) => {
			const template = kind === "template" ? prefix + "\n\n$@" : undefined;
			const { prompt, routes, requests, answers, chats } = await sessionFixture(t, { modelId: "fusion", template });
			await prompt("/copilot-effort auto");
			answers.push(() => decision(1));
			const skill = `<skill name="example" location="example.md">\n${prefix}\n</skill>\n\n${question}`;
			await prompt(template ? `/example ${question}` : skill);
			const classified = JSON.parse(requests[0]).request;
			assert.ok(routes[0].endsWith(question), "router missed the question");
			assert.ok(classified.endsWith(question), "classifier missed the question");
			assert.ok(Array.from(routes[0]).length <= 2_000);
			assert.ok(classified.length <= 4_000);
			assert.equal(chats[0], template ? prefix + "\n\n" + question : skill);
		});
	}
});

test("context is opt-in, limited to the four previous user turns and independent of the Fusion window", async (t) => {
	for (const modelId of [claude, "fusion", "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const { session, prompt, requests, answers, routes } = await sessionFixture(t, {
				modelId, args: ["--copilot-effort-context"],
			});
			for (const text of ["Omit this", "One", "Two", "Three", "Design the cache"]) await prompt(text);
			await session.sendCustomMessage({ customType: "fixture", content: "not a user request", display: false });
			assert.equal(requests.length, 0);
			await prompt("/copilot-effort auto");
			answers.push(() => decision(2));
			await prompt("Implement that now");
			await prompt("Continue");
			assert.deepEqual(requests.map((r) => JSON.parse(r)), [
				{ request: "Implement that now", previousRequests: ["One", "Two", "Three", "Design the cache"] },
			]);
			assert.equal(routes.length, modelId === claude ? 0 : 1);
		});
	}
});

test("effort context gives the current prompt priority and never cuts a surrogate pair", async (t) => {
	const { prompt, requests, answers } = await sessionFixture(t, { args: ["--copilot-auto-effort", "--copilot-effort-context"] });
	answers.push(() => decision(1), () => decision(0), () => decision(1));
	await prompt("earlier 🔍x");
	await prompt("a".repeat(3998));
	await prompt("b".repeat(4001));
	assert.deepEqual(JSON.parse(requests[1]), { request: "a".repeat(3998), previousRequests: ["x"] });
	assert.deepEqual(JSON.parse(requests[2]), { request: "b".repeat(4000) });
});

test("a queued request sees the earlier prompt once even when the first request retries", async (t) => {
	for (const modelId of [claude, "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const { session, prompt, requests, answers, sent } = await sessionFixture(t, {
				modelId, args: ["--copilot-auto-effort", "--copilot-effort-context"], retry: true,
			});
			const started = Promise.withResolvers<void>();
			const reply = Promise.withResolvers<Response>();
			answers.push(() => {
				started.resolve();
				return reply.promise;
			}, () => decision(2));
			const first = prompt("Describe the queue");
			await started.promise;
			await session.followUp("Now fix that");
			reply.resolve(decision(0));
			await first;
			assert.deepEqual(requests.map((r) => JSON.parse(r)), [
				{ request: "Describe the queue" },
				{ request: "Now fix that", previousRequests: ["Describe the queue"] },
			]);
			assert.deepEqual(sent, ["low", "low", "high"]);
		});
	}
});

test("the classifier sees only the bounded current text, never previous messages", async (t) => {
	const { prompt, requests, questions, answers, sent } = await sessionFixture(t);
	await prompt("earlier user data");
	await prompt("/copilot-effort auto");
	answers.push(() => decision(1), () => decision(1));
	await prompt("a".repeat(4020));
	await prompt("b".repeat(3999) + "🔍");
	assert.deepEqual(questions.map((qs) => qs.length), [1, 1]);
	assert.deepEqual(requests.map((r) => JSON.parse(r)), [{ request: "a".repeat(4000) }, { request: "b".repeat(3999) }]);
	assert.deepEqual(sent, ["high", "medium", "medium"]);
});

test("automatic effort on a converted model respects the credential on both paths", async (t) => {
	for (const modelId of [claude, "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const { session, prompt, requests, answers, sent } = await sessionFixture(t, {
				modelId,
				credential: account({ reasoningEffortLevels: { [claude]: ["medium", "high"] } }),
			});
			await prompt("/copilot-effort auto");
			answers.push(() => decision(0));
			await prompt("Another simple task");
			await prompt("Continue");
			assert.deepEqual(sent, ["medium", "medium"]);
			assert.equal(session.thinkingLevel, "high");
			assert.equal(session.messages.findLast((message) => message.role === "assistant")?.thinkingLevel, "medium");
			assert.equal(requests.length, 1);
		});
	}
});

test("a credential change between classifier lookup and dispatch cannot send the prompt", async (t) => {
	const { prompt, queryAutoEffort, requests, answers, sent, credentials } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	assert.equal(queryAutoEffort(), true);
	answers.push(() => decision(0));
	await credentials.modify(id, async () => account({ availableClassifierModelIds: [] }));
	await prompt("Test the fallback");
	assert.equal(queryAutoEffort(), false);
	assert.deepEqual(requests, []);
	assert.deepEqual(sent, ["high"]);
});

test("the session abort signal stops a pending classification", async (t) => {
	const { session, prompt, answers, requests } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	const started = Promise.withResolvers<void>();
	let aborted = false;
	answers.push((request) => new Promise<Response>((_, reject) => {
		started.resolve();
		request.signal.addEventListener("abort", () => {
			aborted = true;
			reject(request.signal.reason);
		});
	}));
	const task = prompt("Cancel this request");
	await started.promise;
	await session.abort();
	await task;
	assert.equal(aborted, true);
	assert.equal(requests.length, 1);
	assert.equal(session.thinkingLevel, "high");
});

test("two failed tool rounds raise the next fresh request by one level and retries reuse it", async (t) => {
	for (const modelId of [claude, "fusion", "fusion-high"]) {
		await t.test(modelId, async (t) => {
			const { session, prompt, requests, answers, sent, routes } = await sessionFixture(t, {
				modelId, reads: ["missing", "missing"], retryAt: 3,
			});
			await prompt("/copilot-effort auto");
			answers.push(() => decision(0));
			await prompt("Locate the queue");
			assert.deepEqual(sent, ["low", "low", "medium", "medium"]);
			assert.equal(requests.length, 1);
			assert.equal(routes.length, modelId === claude ? 0 : 1);
			assert.equal(session.messages.findLast((m) => m.role === "assistant")?.thinkingLevel, "medium");
			assert.equal(session.thinkingLevel, "high");
		});
	}
});

test("successful work breaks a failure streak but six tool rounds still raise effort within declared levels", async (t) => {
	const { prompt, answers, sent, requests } = await sessionFixture(t, {
		reads: ["missing", "example.txt", "missing", "example.txt", "example.txt", "example.txt", "missing", "missing"],
		credential: account({ reasoningEffortLevels: { [claude]: ["low", "high"] } }),
	});
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0));
	await prompt("Check each input");
	assert.deepEqual(sent, [...Array(6).fill("low"), "high", "high", "high"]);
	assert.equal(requests.length, 1);
});

test("manual effort never escalates and a new user request resets the tool counters", async (t) => {
	const reads = ["missing", "missing"];
	const { session, prompt, answers, sent } = await sessionFixture(t, { reads });
	session.setThinkingLevel("low");
	await prompt("Manually chosen");
	assert.deepEqual(sent, ["low", "low", "low"]);
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0), () => decision(0));
	reads.push("missing");
	await prompt("First attempt");
	reads.push("missing");
	await prompt("Another request");
	assert.deepEqual(sent.slice(3), ["low", "low", "low", "low"]);
	reads.push("missing", "missing");
	await prompt("Continue");
	assert.deepEqual(sent.slice(-3), ["low", "low", "medium"]);
});

test("a manual change while tools are running cancels automatic raises", async (t) => {
	const { session, prompt, answers, sent } = await sessionFixture(t, { reads: ["missing", "missing", "missing", "missing"] });
	await prompt("/copilot-effort auto");
	answers.push(() => decision(0));
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "toolResult" && sent.length === 1) {
			session.setThinkingLevel("medium");
		}
	});
	t.after(unsubscribe);
	await prompt("Locate the example");
	assert.deepEqual(sent, ["low", "medium", "medium", "medium", "medium"]);
	assert.equal(session.thinkingLevel, "medium");
});

test("a tool result and a retry keep the level without another classification", async (t) => {
	for (const modelId of [claude, "fusion", "fusion-high"]) {
		for (const read of [true, false]) {
			await t.test(`${modelId} ${read ? "read" : "retry"}`, async (t) => {
				const { session, prompt, requests, answers, sent } = await sessionFixture(t, { modelId, read, retry: !read });
				await prompt("/copilot-effort auto");
				answers.push(() => decision(0));
				await prompt("Read the example");
				assert.deepEqual(sent, ["low", "low"]);
				assert.equal(requests.length, 1);
				if (read) {
					const result = session.messages.find((message) => message.role === "toolResult");
					assert.equal(result?.isError, false);
					assert.match(JSON.stringify(result?.content), /read the test fixture/);
				}
				const final = session.messages.findLast((message) => message.role === "assistant");
				assert.equal(final?.thinkingLevel, "low");
				assert.equal(final?.stopReason, "stop");
				assert.equal(session.thinkingLevel, "high");
			});
		}
	}
});

test("automatic effort works with both in-history and request-wide WebSocket effort", async (t) => {
	for (const wire of [luna, "gpt-5.6-luna"]) {
		await t.test(wire, async (t) => {
			const agentDir = agentWithRoutes(t, migration, proof);
			const { session, prompt, requests, answers } = await sessionFixture(t, {
				agentDir, modelId: `${wire}-ws`,
				credential: account({
					webSocketModelIds: [wire],
					availableModelIds: [wire],
					modelInfo: { [wire]: { name: "Luna", efforts: allEfforts } },
				}),
			});
			const fields: string[] = [];
			const updates: (string | undefined)[] = [];
			class Socket extends EventTarget {
				constructor() {
					super();
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}
				send(frame: string) {
					const body = JSON.parse(frame);
					assert.equal(body.model, wire);
					fields.push(body.reasoning.effort);
					updates.push(body.input.findLast((item: { type: string }) => item.type === "configuration_update")?.reasoning.effort);
					const event = { type: "response.completed", response: { status: "completed", output: [] } };
					queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) })));
				}
				close() {}
			}
			const original = globalThis.WebSocket;
			Object.defineProperty(globalThis, "WebSocket", { value: Socket });
			t.after(() => {
				closeCopilotWebSocketSessions();
				Object.defineProperty(globalThis, "WebSocket", { value: original });
			});
			await prompt("/copilot-effort auto");
			answers.push(() => decision(0, "none"), () => decision(2, "none"), () => decision(0, "xhigh"), () => decision(0, "max"));
			await prompt("Identify the current branch");
			await prompt("Diagnose a distributed race");
			await prompt("Pode seguir com isso");
			await prompt("Design a migration");
			await prompt("Prove an invariant");
			const expected = ["low", "high", "high", "xhigh", "max"];
			assert.equal(requests.length, 4);
			assert.equal(session.thinkingLevel, "high");
			assert.deepEqual(session.messages.filter((m) => m.role === "assistant").map((m) => m.stopReason), expected.map(() => "stop"));
			if (wire === luna) {
				assert.deepEqual(updates, expected);
				assert.equal(new Set(fields).size, 1);
			} else {
				assert.deepEqual(updates, expected.map(() => undefined));
				assert.deepEqual(fields, expected);
			}
		});
	}
});

test("a queued follow-up gets its own decision and the session restores the original level", async (t) => {
	const { session, prompt, answers, requests, sent } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	const started = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<Response>();
	answers.push(() => {
		started.resolve();
		return reply.promise;
	}, () => decision(1));
	const first = prompt("Show the branch");
	await started.promise;
	await session.followUp("Update the tests");
	reply.resolve(decision(0));
	await first;
	assert.deepEqual(requests.map((r) => JSON.parse(r).request), ["Show the branch", "Update the tests"]);
	assert.deepEqual(sent, ["low", "medium"]);
	assert.equal(session.thinkingLevel, "high");
});

test("a decision timeout releases the chat even if a transport ignores cancellation", { timeout: 3000 }, async (t) => {
	const { session, prompt, answers, sent } = await sessionFixture(t);
	await prompt("/copilot-effort auto");
	const timeout = AbortSignal.timeout;
	const controller = new AbortController();
	t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 5000 ? controller.signal : timeout(ms));
	const late = Promise.withResolvers<Response>();
	answers.push(() => {
		controller.abort();
		return late.promise;
	});
	await prompt("Handle a timeout");
	late.resolve(decision(0));
	assert.deepEqual(sent, ["high"]);
	assert.equal(session.thinkingLevel, "high");
});
