# pi-github-copilot-compat

A [Pi](https://github.com/earendil-works/pi) extension that registers the provider `github-copilot-compat`. It reaches GitHub Copilot models over two transports that Pi's built-in `github-copilot` provider does not use:

- **Chat Completions**: each model that the Copilot catalog lists for `/chat/completions` and not for `/responses`, such as Claude and Gemini.
- **Responses over WebSocket**: for each model that speaks the Responses API, a model with the suffix `-ws`. It uses the WebSocket only and never falls back to HTTP.

It exists for networks where the built-in provider's transports are blocked or disabled and these two still work.

This is an independent project. It is not affiliated with, endorsed by, or supported by GitHub or the Pi maintainers. It calls the same Copilot endpoints the built-in provider calls, with your own Copilot subscription, and your use of Copilot stays under GitHub's terms.

## Install

Requires Pi 1.7.0 or newer.

```bash
pi install git:github.com/Electivus/pi-github-copilot-compat
```

To try it from a clone without installing:

```bash
pi -e ./index.ts
```

Then, inside Pi:

```
/login github-copilot-compat
```

The extension implements Pi's GitHub Copilot OAuth flow in `auth.ts`. It uses the same GitHub device flow and model-policy setup as Pi 1.9.1. Older credentials keep working under this provider's name, separate from the built-in provider. The offline login tests use made-up responses.

## How it works

On login and token renewal, the extension requests `/meta` with API version `2026-09-21`. It uses `models.data` for both the account's picker and the routes, limits and prices. If `/meta` returns HTTP 404 or a JSON object without a model list, it requests `/models` with the same version. An empty list is a valid result. Only login attempts to enable unconfigured models. When a policy request fails, that login leaves the model out.

The credential stores the eligible IDs and these catalog fields.

- which models advertise `/chat/completions` and not `/responses`;
- which models advertise `ws:/responses`;
- whether Copilot offers `gpt-6-luna-decisions` for [automatic effort](#automatic-reasoning-effort). It stays out of the chat picker.
- which `reasoning_effort` values each Chat Completions model accepts;
- each model's context sizes, as [Context size](#context-size) describes;
- each model's output limit, as [Output limit and prices](#output-limit-and-prices) describes;
- each model's prices, as the same section describes;
- each model's name, vendor, image support and `reasoning_effort` values, for [models Pi does not know yet](#models-pi-does-not-know-yet).

The extension filters the picker itself because Pi applies its own model filter only to built-in providers. A disabled policy or lack of tool support rules out the model, even when another row for its ID would allow it. The virtual Fusion entries use Pi's own login check.

The offline tests in `test.ts` cover failed discovery. HTTP 401 or 403 clears the saved catalog. On a timeout, network error, unreadable response, HTTP 429 or server error, renewal can keep the previous picker and routes together for the same API origin. They can be stale until the next successful renewal. A new origin or a login without a readable catalog starts with empty lists. Renewal retries a rate-limited request once if the wait is at most five seconds.

On December 11, 2026, with Copilot Business and Pi 1.9.1, one in-memory renewal requested `/meta` once and made no `/models` request. Of the 48 IDs returned, 25 passed the account filter and 23 had supported routes. Pi listed 40 entries including variants. One Chat Completions request to Claude Haiku 5.5 and one WebSocket request to GPT-6 Luna completed with that renewed credential.

A model that advertises `/responses` has no Chat Completions entry in the picker. The picker offers the model's `-ws` entry when the model also advertises `ws:/responses`, and leaves the model out when it does not. VS Code calls such a model on the Responses API and never on Chat Completions, and Copilot can refuse a Chat Completions request to a model that advertises both. `mai-code-2` and `mai-code-2-flash` advertise `/chat/completions` and `/responses`. Measured on a Copilot Business account on December 4, 2026:

| Request to either model | Answer |
| --- | --- |
| `POST /chat/completions` | HTTP 400 `no_available_model_endpoints` |
| `response.create` over the WebSocket | an `error` frame, then close code 1011 |
| `POST /responses` over HTTP | HTTP 200 |

This provider does not use `/responses` over HTTP, so it cannot reach those two models ([#11](https://github.com/Electivus/pi-github-copilot-compat/issues/11)). No other model in that account's catalog advertised both `/chat/completions` and `/responses`.

That filter applies to the picker. A direct model lookup or a local `models.json` override goes around it, so it is not a security boundary.

### Reasoning effort

A Claude model on Chat Completions takes a top-level `reasoning_effort`, and Copilot rejects a value outside the levels it declares for that model with a 400. The extension therefore:

- lists thinking levels in the model picker only for models whose catalog entry declares them;
- sends the level you pick as `reasoning_effort`;
- sends no `reasoning_effort` when the level is not declared, or when the model declares none. The level is dropped, not rounded to the nearest declared one.

A running session can still show a level the model does not declare, because Pi resolves a session's model from the built-in catalog. The request is corrected either way.

This applies to the models the extension converts to Chat Completions, such as Claude. A model the Copilot catalog already serves on Chat Completions, such as Gemini, keeps the thinking levels of Pi's built-in catalog.

A credential created before version 0.2.0 has no levels stored. They appear after the next token refresh, or after signing in again.

Copilot does not return the reasoning text for every model, so Pi may show no thinking block even though the model reasoned and the tokens were counted.

Copilot can send a `reasoning_opaque` value with a reply. Later requests send that value back with the reply.

### Automatic reasoning effort

Automatic effort is **off by default**. Select a model from `github-copilot-compat` and run `/copilot-effort auto` while Pi is idle. This enables automatic effort for the selected model in this session. You can also enable it for the initial model when starting Pi.

```bash
pi --model github-copilot-compat/gpt-6-luna-ws --copilot-auto-effort
```

Run `/copilot-effort auto --global` once to use automatic effort across sessions. The extension creates an empty `copilot-auto-effort` file in your Pi agent directory. Pi applies this preference when you start, resume, fork, or reload a session and when you switch to another eligible model, including all [Fusion models](#copilot-fusion). Use `/copilot-effort status` to check both the current model and the global default.

Changing the thinking level manually or running `/copilot-effort off` pauses automatic effort for the current session. Run `/copilot-effort auto` to turn it back on or `/copilot-effort off --global` to clear the saved default. An explicit `--thinking` or `--model …:level` takes precedence at startup and on reload. A per-model level saved in `/thinking` or specified in the model scope also takes precedence. On a direct model the extension restores the session level when the agent settles. Each assistant message records the level Pi used.

Pi extensions such as pstack can check whether a child can inherit automatic effort. Emit `github-copilot-compat:query-auto-effort` on `pi.events` with `{ sessionId, modelId, reply }`. Use the parent session ID and the child's model ID without the provider prefix. The extension calls `reply(true)` synchronously only when the parent has opted in and the child model is eligible. The query sends no prompt. When there is no explicit effort, the launcher can then pass `--copilot-auto-effort` without `--thinking` so the child classifies its own task. Treat a missing reply as disabled.

**What leaves Pi.** For each eligible user request the extension sends up to 4,000 UTF-16 code units of the current user text to Copilot's `gpt-6-luna-decisions`. By default it sends no earlier messages. It excludes system prompts, separate image parts and tool results from the classifier input. The extra request can add latency and may cost credits. The extension only adds costs Copilot reports for assistant replies to the session total.

You can save two independent options. Both start off. Neither enables automatic effort.

| Option | Save for this and future sessions | Clear the default | Enable for one invocation |
| --- | --- | --- | --- |
| Send up to four earlier user requests to Copilot Decisions | `/copilot-effort context on --global` | `/copilot-effort context off --global` | `--copilot-effort-context` |
| Allow [early Fusion checks](#when-fusion-checks-the-model-again), which can send an extra routing request and may cost credits | `/copilot-effort early on --global` | `/copilot-effort early off --global` | `--copilot-fusion-early` |

The extension saves each option as an empty file in your agent directory: `copilot-effort-context` or `copilot-fusion-early`. A change applies immediately to this session. Other sessions read it when they start or reload. Clearing a default leaves an explicit command-line flag in effect. Run `/copilot-effort status` to compare current and saved values, even when automatic effort is off.

With context on, Copilot Decisions receives earlier requests from the active conversation. For example, “implement that now” can refer to the design you just requested. Current text gets priority within the shared 4,000-unit budget. Earlier requests use the space left, newest first. This option does not change Fusion's separate routing window.

For both effort and Fusion routing, the extension uses the question following a Pi skill block when present. Pi expands prompt templates without marking the arguments. If the text exceeds the limit and contains whitespace, the extension keeps the beginning and end with an ellipsis between them. This keeps a trailing question but can omit instructions in the middle. The chat model still receives the full prompt.

The extension asks Copilot Decisions to score the work, not the length of the message. [effort.ts](effort.ts) uses the same three criteria as [VS Code's model router](https://github.com/microsoft/vscode/blob/95eb928f220c6d1a7cec3ebb0d1a942f67ec1597/src/vs/platform/agentHost/node/copilot/copilotModelRouterPicker.ts#L64-L67) for `low` through `high`:

| Score | Effort | Criterion sent to Decisions |
| --- | --- | --- |
| 0 | `low` | Low: a trivial lookup, mechanical edit, or simple explanation. |
| 1 | `medium` | Medium: a well-specified, multi-step task in a familiar area. |
| 2 | `high` | High: complex reasoning or difficult coding; ambiguous, multi-file, or earlier attempts failed. |

The extension picks the nearest of these three levels that both Pi and the account support. A score less than 0.75 away from the previous automatic level on that model keeps that level. For example, a score of 0.74 keeps `low` and 0.75 moves it to `medium` if supported. You can select `xhigh` and `max` manually or [save effort routes](#save-effort-routes) for specific tasks. Tools, retries and short confirmations such as “continue” do not trigger another classification.

If a decision fails or takes more than five seconds, the extension falls back to the last valid level on that model or the session level. With routes configured, the fallback stays within the supported ordinary levels. A short confirmation such as “continue” can keep `max` for the same task. A failed classification for a new task cannot carry it over.

The footer shows the automatic level. On a new decision, `low → high` means the level changed and `high (kept)` means the new decision kept it. A failed classification shows `(fallback)`.

While automatic effort is active, the extension raises effort by one available level after two consecutive rounds in which every tool failed, or after six tool rounds since the last decision or increase. Each assistant reply with tool results counts as one round. A successful result breaks the failure streak. These thresholds are extension choices. The next request uses the higher level on the same model, up to `high`. A retry keeps the effort of the failed request. With effort routes configured, a Fusion retry uses a supported ordinary level if the model drops the previous level. If neither is available, the extension asks you to select a level manually instead of switching to a different premium level. A new user request starts fresh counters. Manual levels take precedence.

The account catalog must list the classifier at `/v1/decisions`. The model needs at least two supported ordinary levels. With routes configured, one ordinary level and either `xhigh` or `max` also qualify. Older logins pick up the new catalog field at the next successful renewal or login. Both Chat Completions and WebSocket models qualify. On all Fusion models, the extension checks the model chosen by Copilot before deciding its effort. Automatic effort leaves model selection to the existing router.

**Changing effort can cost a cache hit.** On December 12, 2026, with Copilot Business, Pi 1.10.0 and short cache retention, I ran one synthetic conversation per entry. At the first automatic switch from `low` to `high`, Pi reported 6,669 cached input tokens on `gpt-6-luna-ws`, 6,715 on `claude-haiku-5.5` and zero on `gpt-5.6-luna-ws`. The preceding `low` turn on `gpt-5.6-luna-ws` had read 6,651 tokens. All three replies completed. The option works even when a change loses cached input.

#### Save effort routes

To use a different effort for a kind of task, create `copilot-effort-routes.json` in your Pi agent directory. The default path is `~/.pi/agent/copilot-effort-routes.json`. The extension does not read routes from the project. To enable automatic effort across sessions, run `/copilot-effort auto --global`. The file alone does not enable it.

This example adds only `max` and `xhigh`. If neither rule matches, the default criteria for `low`, `medium`, and `high` still apply. The extension asks Decisions to use the first matching rule, so the more specific `max` rule comes first.

```json
{
	"routes": [
		{
			"when": "A correctness proof for a new algorithm, or an exhaustive analysis of data loss across failure and recovery paths.",
			"effort": "max"
		},
		{
			"when": "A design with conflicting constraints across systems, or a failure that persists after several different fixes.",
			"effort": "xhigh"
		}
	]
}
```

With automatic effort on, the extension sends **all route text** as instructions to Copilot Decisions alongside each score question. Keep secrets out of the file. The rules do not go to chat or Fusion's `/auto` endpoint. They do not select a model.

The choice and score share one request. A match overrides the score. If the model lacks that level, the extension uses the highest supported ordinary level below it, or the lowest ordinary level available. Only an explicit match can select `xhigh` or `max` on a new decision.

Use a regular UTF-8 JSON file of at most 16 KiB, not a symlink. Include only `routes`, with up to 16 entries. Each entry takes exactly two fields. Use a nonblank `when` of at most 512 UTF-16 code units after trimming and an `effort` of `low`, `medium`, `high`, `xhigh` or `max`. Several rules can name the same effort.

Restart Pi or run `/reload` after you edit or remove the file. Run `/copilot-effort status` to check the number of loaded routes and their effort levels. If the file is invalid, the extension warns you and ignores all routes. An empty `routes` array or a missing file restores ordinary scoring.

### Thinking level on WebSocket models

A `-ws` model of the GPT-6 family sends the thinking level as `configuration_update` items in the request's input. Its `reasoning.effort` stays the same in every request, because Copilot drops the whole prompt cache when `reasoning.effort` changes. Pi's built-in catalog decides which models work this way. The other `-ws` models send the level in `reasoning.effort`.

Measured over the WebSocket on `gpt-6-luna-ws` in December 2026, one run each:

| Check | Level in `configuration_update` items | Level in `reasoning.effort` |
| --- | --- | --- |
| Output tokens for one prompt at `low` | 801 | 1,149 |
| Output tokens for the same prompt at `xhigh` | 35,599 | 36,686 |
| Cache read after a change from `high` to `low`, on a 43,000-token prompt | 42,919 tokens | 0 tokens |

### Errors and timeouts on WebSocket models

When Copilot answers a `-ws` request with an `error` frame, the error Pi sees has the frame's status, its `error.code` (or `error.type`) and its `error.message`, each cut to a fixed length. No other field of the frame reaches the error. Pi reads that text to decide what to do: a context overflow such as `context_length_exceeded` starts a compaction, and a 429 rate limit is retried. Shown offline against Pi 1.9.1 on December 11, 2026 by the test `a WebSocket error frame reaches Pi with the code and message that decide compaction or retry`, with made-up frames in the shape of OpenAI's Responses WebSocket; not checked against an error from a live account.

A `-ws` request fails when the socket sends no frame for the time in Pi's `timeoutMs`, which Pi sets from its HTTP idle timeout (five minutes by default; disabled sets no limit). The limit runs from the request to the first frame and again after each frame, so a long answer that keeps streaming is not cut. Pi retries that error. The handshake keeps its own limit, Pi's `websocketConnectTimeoutMs`. Shown offline on December 11, 2026 by the tests in `websocket.test.ts` and by the test above.

### Connection reuse on WebSocket models

Within a Pi session, a `-ws` model keeps its WebSocket open between requests, as Pi's own Codex WebSocket does. The code in `websocket.ts` shows these rules:

- A request that continues the previous one sends only the items added since, with the previous response's ID as `previous_response_id`, on the same socket. It continues the previous request when its input starts with that request's input followed by the previous response's output as Pi sends it back, and nothing else in the request changed besides `max_output_tokens` and the initiator. Any other request sends its whole input.
- If Copilot answers a continued request with an error before any output, the extension sends the whole input again on a new socket, and that session sends whole inputs from then on. An error with status 401, 403 or 429, or whose code or message names a rate limit, a quota or the context length, reaches Pi as it is, since the whole input would fail the same way.
- The image trimming in [Images](#images) still sizes the whole transcript, not the part a continued request sends. It can leave out seen images while the continued requests are still small; the request after a trim no longer continues the previous one and sends its whole, trimmed input once.
- When the model ID sent to Copilot changes, the next request opens a new socket and sends the whole input. Switching back opens another new socket.
- A new socket opens when the handshake headers change, such as after a token refresh or for a Fusion session token, after a failed or aborted request, and for a request sent while another one of the session is still streaming. That one closes when it ends.
- An idle socket closes after 5 minutes, a socket older than 45 minutes takes no new request, and Pi closes a session's socket when the session ends.

A request without a session ID opens a socket and closes it after the response, as before. Offline tests with a made-up socket (`websocket.test.ts`, and `a session's next request on a WebSocket model sends only the new items on the same socket` in `test.ts`, against Pi 1.9.1) check these rules. Measured on a Copilot Business account (token-based billing, unlimited premium requests) on December 11, 2026, with Pi 1.9.0 and `gpt-5.3-codex-ws`, one run of `scripts/ws-continuation-probe.ts`:

| Turn | Initiator | Sent | Whole request | Answer |
| --- | --- | --- | --- | --- |
| Asks for a tool call | user | whole input, 705 bytes | 678 bytes | the tool call |
| Tool result | agent | 1 item with `previous_response_id`, 1,131 bytes | 8,985 bytes | the code from the tool result |
| Next question | user | 1 item with `previous_response_id`, 1,150 bytes | 9,299 bytes | the name and code from both earlier turns |

All three ran on one socket, with `store: false`. A `previous_response_id` that does not exist got an `error` frame with code `invalid_request_body` and the message `Previous response with id '…' not found.`, which the extension treats as a refused continuation. That account's `credits_used` did not change during the run, so the run does not show how Copilot bills the initiator of a request on a reused socket.

### Context size

Every model defaults to the context size that Copilot's own catalog recommends for it, such as 200,000 tokens on Claude Opus 5.5 and 100,000 on Claude Haiku 5.5. The extension reads it from the first price tier's prompt limit in the catalog, at login and at each refresh.

When the catalog recommends a size below the whole window, the extension lists two entries, as VS Code's context size picker does:

- the plain model, whose context window is the recommended size;
- the same model with the suffix `-long`, whose context window is the whole prompt budget, computed as VS Code computes it. A WebSocket model's long entry ends in `-ws-long`.

A model whose catalog recommends no smaller size has a single entry with the whole prompt budget.

The whole prompt budget leaves room for the reply inside the model's context window, so it is smaller than the window. On Claude Opus 5.5 the window is 1,000,000 tokens and the `-long` entry has 872,000.

VS Code selects the whole window by default when the long context costs the same per token. This extension selects the smaller size anyway. A smaller window makes Pi compact earlier, so each request sends fewer tokens and costs less.

Since 0.11.0 each direct model's `-long` entry has rank 1, which Pi 1.9.0 and newer read. A fuzzy `--model` pattern that matches both entries, such as `--model github-copilot-compat/opus-5.5`, then picks the plain one, and `/model` search lists the `-long` entry below it. Before, Pi picked the `-long` entry, whose ID sorts last. The offline test `a fuzzy model pattern picks a model's default size over its -long entry` in `test.ts` checks this against Pi 1.9.1. An exact ID such as `claude-opus-5.5-long` still selects the long entry.

Some models also bill a request above the first tier at a higher rate, for the whole request. On Claude Haiku 5.5 that limit is 100,000 tokens and every rate is five times higher. The plain entry keeps Pi under that limit.

A credential from a version before 0.5.0 has no catalog sizes. It keeps the earlier rule, which takes the limit from the price tiers in Pi's built-in catalog, until its next refresh or login. A session that was already open keeps its window until Pi starts again.

### Output limit and prices

Each entry's output limit and prices come from Copilot's catalog for your account, read at login and at each refresh, as the context sizes do:

- The output limit is the model's `capabilities.limits.max_output_tokens`. On an entry whose context window is smaller, the output limit is the context window.
- The prices come from `billing.token_prices`. Pi computes each reply's cost from them.

The catalog lists each price in credits per `batch_size` tokens, and a credit is USD 0.01. The extension converts the prices to USD per million tokens, as Pi lists them. A free model lists a `batch_size` of 0 and every price at 0.

When the catalog's `long_context` tier has other prices than its `default` tier, a request whose input is above the default tier's prompt limit costs the `long_context` prices, for the whole request. On Claude Haiku 5.5 that limit is 100,000 tokens. When the two tiers have the same prices, as on Claude Opus 5.5, the model has one price.

A model can carry a promotion in `billing.promo`, with a `discount_percent` and an `ends_at` date. If the promotion is running at the refresh, the extension takes the discount off every price. It stays applied until the next refresh. MAI Code 2 and MAI Code 2 Flash had a 50% promotion in December 2026, and Pi's built-in prices for them equal the discounted ones. That Copilot bills the discounted price until `ends_at` is inferred from that match, not measured.

Some catalog prices omit fractional credits. On `gpt-6-luna`, the cache write price is 12 credits on the default tier and 25 on the long-context tier, where every other long-context price is twice the default one. Pi's built-in price is USD 0.125 per million, which is 12.5 credits. So when Pi's built-in price, counted in credits per `batch_size` tokens, rounds down to the catalog's number, the extension keeps Pi's price. The comparison uses the listed number before a promotion's discount, and the discount then applies to Pi's price. With a `batch_size` of 2,000,000, USD 0.125 per million is 25 credits, so a listed 23 gives the catalog's USD 0.115. Every other price is the catalog's. The extension makes the comparison at login and at each refresh, against the built-in catalog of the Pi that runs it, and stores the result with the credential. That Pi's price is the exact one is inferred from the doubled tiers, not measured.

On Chat Completions, Pi reads only `usage`. Copilot can list cache writes in `copilot_usage.token_details` that Pi counts as regular input ([#28](https://github.com/Electivus/pi-github-copilot-compat/issues/28), [#56](https://github.com/Electivus/pi-github-copilot-compat/issues/56)). The extension reads that list from the last chunk with a top-level `usage`. Pi prices five-minute writes (`cache_write`) at the cache write rate and one-hour writes (`cache_write_1h`) at twice the input rate. The extension does not read the catalog's `cache_write_1h_price`.

The extension assumes that `usage.prompt_tokens_details.cache_write_tokens` can include writes of either duration. It adds up both kinds and moves only the missing writes from input to cache writes. The token total stays the same. If the list has no write rows, any write count is invalid, or the missing writes exceed the input count, Pi keeps its original estimate.

The offline test `Chat Completions prices each five-minute and one-hour cache write in copilot_usage once` in `test.ts` checks Pi 1.9.1's estimate with synthetic replies. It does not verify what Copilot bills.

Measured on a Copilot Business account in December 2026, against Pi 1.7.0's built-in catalog:

| Model | Built-in | Catalog |
| --- | --- | --- |
| `claude-sonnet-5` output limit | 128,000 | 64,000 |
| `gemini-3.8-flash` output limit | 64,000 | 65,536 |
| `gemini-4-carbon` output limit | 65,536 | 64,000 |
| `gemini-4-argon` and `gemini-4-carbon` input, output, and cache read, USD per million | 2, 10, 0.1 | 4, 20, 0.2 |
| `mai-code-1.1-flash` cache write, USD per million | 0 | 0.25 |

When nothing else sets it, Pi sends the output limit as a Chat Completions request's `max_tokens`, and as `max_output_tokens` on the WebSocket. Copilot answered HTTP 200 to two Chat Completions requests on `claude-sonnet-5` with `max_tokens: 128000`, so the built-in limit above the catalog's did not fail a request there.

A credential from 0.9.1 or earlier has no output limits or prices from the catalog. It keeps Pi's built-in values until its next refresh or login.

### Prompt cache

Copilot caches a Claude prompt by itself for five minutes, on Chat Completions as on the Messages API. A session that pauses longer, for example while subagents work, pays to write the whole context again.

With long cache retention (`PI_CACHE_RETENTION=long`), the extension marks the system prompt and the last message of each Claude request with `copilot_cache_control: { "type": "ephemeral", "ttl": "1h" }`. Copilot then keeps the prefix up to each mark for one hour.

Measured on a Copilot Business account in November 2026:

| Cache write | Price against the input price |
| --- | --- |
| Five minutes (default) | 1.25x |
| One hour | 2x |

So long retention costs more per write and pays off when a session has pauses over five minutes. `ttl` is not documented for Chat Completions; Copilot accepted and billed it when measured, and that can change.

Converted Claude models also declare these two lifetimes, which makes them eligible for Pi's cache warming under any retention. Pi's `cacheWarming` setting is `"idle"` by default, so warming is on unless you turn it off. Each warm repeats the last request with a one-token output cap; when measured, that request read the whole prompt from the cache, so it is billed at the cache-read price plus one output token.

### Cache warming

Pi warms a prompt cache only on a model that declares how long the cache lasts. Pi's built-in catalog declares no lifetime for Copilot's GPT models, so this extension declares one on every `-ws` entry:

| Entry | Short retention (default) | Long retention |
| --- | --- | --- |
| Claude on Chat Completions | 5 minutes | 1 hour |
| `-ws` (Responses over WebSocket) | 30 minutes | none |
| Gemini and other models Copilot serves on Chat Completions | none | none |

The 30 minutes on `-ws` entries come from measurements on a Copilot Business account on December 11, 2026, on `gpt-6-luna-ws` with short retention. Pi sends the next warm at 90% of the lifetime, at 27 minutes, so if Copilot dropped the entry sooner, a warm would write the prompt again at the cache write price instead of reading it. Up to 0.16.0 the extension declared 5 minutes, the low end of [OpenAI's prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching), and Pi warmed every 4.5 minutes.

Each run sent a 31,500-token prompt, then the same prompt again on a new WebSocket with the same session ID and no `previous_response_id`, as a warm goes out. One run per interval and sample. The first sample ran through Pi 1.8.0 from 15:33 to 15:43 UTC for the short intervals and through Pi 1.9.1 from 15:49 UTC for the long ones, which stopped after 45 minutes; the second ran through Pi 1.9.1 from 19:42 to 21:12 UTC:

| Second request after | First sample: cache read / write | Second sample: cache read / write |
| --- | --- | --- |
| 15, 270, 330 and 600 s | whole prompt / 0 | not run |
| 15 min | 31,526 / 0 | 31,527 / 0 |
| 20 min | 31,527 / 0 | 31,525 / 0 |
| 30 min | 31,526 / 0 | 31,527 / 0 |
| 45 min | 0 / 31,526 | 0 / 31,528 |
| 60, 75 and 90 min | not run | 0 / whole prompt |

So in both samples the entry lasted at least 30 minutes and was gone at 45. The second sample also checked whether a warm extends the entry. A session that sent a warm with Pi's own options at 27, 54 and 81 minutes read the whole prompt from the cache on each warm and on a normal request at 90 minutes, and each warm returned 5 output tokens. A session without warms wrote the whole prompt again at 90 minutes. Two samples on one model and one account do not show that every `-ws` model or account keeps its entries that long.

With long retention, Pi normally asks the Responses API for `prompt_cache_retention: "24h"`. For `mai-code-2-ws` and `mai-code-2-flash-ws`, the extension tells Pi to omit that field and keep the session's `prompt_cache_key` ([#53](https://github.com/Electivus/pi-github-copilot-compat/issues/53)). The offline tests in `fusion.test.ts` check both direct and Fusion requests with Pi 1.9.1. Copilot's cache lifetime under long retention is unknown, so the `-ws` entries declare no lifetime for it and Pi does not warm them under it.

A warm on a `-ws` entry repeats the last request whole, on a WebSocket of its own that closes after it, with the same `prompt_cache_key` and no `previous_response_id`. It never becomes the session's [continuation](#connection-reuse-on-websocket-models), so the next real request still sends only its new items on the session's socket. Pi raises the warm's one-token output cap to 16, the Responses API's minimum, so a warm can bill up to 16 output tokens. The offline test `a WebSocket model declares a 30-minute cache, and Pi's warm leaves the session's continuation alone` in `test.ts` checks this against Pi 1.9.1 with a fake socket.

Pi decides when to warm, and only when it expects to save at least USD 0.05, by its own estimate. Set `"cacheWarming": "off"` in Pi's global settings to turn warming off.

For Fusion, both Pi and the extension must support the [proposed `ModelRoute.canWarmCache` callback](https://github.com/Electivus/electivus-pi/pull/1). For WebSocket requests, use a build that also passes `canDispatchCacheWarm` so the adapter can check the route again after the handshake. Official Pi 1.10.0 and extension 0.28.2 do not include these changes. With both sides in place, Pi can repeat the physical request without asking Fusion to choose again. The extension stops confirming the route after `/copilot-reroute`, after compaction, or when the token has five minutes or less left. The physical model's cache lifetime and Pi's cost check still apply.

### Allowance and error hints

Copilot reports the account's premium request allowance with each reply: in an `x-quota-snapshot-*` header on Chat Completions, and in `copilot_quota_snapshots` on the WebSocket's `response.completed` frame. VS Code reads both. Each reply also lists what it cost in `copilot_usage.total_nano_aiu`. Usage extensions for Pi look only at the native `github-copilot` provider, so this extension shows both itself, in Pi's footer, while a model of this provider is selected, and updates the line with each reply:

```
Copilot 58.3% of 300 premium requests left · resets 2027-01-01 · 1.52 AIU this session
```

The cost adds up Copilot's `total_nano_aiu` in AIU (10^9 nano AIU). Pi saves one custom entry per reported response in its session file. The entry holds the integer amount and hashes of the session and response identifiers. The extension stores no prompts, reply text or quota snapshots in those entries. Resuming restores the total for the session, including other branches of its tree. A fork with a new session ID starts at zero. Replies from before this feature have no entries to restore, and `--no-session` keeps the total in memory.

A repeated response counts once. If a completed reply lacks a usable charge or response ID, reports conflicting totals, or a session write fails, the footer marks a positive subtotal `(partial)` or says `Copilot session cost unavailable`. A failed write may leave the saved total lower than the one on screen. The line turns to the warning color at 10% of the allowance or less, and clears when you select another provider's model. A reply without a valid snapshot keeps the last allowance.

Measured on December 11, 2026, with Pi 1.10.0 and a Copilot Business account billed by token, resuming after a `claude-haiku-5.5` reply restored `<0.01 AIU this session`. Resuming again after a `gpt-6-luna-ws` reply showed `0.03 AIU this session` for the two recorded charges of 1,680,000 and 24,117,500 nano AIU.

An account without a fixed allowance never moves the first part. Measured on December 11, 2026, on a Copilot Business account billed by token, outside Pi with direct API calls that used the credential Pi 1.9.0 stored on that machine: the WebSocket's `response.completed` frame carried `copilot_quota_snapshots` with `entitlement: "-1"` and `percent_remaining: 100` and a `copilot_usage.total_nano_aiu` of 22225000 for a short reply, and two Chat Completions replies on `gemini-4-neon` carried no `x-quota-snapshot-*` header. On such an account the line reads `Copilot premium requests unlimited · 0.02 AIU this session`, and only the cost moves. The footer itself is checked offline against Pi 1.9.1 by the tests in `quota.test.ts`, with that frame.

When a Chat Completions request fails with HTTP 401, 402, 403 or 429, the error message gets one more line that says what to do, such as signing in again or waiting for the monthly reset. Pi decides whether to retry or compact from the error text, so a test checks that the hint changes neither decision for any status. The WebSocket answers no HTTP status after its handshake, so its errors get no hint.

### Images

Pi resizes an image before it enters the session, until its base64 fits the model's `inputLimits.images.resize.maxBytes`. Each entry starts from Pi's built-in GitHub Copilot model, which in Pi 1.9.1 sets 2000 by 2000 pixels and 4.5 MiB.

When Copilot's catalog for your account lists `capabilities.limits.vision` for a model, read at login and at each refresh as the context sizes are, the extension lowers that limit to `max_prompt_image_size`. The catalog gives that number in bytes and does not say whether it counts the file or its base64, so the extension uses it as the base64 limit, which holds under either reading. A larger number keeps Pi's limit. It also sets `max_prompt_images` as `inputLimits.images.maxPerMessage`. Pi 1.9.1 reads that field into the model but does not act on it yet. A credential from 0.12.1 or earlier keeps Pi's limits until its next refresh or login. The offline tests `a refresh stores the catalog's vision limits for the models it allows` and `Pi resizes images for every variant to the credential's vision limits` in `test.ts` check this against Pi 1.9.1 with a made-up catalog.

Copilot rejects a request body over 5 MiB with HTTP 413. That limit comes from a comment in VS Code's Copilot Chat ("half the CAPI body-size limit (5 MB)") and from a measurement by [pi-ghcp-image-limits](https://github.com/Marvae/pi-ghcp-extensions/tree/main/packages/image-limits) that this repository has not repeated. Pi sends the whole session with each request, and it reads a 413 as a full context: it compacts, keeps the recent messages with their images, and the next request is as large.

So before each request, on Chat Completions and on the WebSocket, the extension counts the UTF-8 bytes of the session's JSON. When the count passes 4.5 MiB, the oldest images that the model has already seen, meaning an assistant message that did not fail or abort follows them, leave the request until the remaining images fit 2.5 MiB, VS Code's budget for tool images, and the count is back under 4.5 MiB. Each one becomes a short note that says the model saw it earlier and, for an image a tool read from a file, which file to read again. The session keeps every image; only the request changes. An image left out once stays out of later requests, and images leave in batches, so the requests between two trims keep the same prefix and the prompt cache. Images the model has not seen are always sent, so a single message with more than 5 MiB of images still fails. The count is of Pi's messages, not of the bytes on the wire, which is why the trim starts with a margin. The tests in `images.test.ts` and the two `… leaves seen images out to stay under Copilot's body limit` tests in `test.ts` check this offline against Pi 1.9.1. Not checked on a live account.

## Copilot Fusion

Pick a Fusion model in `/model` to let Copilot choose which model handles your requests. Choose the routing tier and [context size](#context-size) independently:

| Tier | Recommended context | Long context |
| --- | --- | --- |
| Copilot Fusion (Standard) | `fusion` | `fusion-long` |
| Copilot Fusion (High) | `fusion-high` | `fusion-high-long` |

```bash
pi --model github-copilot-compat/fusion-high-long
```

The extension applies the context size **after** Copilot picks a model. For example, if Copilot picks `gpt-6-luna`, the long option uses `gpt-6-luna-ws-long` when available. If the model has only one size, both options use it. The suffix never goes to Copilot.

All four entries are Pi virtual models. Before each request, Pi asks the extension which model to use. On the first request, the extension sends the last user message to Copilot's `/auto` endpoint. Copilot answers with a model and a session token. Each request runs on the current model's entry in this provider and carries its matching token. Each reply names the routed model, and Pi's footer shows it next to the selection, as in `fusion • high → gpt-6-luna-ws • high`.

Fusion Max is not available.

`/auto` takes a `tier`. The extension sends `balance` for Standard and `intelligence` for High, as VS Code's agent host does for Fusion High when the account has no HydraFusion model, according to its code. On December 11, 2026, with a Business account and `scripts/fusion-probe.ts` (Node 26, Pi 1.9.0), `/auto` with `fusion: true` answered `intelligence` and `fast` with a model and a session token, and answered `efficiency` with HTTP 400 `Fusion cannot be combined with the efficiency tier`. For a prompt it rated as high complexity, `intelligence` picked `claude-opus-5.5`, where `balance` and `fast` picked `gpt-6.1-terra`. For a prompt it rated as medium complexity, `intelligence` and `balance` picked `gpt-6.1-terra`, and `fast` picked `gpt-6-luna`. The invoice listed the request with the `intelligence` token as `Fusion (High): GPT-6.1 Terra`, the one with the `balance` token as `Fusion (Standard): GPT-6.1 Terra`, and the one with the `/models/session` token as `Auto: MAI Code 2 Flash`.

The same day, one request of about 69,000 input tokens with each token, on `gpt-6.1-terra` over the WebSocket, with different random text in each so that no cache was shared, cost about 6.0 AI credits each. Copilot reported every input token of both as a 30-minute cache write, and the catalog's cache write price for that model is 125 credits per million tokens, so both cost about 70% of the list price. On that model, Fusion High cost the same as Fusion Standard. Other models were not measured.

The entry depends on the endpoints Copilot's catalog lists for the routed model:

| Copilot lists | The session runs on |
| --- | --- |
| `ws:/responses` | the model's `-ws` or `-ws-long` entry |
| `/chat/completions` and no `/responses` | the model's Chat Completions entry, such as `claude-sonnet-5.5` or `claude-sonnet-5.5-long` |
| `/chat/completions` and `/responses`, but no `ws:/responses` | nothing: the turn ends with an error |
| neither | nothing: the turn ends with an error |

### Models Pi does not know yet

A model that Copilot's catalog allows for your account and Pi's built-in Copilot catalog does not have still gets entries, built from the catalog: its name, context sizes, output limit, prices and image support, and its `reasoning_effort` values as thinking levels. It needs a name, a context size, an output limit and prices in the catalog; a model without one of them stays out of the picker. A Chat Completions entry from an `Anthropic` vendor declares the same five-minute and one-hour prompt cache as the other Claude entries. Pi's per-model compatibility flags, such as which GPT-6 models send the thinking level as `configuration_update` items, stay at Pi's defaults for these entries, so they send the level in `reasoning.effort`. A login also turns on the policy of such a model when its policy is `unconfigured` and it lists `ws:/responses`, or `/chat/completions` without `/responses`. The tests `a model Copilot's catalog lists and Pi's catalog does not still gets an entry` and `a login turns on the policy of a new model only when this provider can serve it` in `test.ts` check this offline against Pi 1.9.1 with two entries copied from a Business account's `/models` of December 11, 2026 and renamed; no live request ran on such a model.

The catalog's prices are read under either name of the cache price, `cache_price` or `cache_read_price` (API version 2026-09-21).

For Fusion, the extension reads whether a model lists `/responses` from Pi's built-in Copilot catalog, not from the credential. A model that catalog serves over the Responses API has a `-ws` entry in this provider. A model this provider serves over Responses runs on the WebSocket or not at all, so a model that lists both `ws:/responses` and `/chat/completions` runs on its WebSocket entry. MAI Code 2 Flash listed `/chat/completions` and `/responses`, and Copilot answered it on Chat Completions with HTTP 400 `no_available_model_endpoints`, with or without the session token ([#11](https://github.com/Electivus/pi-github-copilot-compat/issues/11)). The third row keeps such a model out of a session. On December 11, 2026, with a Business account and `scripts/fusion-probe.ts`, the catalog listed `/responses` and `ws:/responses` for `mai-code-2-flash`, and a request on its WebSocket with a session token from `/models/session` completed.

The credential holds Copilot's catalog as it was at login or at the last refresh. When it does not allow the routed model, the extension reads the endpoints of the model that `/auto` returns, as VS Code does, with the same table, and the session runs on that entry when the model lists its endpoint and does not declare `tool_calls: false`. A model that neither Pi's built-in catalog nor the credential's catalog has gets no entry, so the turn ends with the error below. On December 11, 2026, with a Business account and `scripts/fusion-probe.ts`, every `selected_model` that `/auto` returned had `supported_endpoints` and `capabilities.supports`, with `tool_calls` and `vision`. Without those fields, nothing changes.

A Chat Completions request that carries the session token also sends `X-GitHub-Api-Version: 2026-09-21`. Without that header, Copilot answers a request with the token with HTTP 400 `Fusion requires API version 2025-07-16 or later`. Every other Chat Completions request sends no `X-GitHub-Api-Version`, as before.

On December 3, 2026, Chat Completions requests on `claude-sonnet-5.5` and `claude-opus-5.5` with the session token cost 70% of the list price, with and without streaming, and the invoice listed them as `Fusion (Standard)`. Copilot picked those Claude models after the GPT models it prefers were disabled in the enterprise model policy. Apart from the first minutes after those models were enabled again, no measurement with every model enabled has returned a Claude pick. Gemini models list only `/chat/completions`, so a Gemini pick runs on Chat Completions too, but no measurement has returned a Gemini pick, and its billing is not measured.

Measured the same day through Pi, with thinking at `high` and tools on: a `fusion` session routed to `claude-sonnet-5.5` completed a tool call and its follow-up request at the Fusion price, and its compaction summary ran on the same model at the list price. A session that a compaction moved from `gpt-5.6-luna-ws` to `claude-sonnet-5.5` continued, with the earlier model's tool call in the request. So did a session that moved from `claude-sonnet-5.5` to `gpt-5.6-luna-ws` when `fusion` was picked again after a model picked by hand.

All Fusion models offer every thinking level. A level saved with `Ctrl+S` in `/thinking` for the exact routed entry takes precedence over the level you pick for Fusion. For example, a request on `gpt-6-luna-ws-long` uses the `modelThinkingLevels` key `github-copilot-compat/gpt-6-luna-ws-long`, not the key for `gpt-6-luna-ws` or the built-in `github-copilot` provider. The extension reads the setting on each request. The level you pick, or the saved one, moves to the next higher level the routed model supports, or to its highest level when none is higher. On a model converted to Chat Completions, such as Claude, the supported levels are the ones Copilot declares for it, as in [Reasoning effort](#reasoning-effort). So when Copilot declares `low` through `max`, `off` and `minimal` become `low`.

Before the first reply, Fusion uses the smallest context window and the smallest output limit among the WebSocket models your credential allows. For each model, the extension uses the entry for the context size you selected, or its only entry if it has just one. Each entry's context window and output limit come from Copilot's catalog for your account when the catalog lists that value, and otherwise from Pi's built-in catalog (see [Context size](#context-size) and [Output limit and prices](#output-limit-and-prices)). A refresh updates these limits even in a session that already has Fusion selected. Pi runs that refresh after a login as well, according to its code. When your credential allows no WebSocket model, Fusion applies the same rule to all WebSocket models in this provider; when no catalog was read since the login, those are Pi's built-in sizes. The original `fusion` limits were checked offline against Pi 1.8.0, and again against Pi 1.9.1, with a made-up catalog, through the context usage of a session before its first reply and through repeated refreshes; it was not measured on a live account. After the first reply, Pi uses the routed model's context window for context usage and compaction.

Pi lists all four Fusion entries for any login of this provider, because a virtual model is available whenever its provider has credentials, according to Pi's documentation. When your credential allows no model that Fusion can run on, a Fusion request ends with an error that says so.

The footer shows the model Fusion picked. On later prompts, `(kept)` means the same model handled both requests. An arrow shows the previous model and the new one.

Run `/copilot-reroute` while Pi is idle to ask Fusion for a fresh selection on your next user request. The command sends no request itself. Repeating it before the next prompt still schedules only one selection. Fusion can pick the same model. If that selection fails, the extension keeps the working route. Normal token renewal still applies.

### When Fusion checks the model again

Both tiers follow a valid, enabled `model_cards` policy from `/auto`. This does not require automatic reasoning effort. The first selection sets the reference scores. Only new user requests advance the counter, including short replies such as “continue”. A tool result, retry or summary does not advance it.

The extension skips `anchor_skip` requests before the first check. After an unchanged check it skips `initial_skip` requests, then multiplies the skip count by `backoff_coefficient` up to `max_skip`. For example, the offline tests use 0, 2, 2 and 32 respectively. Stable scores produce checks on requests 2, 5, 10, 19, 36, 69 and 102 after selection on request 1. A check can include up to `context_window` earlier user messages from the current conversation. The current text gets priority within the same 2,000-code-point limit.

The decision rule is an inference, not a documented service guarantee. The extension takes only increases in the four scores for coding, debugging, reasoning and tool use. It divides each increase by the corresponding `sigma` and compares their Euclidean length to `escalate_threshold`. At or above the threshold, the new model and token take effect on this request and the counter restarts. Otherwise the extension keeps the original model and token, even if the service suggested another model.

If a scheduled check fails or picks an unreachable model, the extension keeps the working route and retries the check on the next user request. Missing, invalid or disabled policy data or scores leave the session on its existing route without scheduled checks. Normal renewal and image handling still apply.

With `/copilot-effort early on --global` or `--copilot-fusion-early`, a request that Fusion would normally skip can trigger a `drift_check`. This option is off by default. It requires both automatic effort and an active `model_cards` policy. Without a matching effort route, the extension checks early when the last automatic level was `low` and the new score is at least 1.75 out of 2. With a match, the requested level must rise by at least two steps, such as `medium` to `xhigh` or `high` to `max`. These cutoffs are local choices, not Copilot rules.

An early check sends the usual routing context to `/auto`. The extension applies the same effort decision to the model that handles the request and checks which levels that model supports. It does not ask Decisions twice or add a second check when one is due. The effort score alone cannot switch models. If the model-card scores do not warrant a switch or the routing request fails, the next scheduled check stays on the original turn. For example, an extra check on request 3 can keep the model and still leave request 5 due.

The session also routes again when Pi compacts it, Pi restarts, the token nears expiry or you switch back to Fusion. A compaction replaces the conversation, so most of the prompt cache is lost anyway, and the session routes again after it, with the last user message in the request that routes. After a manual compaction, and after one Pi makes automatically at the end of a run, before a prompt, or to recover from a context overflow, the next request routes again. When Pi compacts automatically between two requests of an agent run, it has already asked for the next request's model, so that request keeps the session's model and the one after it routes again. When the compaction cut through a turn and kept no message you wrote, which is common in a long agent run, that message is Pi's summary of the conversation. If that routing request fails, or Copilot picks a model this extension cannot reach, the session keeps the model it had and the turn runs on it without an error. The token expires after 24 hours. Five minutes before that, as VS Code does, the next request routes again as on a new session, even after a compaction, so a long request does not outlive its token. A compaction summary or another request that does not route keeps the old token until it expires.

A compaction's summary requests run on the session's routed model, with no routing request. If the session has no routed model yet, they run on the model that answered last. Pi sends them with session IDs of their own, so they carry no session token, and Copilot bills them at the model's list price.

Switching models, even to another Fusion tier or context size, ends the current route. A direct model runs without the Fusion token and is billed as itself. When you select a Fusion entry, the next request routes again. The extension does not store the route in the session file, so a session that Pi resumes after a restart also routes again.

The routing request sends up to 2,000 Unicode code points of user text, and `has_image` when any user message or tool result in the request has an image, since every image in the conversation goes with the request. When a later request brings the first image of a session, the session routes again with `has_image`, as VS Code does, unless the model `/auto` returned says it reads images (`capabilities.supports.vision`). If that routing request fails, or Copilot picks a model this extension cannot reach, the session keeps its model. On initial selection or renewal, a failed routing request ends that request with an error, and the next request routes again. Pi retries some errors on its own: when measured with an HTTP 503 answer to `/auto`, simulated, Pi retried the turn and it then succeeded.

Copilot can pick a model that this extension cannot reach, as `mai-code-2-flash` was ([#11](https://github.com/Electivus/pi-github-copilot-compat/issues/11)). On initial selection or renewal, the turn then ends with an error that names the model Copilot picked, and no request is sent to any model. Pick another model for that turn. The session keeps no routed model, so the next request routes again. Copilot picks `mai-code-2-flash` for many prompts it rates as low complexity, so a session that opens with a short or simple request often ended with this error. In one measurement, with MAI Code 2 Flash disabled in the enterprise model policy, Copilot routed those prompts to `gpt-6-luna` instead, after a few seconds' delay. Now that the catalog lists `ws:/responses` for it (measured on December 11, 2026, above), the table sends such a pick to `mai-code-2-flash-ws`, according to the code; this was not run through Pi. The error remains for any model outside the table, such as `grok-4.7`, which the same catalog listed with `/responses` only.

VS Code's older Auto flow, `POST /models/session` and then `POST /models/session/intent` with a list of `available_models`, does not help here. On the same account and date, `/models/session` offered one model, `mai-code-2-flash`, and returned `discounted_costs` of `0.1` for it, the Auto discount rather than Fusion's, so the extension keeps `/auto`.

Fusion lists no price of its own. Each reply's cost uses the routed model's list price, and `/session` lists the cost of each routed model. Pi's cost figures therefore do not show a Fusion promotion discount. VS Code reads a discount from `discounted_costs` in the `/auto` answer, as a fraction such as `0.1` for 10% off, according to its code. On December 11, 2026, with a Business account and `scripts/fusion-probe.ts`, no `/auto` answer with `fusion: true` had that field; only `intelligence` without `fusion` had it, with `0.1`. So the extension has no Fusion discount to read.

GitHub does not document the `/auto` endpoint, the session token, or any of this behavior. The live measurements in this section date from December 2026. Service behavior can change.

## Development

Requires Node.js 24 or newer.

```bash
npm ci --ignore-scripts
npm run check
npm test
```

The tests use fake credentials and replace `fetch` and `WebSocket`; an unexpected request fails the test.

`node scripts/fusion-probe.ts` checks the [Copilot Fusion](#copilot-fusion) endpoints against a real login. It reads Pi's stored credential for this provider, calls `/models`, `/auto` for each tier, `/models/session` and `/models/session/intent`, and prints a JSON report with every token left out. None of those calls runs a model. With `--bill`, it also sends one short request per session token, which Copilot bills. `--bill-tokens=N` pads each of those requests with about N tokens of random text and sends the `balance` and `intelligence` routes plus the same model without a token, so the invoice shows a price per token.

| File | Contents |
| --- | --- |
| `index.ts` | The provider, the login with catalog discovery, the model filter, the reasoning-effort mapping and the Fusion virtual models |
| `auth.ts` | The login: device flow, token mint, Copilot API endpoint and model-policy setup |
| `identity.ts` | The headers that identify the extension to Copilot, and the per-request headers |
| `websocket.ts` | A `fetch` that sends a Responses request over a WebSocket and returns the frames as server-sent events |
| `fusion.ts` | The Copilot Fusion routing: the `/auto` call and each session's routed model and token |
| `quota.ts` | Reading the allowance from a reply, the footer line, and the hints per HTTP status |
| `images.ts` | Which images to leave out of a request to stay under Copilot's body limit |
| `test.ts`, `auth.test.ts`, `websocket.test.ts`, `fusion.test.ts`, `quota.test.ts`, `images.test.ts` | Their tests |

## Repository settings

`scripts/configure-repository.sh` applies the settings this repository relies on through the GitHub CLI: squash-only merges, rulesets for `main` and `v*` tags, read-only and SHA-pinned Actions, secret scanning with push protection, and Dependabot alerts and fixes. It needs repository admin rights.

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

[MIT](LICENSE)
