# magpie-kbot

Quark Kbot provider plugin for magpie (provider id: `kbot`, Node >= 22.19.0). Pure-HTTP signed chat, live model catalog, credit usage and points-activity status.

Install (authoritative spec):

```
powershell
magpie plugin add github:nircikt/magpie-kbot#5950a7715ee4c007a1906821ac4861152af2608b
magpie provider on kbot
```

Back up plugin-auth.json, providers.json, plugins.json, limit-notices.json before switching. Verify with: magpie plugin list, magpie providers, magpie provider test kbot, magpie models. Expected models: 7.

Login: browser (QR code / phone SMS, one-time local page) or import from this machine's existing login.

Features: OpenAI-compatible `/v1/chat/completions` (stream + non-stream), `tools`/`tool_choice`, thinking passthrough (`enable_thinking`, disable via `enable_thinking:false`, `reasoning_effort:"none"` or `thinking.type:"disabled"`), `response_format`/`seed`, real token usage, live model catalog with 10-minute cache and fallback flag `fellBack`, quota windows (5h / 7d / month), points-activity status, and a "claim gift" card action (`claim-gift`).

Model rates: every row carries magpie's `rate` (`"xN"` → `N×` in the picker), from the vendor's own `coefficient` when it is filled, otherwise from its price list (`cost.input`, CNY per 1M input tokens — the same unit the sibling plugins on this machine report). No evidence means no `rate` key at all: `0` is "not given", never "free". `free` is true only when the vendor itself writes 免费; it is never derived from the rate. `tag` carries the vendor's own promo wording (`discountLabel`), capped at 16 characters.

Known limits: no image input (`image:false`; upstream rejects OpenAI content arrays), no auto check-in (`checkin` only reports `done` with ledger evidence, otherwise `inactive`).

Development: node scripts/check.mjs && node --test tests/*.test.mjs

Protocol/design details live in CHANGELOG.md and `src/protocol.mjs` / `src/signer.mjs`.
