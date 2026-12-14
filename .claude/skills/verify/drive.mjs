#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const journeys = { doctor, models, effort, defaults, fusion };
const [feature] = process.argv.slice(2);
if (!Object.hasOwn(journeys, feature)) throw new Error(`Usage: drive.mjs ${Object.keys(journeys).join("|")}`);

const root = resolve(import.meta.dirname, "../../..");
const cli = join(root, "node_modules/.bin/pi");
const extension = join(root, "index.ts");
const fixture = join(import.meta.dirname, "offline.mjs");
const provider = "github-copilot-compat";
const haiku = "claude-haiku-5.5";
const luna = "gpt-6-luna";
const levels = feature === "effort" ? ["low", "medium", "high", "xhigh", "max"] : ["low", "medium", "high"];
const proof = mkdtempSync(join(tmpdir(), `pi-compat-${feature}-`));
const home = join(proof, "work");
const agent = join(home, "agent");
const network = join(proof, "network.jsonl");
const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent, PI_VERIFY_NETWORK: network };
const log = (...fields) => appendFileSync(join(proof, "transcript.jsonl"), JSON.stringify(fields) + "\n");
const args = ["--import", fixture, cli, "--offline", "--no-session", "--no-approve", "--no-tools",
	"--no-mcp", "--no-skills", "--no-extensions", "-e", fixture, "-e", extension];
let checked = 0;

console.log(`Evidence: ${proof}`);
try {
	mkdirSync(agent, { recursive: true });
	writeFileSync(network, "");
	writeFileSync(join(agent, "auth.json"), JSON.stringify({
		[provider]: {
			type: "oauth", access: "tid=fake;proxy-ep=proxy.business.githubcopilot.test;", refresh: "fake",
			expires: Date.now() + 3600_000, availableModelIds: [haiku, luna],
			chatCompletionsModelIds: [haiku], webSocketModelIds: [luna],
			availableClassifierModelIds: ["gpt-6-luna-decisions"],
			reasoningEffortLevels: { [haiku]: levels }, modelInfo: { [haiku]: { name: "Haiku", efforts: levels } },
			contextWindows: { [haiku]: { recommended: 100000, full: 175000 }, [luna]: { full: 272000 } },
		},
	}), { mode: 0o600 });
	const version = runCli("--version").trim();
	log("run", feature, process.version, version, root);
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	assert.equal(version, manifest.devDependencies["@earendil-works/pi-coding-agent"]);
	await journeys[feature]();
	traffic();
} catch (error) {
	log("fail", error.stack);
	throw error;
} finally {
	rmSync(home, { recursive: true, force: true });
}
log("pass", feature);
console.log(`PASS ${feature}`);

