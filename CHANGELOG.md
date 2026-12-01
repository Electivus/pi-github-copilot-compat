# Changelog

## [0.5.0]

### Changed

- Requires Pi 1.7.0.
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
