# Changelog

## [0.31.0]

### Added

- Select `fusion-long` for Standard or `fusion-high-long` for High to use the routed model's full prompt budget. Tests in `fusion.test.ts` cover both routing tiers and the fallback to the plain entry when no `-long` entry exists.

## [0.30.0]

### Added

- With automatic effort on, you can save rules in `copilot-effort-routes.json` to select `low`, `medium`, `high`, `xhigh` or `max` for specific tasks. The offline Pi sessions in `effort.test.ts` check the Decisions request and the effort sent on direct and Fusion models.

### Changed

- Automatic effort now uses VS Code's criteria for `low`, `medium`, and `high`. The offline test in `effort.test.ts` checks the criteria sent to Decisions and the level used when neither the `max` nor the `xhigh` rule matches.

## [0.29.0]

### Added

- `fusion` and `fusion-high` can opt into Pi's native cache warming on builds with the proposed [virtual route callback](https://github.com/Electivus/electivus-pi/pull/1). Pi 1.10.0 does not support it. Offline tests in `fusion.test.ts` check that the extension stops confirming a replaced route and a route due for renewal. On builds that also pass `canDispatchCacheWarm`, the WebSocket adapter checks again after the handshake, as tested in `websocket.test.ts`.

## [0.28.2]

### Fixed

- The Fusion footer no longer shows the previous model's automatic effort when the new model has a saved level. Pi session tests for `fusion` and `fusion-high` check the footer and the level sent after `/copilot-reroute`.

## [0.28.1]

### Fixed

- `/copilot-effort auto` no longer reports that Copilot Decisions is unavailable on an eligible model immediately after a reload. Pi session tests with simulated responses show that the next prompt uses the chosen level without a saved global default.

## [0.28.0]

### Added

- Save automatic effort options across Pi sessions with `/copilot-effort context on --global` or `/copilot-effort early on --global`. Use `off` instead of `on` to clear either default. `/copilot-effort status` shows both current and saved values. Offline Pi tests check which earlier requests reach Decisions and when Fusion checks a route early.

## [0.27.0]

### Added

- `--copilot-fusion-early` lets a rise from `low` to a score of at least 1.75 trigger an early Fusion check. Pi session tests with simulated services show that both tiers reuse one automatic effort decision and leave model changes to the routing policy.

## [0.26.0]

### Added

- Pi’s footer shows model and effort changes. `/copilot-reroute` schedules one fresh Fusion selection on the next prompt. Pi session tests check the status, call count and fallback on failure.

## [0.25.0]

### Added

- Automatic effort can rise one supported step during long or failing tool runs. Pi session tests cover the outgoing effort, retries and manual changes.

## [0.24.0]

### Added

- Use `--copilot-effort-context` to include up to four previous user requests in automatic effort decisions. Offline Pi session tests cover direct and Fusion models, queued requests and retries.

## [0.23.0]

### Added

- Fusion can check for harder work on later user turns when Copilot supplies a model-card policy and scores. Offline tests cover both tiers, the check schedule and retaining the session token below the threshold.

## [0.22.1]

### Fixed

- Fusion routing and automatic effort keep the question after a long Pi skill or at the end of a long template. A Pi session test checks both requests and the unchanged chat prompt.

## [0.22.0]

### Added

- Save automatic Copilot effort with `/copilot-effort auto --global` so it follows eligible models across Pi sessions and model switches, including Fusion and Fusion High. Pi session tests cover the saved default, explicit thinking levels, and opting out with `/copilot-effort off --global`.

## [0.21.0]

### Added

- Pi extensions can query whether an active parent session allows automatic effort for a child model. The Pi session tests cover synchronous replies, CLI opt-in, and saved or scoped levels.

## [0.20.3]

### Fixed

- Pi's Chat Completions cost estimate now counts five-minute cache writes that Copilot lists only in `copilot_usage.token_details` ([#56](https://github.com/Electivus/pi-github-copilot-compat/issues/56)). The offline test in `test.ts` checks that Pi prices each write once, including replies with both five-minute and one-hour writes.

## [0.20.2]

### Fixed

