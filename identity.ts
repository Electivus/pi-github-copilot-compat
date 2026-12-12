// How this provider presents itself to Copilot. Every request to Copilot (the token mint, catalog, /auto, Chat
// Completions and the WebSocket handshake) carries these headers.

import type { ProviderHeaders, TranscriptContext } from "@earendil-works/pi-ai";

// The values Pi 1.9.1 sends for its built-in github-copilot provider, which Copilot accepts today. An organization
// that turns Copilot CLI off still lets `vscode-chat` through (measured 2026-12-11 on a Copilot Business account).
export const COPILOT_HEADERS = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
} as const satisfies ProviderHeaders;

// The per-request headers that Pi's adapters add only for its built-in github-copilot provider.
export function dynamicHeaders(context: TranscriptContext): ProviderHeaders {
	const last = context.messages.at(-1);
	return {
		"X-Initiator": last && last.role !== "user" ? "agent" : "user",
		"Openai-Intent": "conversation-edits",
		...(hasImages(context.messages) ? { "Copilot-Vision-Request": "true" } : {}),
	};
}

export function hasImages(messages: readonly TranscriptContext["messages"][number][]): boolean {
	return messages.some(
		(message) =>
			(message.role === "user" || message.role === "toolResult") &&
			Array.isArray(message.content) &&
			message.content.some((item) => item.type === "image"),
	);
}
