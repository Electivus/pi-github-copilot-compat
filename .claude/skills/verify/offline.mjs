#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";

const ledger = process.env.PI_VERIFY_NETWORK;
if (!ledger) throw new Error("Run drive.mjs, not the Copilot fixture by itself.");
const record = (...fields) => appendFileSync(ledger, JSON.stringify(fields) + "\n");

const effortChoices = new Map([
	["Plan a database migration", "xhigh"],
	["Prove this sort is stable", "max"],
]);

function block() {
	record("blocked");
	throw new Error("Unexpected network request");
}

Socket.prototype.connect = block;

// Pi installs its own fetch during CLI startup, before it loads extensions.
export default function offline() {
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (request.method !== "POST" || url.origin !== "https://api.business.githubcopilot.test") block();
		const body = await request.json();
		switch (url.pathname) {
			case "/v1/decisions": {
				const answers = [{ type: "score", name: "effort", score: 0, confidence: 1 }];
				const route = body.questions.find(question => question.name === "route");
				if (route) {
					record(url.pathname, body.model, route.choices.map(({ value }) => value).sort());
					const choice = effortChoices.get(JSON.parse(body.input).request) ?? "none";
					const probabilities = route.choices.map(({ value }) => ({ value, probability: Number(value === choice) }));
					answers.push({ type: "choice", name: "route", choice, probabilities, confidence: 1 });
				} else {
					record(url.pathname, body.model);
				}
				return Response.json({ answers });
			}
			case "/auto":
				record(url.pathname, body.tier, body.fusion);
				return Response.json({
					selected_model: { id: "claude-haiku-5.5" }, session_token: "fixture", expires_at: Date.now() / 1000 + 3600,
				});
			case "/chat/completions": {
				record(url.pathname, body.model, body.reasoning_effort);
				const chunk = { id: "fixture", choices: [{ index: 0, delta: { content: "offline-ok" }, finish_reason: "stop" }] };
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			default:
				block();
		}
	};
}