function runCli(...flags) {
	const command = [...args, ...flags];
	const result = spawnSync(process.execPath, command, { cwd: home, env, encoding: "utf8", timeout: 30000 });
	log("cli", process.execPath, command, result.stdout, result.stderr, result.status);
	if (result.error) throw result.error;
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

function traffic(...expected) {
	const lines = readFileSync(network, "utf8").split("\n").filter(Boolean);
	const actual = lines.slice(checked).map(line => JSON.parse(line));
	log("requests", actual);
	assert.deepEqual(actual, expected);
	checked = lines.length;
}

async function session(model, flags, drive) {
	const command = [...args, "--mode", "rpc", "--model", `${provider}/${model}`, ...flags];
	const pi = spawn(process.execPath, command, { cwd: home, env, timeout: 30000, killSignal: "SIGKILL" });
	const closed = once(pi, "close");
	log("launch", pi.pid, process.execPath, command);
	pi.stderr.on("data", data => log("stderr", data.toString()));
	const lines = createInterface({ input: pi.stdout })[Symbol.asyncIterator]();

	async function rpc(type, fields = {}) {
		const command = { type, ...fields };
		log("send", command);
		pi.stdin.write(JSON.stringify(command) + "\n");
		let notice, reply;
		for (;;) {
			const { value, done } = await lines.next();
			assert.ok(!done, "Pi closed before replying");
			const event = JSON.parse(value);
			log("receive", event);
			if (event.method === "notify") notice = event.message;
			if (event.type === "message_end" && event.message.role === "assistant") reply = event.message;
			if (event.type === "agent_settled") {
				assert.equal(reply?.stopReason, "stop", reply?.errorMessage);
				assert.equal(reply.content[0].text, "offline-ok");
				return reply;
			}
			if (event.type !== "response") continue;
			assert.equal(event.command, type);
			assert.ok(event.success, event.error);
			if (type !== "prompt") return event.data;
			if (fields.message.startsWith("/")) {
				assert.equal(event.data.disposition, "handled");
				assert.ok(notice, "Missing command notification");
				return notice;
			}
			assert.equal(event.data.disposition, "started");
		}
	}

	try {
		const { commands } = await rpc("get_commands");
		for (const name of ["copilot-effort", "copilot-reroute"]) {
			const entry = commands.find(c => c.name === name && c.source === "extension");
			assert.equal(entry?.sourceInfo.path, extension, name);
		}
		const state = await rpc("get_state");
		assert.equal(state.model?.provider, provider);
		assert.equal(state.model.id, haiku);
		assert.equal(state.isStreaming, false);
		const { models } = await rpc("get_available_models");
		assert.ok(models.some(m => m.provider === provider && m.id === state.model.id));
		await drive({ rpc, state, models, prompt: message => rpc("prompt", { message }) });
	} finally {
		pi.stdin.end();
		const [code, signal] = await closed;
		log("exit", pi.pid, code, signal);
		assert.equal(code, 0, signal ?? "Pi failed");
	}
}

function markers(expected) {
	const files = readdirSync(agent).filter(name => name.startsWith("copilot-")).sort();
	const actual = files.map(name => [name, statSync(join(agent, name)).size]);
	log("markers", actual);
	assert.deepEqual(actual, expected.map(name => [name, 0]));
}

async function doctor() {
	await session(haiku, [], async ({ prompt }) => {
		assert.match(await prompt("/copilot-effort status"), /automatic effort off\. Global default off/);
		markers([]);
	});
}

async function models() {
	const expected = [haiku, `${haiku}-long`, "fusion", "fusion-high", "fusion-high-long", "fusion-long", `${luna}-ws`];
	const rows = runCli("--list-models", provider).split("\n").map(line => line.trim().split(/\s+/));
	assert.deepEqual(rows.filter(([name]) => name === provider).map(([, id]) => id).sort(), expected);
	await session("haiku-5.5", [], async ({ rpc, models, state }) => {
		assert.equal(state.model.contextWindow, 100000);
		assert.deepEqual(models.filter(m => m.provider === provider).map(m => m.id).sort(), expected);
		assert.deepEqual((await rpc("get_available_thinking_levels")).levels, levels);
		for (const [modelId, window] of [[`${haiku}-long`, 175000], [`${luna}-ws`, 272000]]) {
			await rpc("set_model", { provider, modelId });
			const { model } = await rpc("get_state");
			assert.equal(model.id, modelId);
			assert.equal(model.contextWindow, window);
		}
	});
}

async function effort() {
	await session(haiku, ["--thinking", "high"], async ({ rpc, prompt }) => {
		assert.match(await prompt("/copilot-effort"), /automatic effort off/);
		assert.match(await prompt("/copilot-effort auto"), /automatic effort on/);
		traffic();
		assert.equal((await prompt("Rename a local variable")).thinkingLevel, "low");
		traffic(["/v1/decisions", "gpt-6-luna-decisions"], ["/chat/completions", haiku, "low"]);
		assert.equal((await rpc("get_state")).thinkingLevel, "high");
		assert.match(await prompt("/copilot-effort off"), /off for this session/);
		traffic();
		assert.equal((await prompt("Use my manual level")).thinkingLevel, "high");
		traffic(["/chat/completions", haiku, "high"]);
		markers([]);
	});
	writeFileSync(join(agent, "copilot-effort-routes.json"), JSON.stringify({ routes: [
		{ when: "Plan a migration across services", effort: "xhigh" },
		{ when: "Prove an algorithm correct", effort: "max" },
	] }));
	const decision = ["/v1/decisions", "gpt-6-luna-decisions", ["max", "none", "xhigh"]];
	await session(haiku, [], async ({ prompt, rpc, state }) => {
		const status = await prompt("/copilot-effort status");
		assert.match(status, /automatic effort off/);
		assert.match(status, /Effort routes: 2 \(xhigh, max\)/);
		assert.match(await prompt("/copilot-effort auto --global"), /automatic effort on/);
		assert.equal((await prompt("Plan a database migration")).thinkingLevel, "xhigh");
		traffic(decision, ["/chat/completions", haiku, "xhigh"]);
		assert.equal((await rpc("get_state")).thinkingLevel, state.thinkingLevel);
	});
	await session(haiku, [], async ({ prompt, rpc }) => {
		for (const modelId of ["fusion", "fusion-long"]) {
			await rpc("set_model", { provider, modelId });
			assert.equal((await prompt("Prove this sort is stable")).thinkingLevel, "max");
			traffic(["/auto", "balance", true], decision, ["/chat/completions", haiku, "max"]);
		}
	});
}

async function defaults() {
	const on = ["/copilot-effort auto --global", "/copilot-effort context on --global", "/copilot-effort early on --global"];
	const flags = ["copilot-auto-effort", "copilot-effort-context", "copilot-fusion-early"];
	await session(haiku, [], async ({ prompt }) => {
		for (const command of on) await prompt(command);
		markers(flags);
	});
	await session(haiku, [], async ({ prompt }) => {
		assert.deepEqual((await prompt("/copilot-effort status")).split("\n"), [
			"Copilot automatic effort on. Global default on.",
			"Context on. Global default on.",
			"Early Fusion checks on. Global default on.",
		]);
		for (const option of ["off", "context off", "early off"]) await prompt(`/copilot-effort ${option} --global`);
		markers([]);
	});
	await session(haiku, flags.map(name => `--${name}`), async ({ prompt }) => {
		assert.deepEqual((await prompt("/copilot-effort status")).split("\n"), [
			"Copilot automatic effort on. Global default off.",
			"Context on via --copilot-effort-context. Global default off.",
			"Early Fusion checks on via --copilot-fusion-early. Global default off.",
		]);
		markers([]);
	});
}

async function fusion() {
	await session(haiku, [], async ({ rpc, prompt }) => {
		assert.match(await prompt("/copilot-reroute"), /Select a Copilot Fusion model first/);
		traffic();
		const chat = ["/chat/completions", haiku, "medium"];
		for (const [modelId, tier, target, window] of [
			["fusion", "balance", haiku, 100000],
			["fusion-long", "balance", `${haiku}-long`, 175000],
			["fusion-high", "intelligence", haiku, 100000],
			["fusion-high-long", "intelligence", `${haiku}-long`, 175000],
		]) {
			const route = ["/auto", tier, true];
			await rpc("set_model", { provider, modelId });
			assert.equal((await prompt("Start a task")).model, target);
			assert.equal((await rpc("get_session_stats")).contextUsage.contextWindow, window);
			traffic(route, chat);
			assert.equal((await prompt("Explain the same task")).model, target);
			traffic(chat);
			for (let i = 0; i < 2; i++) {
				assert.match(await prompt("/copilot-reroute"), /choose again on the next user request/);
				traffic();
			}
			assert.equal((await prompt("Change the task")).model, target);
			traffic(route, chat);
		}
	});
}