- With `PI_CACHE_RETENTION=long`, direct and Fusion requests to `mai-code-2-ws` and `mai-code-2-flash-ws` omit the `prompt_cache_retention` field that Copilot rejected in [#53](https://github.com/Electivus/pi-github-copilot-compat/issues/53). Offline tests in `fusion.test.ts` check that Pi 1.9.1 still sends the session's cache key.

## [0.20.1]

### Fixed

- Switching WebSocket models in one Pi session now opens a new connection when the model ID sent to Copilot changes. The offline test in `websocket.test.ts` checks that switching back opens another connection and consecutive requests to the same model still use `previous_response_id` when eligible.

## [0.20.0]

### Added

- Opt in to automatic reasoning effort with `/copilot-effort auto` or `--copilot-auto-effort`. The extension asks Copilot Decisions about the current user text and picks low, medium or high on supported models. Offline tests cover manual overrides, unavailable classifiers and Fusion continuations.

## [0.19.0]

### Added

- The Copilot footer restores reported AIU costs when Pi resumes a session. Offline tests cover duplicate responses, missing totals and forks, which start with their own costs.

## [0.18.2]

### Changed

- Sign-in and renewal now read the picker, routes, limits and prices from one Copilot catalog. The offline tests check that an unsupported `/meta` falls back to `/models` and that an access denial clears the saved lists.

## [0.18.1]

### Fixed

- `pi --list-models` and the picker listed every entry of the extension, including models the account cannot call and the Chat Completions entry of models served over Responses, because Pi applies a provider's model filter only to its built-in providers (`provider-composer.js` in Pi 1.9.1 and 1.10.0). The extension now filters its own list at each refresh. Seen on December 11, 2026 with Pi 1.10.0 and a Business account, where `claude-fable-5.2` answered HTTP 400 `model_not_supported` and `mai-code-2-flash` HTTP 400 `unsupported_api_for_model`; the test `after a refresh the provider lists only the entries the credential allows, as Pi applies no filter to it` checks the fix offline against Pi 1.9.1.

## [0.18.0]

### Added

- A model that Copilot's catalog allows for the account and Pi's built-in catalog does not have now appears in the picker, with its name, context sizes, output limit, prices, image support and thinking levels from the catalog. A login also turns on the policy of such a model when it lists an endpoint this provider uses. The tests `a model Copilot's catalog lists and Pi's catalog does not still gets an entry` and `a login turns on the policy of a new model only when this provider can serve it` in `test.ts` show this offline against Pi 1.9.1.

### Fixed

- Prices are read when the catalog names the cache price `cache_read_price`, as API version 2026-09-21 does, as well as `cache_price` (code in `index.ts`).

## [0.17.3]

### Changed

- The login and the token renewal are now the extension's own code (`auth.ts`) instead of Pi's built-in GitHub Copilot OAuth. They make the same requests with the same OAuth app and store the same credential fields, so no new login is needed. `auth.test.ts` checks the device flow, the token mint, the endpoint from `proxy-ep` and the model-policy setup offline against Pi 1.9.1.

## [0.17.2]

### Changed

- The headers that identify the extension to Copilot (`User-Agent`, `Editor-Version`, `Editor-Plugin-Version`, `Copilot-Integration-Id`) now come from `identity.ts` instead of Pi's built-in Copilot catalog. The values are the same as Pi 1.9.1 sends, so requests do not change. Tests in `test.ts` and `fusion.test.ts` pin them on the /models, Chat Completions, /auto and WebSocket requests.

## [0.17.1]

### Changed

- Releases now come from notes in `changes/`: a pull request adds a note and leaves the version and `CHANGELOG.md` alone, and after the merge the Release workflow writes the version and the section. Nothing changes in the extension itself. Shown offline by the tests in `scripts/release.test.ts`; the workflow's first run on `main` is the first live run.

## [0.17.0]

### Added

- The footer line now adds what the session's replies cost, such as `Copilot premium requests unlimited · 0.02 AIU this session`, from the `copilot_usage.total_nano_aiu` that Copilot lists on each Chat Completions reply and on the WebSocket's `response.completed` frame. Until now an account without a fixed allowance saw the same line for the whole session. Measured on December 11, 2026, on a Copilot Business account billed by token, outside Pi with direct API calls that used the credential Pi 1.9.0 stored on that machine: the WebSocket frame reported an unlimited allowance (`entitlement: "-1"`, 100% left) and 22225000 nano AIU for a short reply, and Chat Completions replies on `gemini-4-neon` carried no quota header. The footer is checked offline against Pi 1.9.1 with that frame by the test `an account without a fixed allowance sees what each session's replies cost move with every reply`. See [Allowance and error hints](README.md#allowance-and-error-hints).
- Each Chat Completions chunk is read for `copilot_quota_snapshots` too, in case Copilot sends them there; a new session shows its own cost, or clears the line.

## [0.16.2]

### Changed

- Each `-ws` entry now declares a 30-minute prompt cache lifetime under short retention, up from 5 minutes, so Pi warms its cache every 27 minutes instead of every 4.5. Measured on a Copilot Business account on December 11, 2026, through Pi 1.9.1, on `gpt-6-luna-ws`, in two samples one interval each: a repeated 31,500-token prompt was read from the cache after 30 minutes and written again after 45. A session warmed with Pi's own options at 27, 54 and 81 minutes still read the whole prompt at 90 minutes, and one without warms wrote it again. See [Cache warming](README.md#cache-warming).

## [0.16.1]

### Fixed

- A `fusion` request now uses the thinking level saved for the routed entry in Pi's `modelThinkingLevels` setting (`Ctrl+S` in `/thinking`), such as `github-copilot-compat/gpt-6-luna-ws`, instead of the level picked for `fusion`. Until now the saved level was ignored, because Pi applies it only when you pick that entry. A routed entry with no saved level keeps `fusion`'s level, and a Chat Completions entry still moves the level to the nearest one Copilot declares. Shown offline against Pi 1.9.1 by the tests `a route uses the level saved for the routed model, and Fusion's level for a model with none`, `a saved level that is not a Pi level, or saved for another provider's model, leaves Fusion's level` and `a level saved for a Chat Completions model moves to the nearest level Copilot declares for it`; not checked on a live account. See [Copilot Fusion](README.md#copilot-fusion).

## [0.16.0]

### Added

- Every `-ws` entry declares a five-minute prompt cache lifetime under short retention, so Pi's cache warming can keep its cache. Until now only Claude on Chat Completions declared one. Long retention declares none. See [Cache warming](README.md#cache-warming).
- A warm, or any request Pi sends with `disableContinuation`, goes whole on a WebSocket of its own and leaves the session's socket and continuation as they were. Shown offline against Pi 1.9.1 by the test `a WebSocket model declares a five-minute cache, and Pi's warm leaves the session's continuation alone`.
- The five minutes are a floor. Measured on a Copilot Business account on December 11, 2026, on `gpt-6-luna-ws` through Pi 1.8.0, one run per interval: a repeated 31,500-token prompt sent on a new socket read the whole prompt from the cache after 15, 270, 330 and 600 seconds, and so did a warm sent with Pi's own options at 270 seconds. Where the entry expires was not measured.

## [0.15.0]

### Added

- `fusion-high`, listed as **Copilot Fusion (High)**, routes a session through `/auto` with the `intelligence` tier and otherwise works as `fusion`. Picking one Fusion effort ends the other's route in that session. Shown by the tests `fusion-high routes with the intelligence tier and its session's requests carry its token` and `moving a session between fusion and fusion-high ends the previous effort's route and routes with the new tier`, offline against Pi 1.9.1. Measured on December 11, 2026, with a Business account and Pi 1.9.0, outside Pi with `scripts/fusion-probe.ts`: the invoice listed a request with an `intelligence` token as `Fusion (High)`, and on `gpt-6.1-terra` it cost about 70% of the list price, the same as `Fusion (Standard)`. See [Copilot Fusion](README.md#copilot-fusion).

## [0.14.0]

### Changed

- A `-ws` model keeps its WebSocket open between the requests of a Pi session, and a request that continues the previous one sends only its new items with `previous_response_id`, as Pi's Codex WebSocket does. A request that changes the earlier transcript or its settings sends its whole input, and a continued request that Copilot refuses before any output goes out again whole on a new socket. See [Connection reuse on WebSocket models](README.md#connection-reuse-on-websocket-models). Checked offline against Pi 1.9.1 with a made-up socket, and live on a Copilot Business account on December 11, 2026 with Pi 1.9.0 and `gpt-5.3-codex-ws`: a tool result and a follow-up question each went out as one item (about 1.1 KB instead of 9 KB) on the same socket, and the answers used the earlier turns. How Copilot bills the initiator on a reused socket was not shown.

## [0.13.0]

### Added

- Each model's image size limit now comes from Copilot's `/models` catalog for your account, when it lists `capabilities.limits.vision`. Pi resizes a new image until its base64 fits the smaller of Pi's 4.5 MiB and the catalog's `max_prompt_image_size`. The catalog's `max_prompt_images` becomes `inputLimits.images.maxPerMessage`, which Pi 1.9.1 does not act on yet. A credential from 0.12.1 or earlier keeps Pi's limits until its next refresh or login. See [Images](README.md#images).
- A request whose session passes 4.5 MiB leaves out the oldest images that the model has already seen, until the remaining images fit 2.5 MiB and the request is back under 4.5 MiB, so it stays under Copilot's 5 MiB body limit. Until now Copilot answered such a request with HTTP 413, Pi compacted, and the next request was as large. Each image left out becomes a note, the session keeps it, and images the model has not seen are always sent. The 5 MiB limit comes from VS Code's Copilot Chat source and a third-party measurement, not from a run here.
- Both checked offline against Pi 1.9.1 with a made-up catalog and made-up sessions, not on a live account.

## [0.12.1]

### Fixed

- A `-ws` model's `error` frame now reaches Pi as an error with the frame's status, code and message, each cut to a fixed length. Until now every such frame became `Copilot WebSocket returned a protocol error`, so Pi neither compacted on a context overflow nor retried a rate limit. Other fields of the frame stay out of the error. Checked offline against Pi 1.9.1 on December 11, 2026 with made-up frames, where Pi's `isContextOverflow` recognizes a `context_length_exceeded` frame and `isRetryableAssistantError` a 429; not checked on a live account. See [Errors and timeouts on WebSocket models](README.md#errors-and-timeouts-on-websocket-models).

### Added

- A `-ws` request fails with `Copilot WebSocket idle timeout` when the socket sends no frame for Pi's `timeoutMs`, which Pi sets from its HTTP idle timeout (five minutes by default). Until now only the handshake had a limit, and a silent open socket left the turn waiting. Pi retries the error. Shown by offline tests against Pi 1.9.1 on December 11, 2026.

## [0.12.0]

### Added

- Pi's footer shows the Copilot premium request allowance while a model of this provider is selected, such as `Copilot 58.3% of 300 premium requests left · resets 2027-01-01`. It comes from the `x-quota-snapshot-*` header of a Chat Completions reply and from `copilot_quota_snapshots` on the WebSocket's `response.completed` frame, the formats VS Code's Copilot Chat reads. Usage extensions for Pi filter on the native `github-copilot` provider, so they never showed it for this one. Checked offline against Pi 1.9.1 with made-up values by the tests in `quota.test.ts`; not checked on a live account. See [Allowance and error hints](README.md#allowance-and-error-hints).
- A Chat Completions error with HTTP 401, 402, 403 or 429 gets a line that says what to do: sign in again, wait for the monthly reset or allow paid premium requests, check the plan and model policy, or wait. The test `a hint never changes whether Pi retries or compacts after the error` checks that Pi's retry and compaction decisions stay the same with the hint. WebSocket errors get no hint.

## [0.11.2]

### Fixed

- A `fusion` session now routes again five minutes before its session token expires, as VS Code does, so a long request that starts near the end of the 24 hours does not outlive the token. Until now it routed again only once the token had expired. A request that does not route, such as a compaction summary, keeps the old token until it expires. Shown by the test `a session routes again five minutes before its token expires, and the old token stays live until it expires`. See [Copilot Fusion](README.md#copilot-fusion).
- The routing request sends `has_image` when any user message or tool result in the request has an image. Until now it looked only at the last user message. A session routed without an image routes again with `has_image` when a later request brings one, unless the model `/auto` returned says it reads images; if that routing request fails, the session keeps its model. Shown by the tests that start with `a turn that brings an image` and by `when the routing call for an image fails, the session keeps its route`.
- When the credential's catalog does not allow the routed model, the extension now reads the endpoints of the model `/auto` returns and runs the session on the matching `-ws` or Chat Completions entry, as VS Code falls back to that model. Shown by the tests that start with `a pick the login's catalog does not list`, with made-up `/auto` answers. All three were checked offline against Pi 1.9.1, not on a live account, and whether `/auto` returns `supported_endpoints` and `capabilities` for every pick was not measured.

## [0.11.1]

### Fixed

- A token refresh no longer empties the model picker when Copilot's `/models` catalog times out, fails on the network, answers HTTP 429 or 5xx, or sends a body that is not a catalog. The credential keeps the lists and limits it had until the next refresh, and the picker still offers only models that the refresh's own model list allows. Until now any such failure dropped every model until the next refresh. HTTP 401 or 403 still drops them. After HTTP 429 the extension retries once when `Retry-After` asks for at most 5 seconds. Checked offline against Pi 1.9.1 by the tests `a refresh keeps the lists when the catalog fails for a reason other than access` and `a refresh retries the catalog once after HTTP 429`, not on a live account. See [How it works](README.md#how-it-works).

## [0.11.0]

### Changed

- Built and tested against Pi 1.9.1 (`@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent`), up from 1.8.0.
- Each `-long` entry now has rank 1, a model field Pi added in 1.9.0. A fuzzy `--model` pattern that matches a model's plain and `-long` entries, such as `--model github-copilot-compat/opus-5.5`, now picks the plain entry with the recommended context size, and `/model` search lists the `-long` entry below it. Until now Pi picked the `-long` entry, whose ID sorts last. An exact ID still selects either entry. Older Pi versions ignore the rank. Checked offline against Pi 1.9.1 by the test `a fuzzy model pattern picks a model's default size over its -long entry`. See [Context size](README.md#context-size).
- The picker no longer offers `claude-fable-5`, `gemini-3.8-flash`, `gemini-4-argon`, `kimi-k3` and `grok-4.6`. The extension offers only models in Pi's built-in GitHub Copilot catalog, and Pi 1.9.0 dropped these five from it. Pi's changelog does not say why. Shown by listing that catalog under Pi 1.8.0, 1.9.0 and 1.9.1; not checked on a live account.

## [0.10.2]

### Fixed

- Pi's cost counts a one-hour cache write on Chat Completions at twice the input price when Copilot lists it as a `cache_write_1h` row of `copilot_usage.token_details` ([#28](https://github.com/Electivus/pi-github-copilot-compat/issues/28)). Until now Pi counted it as input, or at the five-minute price when `usage` named it as a write. The extension moves those tokens from the input count to the cache writes, without counting again the ones `usage` already names, and computes the cost again. See [Output limit and prices](README.md#output-limit-and-prices).
- A reply without that row keeps Pi's figures. A five-minute write that only `copilot_usage` names still counts as input. Checked offline against Pi 1.8.0 with made-up replies, not on a live account.

## [0.10.1]

### Fixed

- Before the first reply of a session, `fusion` now has the smallest context window and output limit among the `-ws` entries it can route to, sized by Copilot's `/models` catalog for your account ([#24](https://github.com/Electivus/pi-github-copilot-compat/issues/24)). Until now both came from Pi's built-in catalog, over every `-ws` entry. See [Copilot Fusion](README.md#copilot-fusion).
- A refresh that changes the values updates `fusion`, also in a session that already has it selected, and registers it again only then. A credential whose catalog could not be read keeps Pi's built-in values. Checked offline against Pi 1.8.0 with a made-up catalog, not on a live account.

## [0.10.0]

### Changed

- Each model's output limit and prices now come from Copilot's `/models` catalog for your account, as its context sizes do since 0.5.0 ([#5](https://github.com/Electivus/pi-github-copilot-compat/issues/5)). The extension stores them with the credential at login and at each refresh. Pi computes a reply's cost from them, including the higher price of a long-context tier. See [Output limit and prices](README.md#output-limit-and-prices).
- A promotion that the catalog lists as running takes its discount off every price, until the first refresh after it ends.
- Where the catalog drops a fraction of a credit, such as USD 0.125 per million listed as 12 credits, the extension keeps Pi's built-in price. It compares the credits per batch as listed, before a promotion's discount, and then takes the discount off Pi's price.
- A credential from 0.9.1 or earlier keeps Pi's built-in output limits and prices until its next refresh or login.

## [0.9.1]

### Fixed

- The model picker no longer offers `mai-code-2` and `mai-code-2-flash`. Copilot lists both for `/chat/completions` and answers every Chat Completions request to them with HTTP 400 `no model endpoints available given user constraints` ([#11](https://github.com/Electivus/pi-github-copilot-compat/issues/11)). Copilot answers them on `/responses` over HTTP, which this provider does not use.
- A model that Copilot lists for `/responses` now has no Chat Completions entry in the picker. The picker offers its `-ws` entry when Copilot also lists `ws:/responses`. See [How it works](README.md#how-it-works).
- The picker changes at the next token refresh or login. Sign in again to apply the change at once.

## [0.9.0]

### Changed

- `fusion` now reaches a model that Copilot picks and this provider serves on Chat Completions, such as `claude-sonnet-5.5` or `claude-opus-5.5` ([#22](https://github.com/Electivus/pi-github-copilot-compat/issues/22)). The session runs on the model's Chat Completions entry with the session token, and Copilot bills it as Fusion. See [Copilot Fusion](README.md#copilot-fusion).
- A Chat Completions request that carries a session token sends `X-GitHub-Api-Version: 2026-09-21`, because Copilot rejects the token below `2025-07-16`. Every other Chat Completions request is unchanged and sends no version header.
- A model that Pi's built-in catalog serves over the Responses API still runs only on its `-ws` entry. `mai-code-2-flash`, which Copilot lists for `/chat/completions` and `/responses` but not `ws:/responses`, stays out of `fusion`, because Copilot answers it on Chat Completions with HTTP 400 ([#11](https://github.com/Electivus/pi-github-copilot-compat/issues/11)).
- The change needs nothing new in the credential, so it works with a credential saved by 0.8.0 without signing in again.
- With a credential that allows no model `fusion` can run on, the error no longer says that `fusion` needs a WebSocket model.

## [0.8.0]

### Changed

- `fusion` is now a Pi virtual model, and the provider no longer lists a `fusion` entry. Pi shows the routed model next to the selection and, after the first reply, uses the routed model's context window. `fusion` offers every thinking level, and Pi moves the level to the nearest one the routed model supports. See [Copilot Fusion](README.md#copilot-fusion).
- A compaction of a `fusion` session makes no routing request for its summaries. They run on the session's routed model, or on the model that answered last when the session has no routed model, with no session token, at the model's list price. Copilot's pick no longer fails a compaction ([#16](https://github.com/Electivus/pi-github-copilot-compat/issues/16)).
- Picking another model by hand ends the session's route, so a `-ws` model picked in a `fusion` session runs without the session token.
- `fusion` is listed for any login of this provider. With a credential that allows no WebSocket model, a request on `fusion` ends with an error that says so.

## [0.7.0]

### Changed

- A `fusion` session routes again on the first request after Pi compacts it, so a session that opened with an easy message can move to another model as the work changes. If that routing request fails, or Copilot picks a model this extension cannot reach, the session keeps the model it had and the turn runs without an error. See [Copilot Fusion](README.md#copilot-fusion).

## [0.6.0]

### Added

- A `fusion` model for Copilot Fusion at the Standard effort. Copilot picks the model for each session, and the session runs on that model's `-ws` entry with Copilot's session token. See [Copilot Fusion](README.md#copilot-fusion).
- A WebSocket request that carries a Copilot session token handshakes with `X-GitHub-Api-Version: 2026-09-21`, the version at which Copilot reads the token. Every other request keeps `2025-05-01`.

## [0.5.0]

### Changed

- Requires Pi 1.7.0.
- Every model now defaults to the context size Copilot's catalog recommends, even when the long context costs the same per token (for example 200,000 tokens on Claude Opus 5.5). The `-long` entry has the whole prompt budget, computed as VS Code computes it. A credential from an older version keeps the price-tier rule until its next refresh or login.
- The whole window also comes from Copilot's catalog now, not from Pi's built-in catalog. Some windows shrink: Claude Haiku 4.5 from 200,000 to 136,000 tokens, `gpt-5.3-codex` from 1,000,000 to 272,000, and Claude Opus 5.5 `-long` from 1,000,000 to 872,000.
- With Pi 1.7.0, a converted model sends Copilot's `reasoning_opaque` value back with the reply it came from. Pi 1.6.0 dropped the value.
- With Pi 1.7.0, a `-ws` model of the GPT-6 family sends the thinking level as `configuration_update` items, so a level change keeps the prompt cache. Checked over the WebSocket on `gpt-6-luna-ws`.

## [0.4.0]

### Changed

- A model with a pricier long-context tier now has the first tier's limit as its context window (for example 272,000 tokens on GPT-6.1 Sol, 100,000 on Claude Haiku 5.5). Pick the new `-long` entry for the whole window.

### Added

- `-long` and `-ws-long` model entries with the whole context window, for models that Copilot bills at a higher rate above the first price tier.

## [0.3.0]

### Added

- One-hour prompt cache for Claude models on Chat Completions when long cache retention is requested (`PI_CACHE_RETENTION=long`).
- Converted Claude models declare their prompt cache lifetimes, which makes them eligible for Pi's cache warming.

## [0.2.0]

### Added

- Reasoning effort on Chat Completions: a model whose Copilot catalog entry declares `reasoning_effort` levels offers those thinking levels, and the picked level is sent as `reasoning_effort`. A level the model does not declare is not sent.

## [0.1.0]

- First version: Chat Completions for every Copilot catalog model and Responses over WebSocket through `-ws` models, limited to the endpoints the Copilot catalog advertises.
