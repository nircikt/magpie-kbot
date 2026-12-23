# magpie-kbot

Quark Kbot provider plugin for magpie (provider id: `kbot`, Node >= 22.19.0). Pure-HTTP signed chat, live model catalog, credit usage and points-activity status.

Install (authoritative spec):

```
powershell
magpie plugin add github:nircikt/magpie-kbot#dbbe3f348849cfb86450474b79c46727356c887a
magpie provider on kbot
```

Back up plugin-auth.json, providers.json, plugins.json, limit-notices.json before switching. Verify with: magpie plugin list, magpie providers, magpie provider test kbot, magpie models. Expected models: 7.

Login: browser (QR code / phone SMS, one-time local page) or import from this machine's existing login.

Features: OpenAI-compatible `/v1/chat/completions` (stream + non-stream), `tools`/`tool_choice`, thinking passthrough (`enable_thinking`, disable via `enable_thinking:false`, `reasoning_effort:"none"` or `thinking.type:"disabled"`), `response_format`/`seed`, real token usage, live model catalog with 10-minute cache and fallback flag `fellBack`, quota windows (5h / 7d / month), points-activity status, and a "claim gift" card action (`claim-gift`).

Model rates: every row carries magpie's `rate` (`"xN"` → `N×` in the picker), from the vendor's own `coefficient` when it is filled (an explicit `0` becomes `"x0.0"`), otherwise from its price list (`cost.input`, CNY per 1M input tokens — the same unit the sibling plugins on this machine report). No evidence means no `rate` key at all: `0` from a missing price is "not given", never "free". `rateWas` is written only when the vendor's promo wording pins the discount down (`8折`, `30% off`, `立减30%`); a bare percentage is left alone. `free` is true only when the vendor writes 免费 or gives an explicit 0×; it is never derived from a missing price. `tag` carries the vendor's own promo wording (`discountLabel`), capped at 16 characters. Rate changes between refreshes are logged (`模型倍率变化：…`) and readable via `_internal.rateChanges`.

Concurrency: the plugin adds its own per-account gate on top of magpie's limit — 4 in flight by default (`min(4, magpie.maxConcurrency)`), the rest queue for up to 120s and then get a `429` with `Retry-After`. An upstream `429` freezes that account for the vendor's `Retry-After` (capped at 600s) and the plugin then answers `429` without touching the network; quota-exhausted errors are **not** frozen (they are the host's `failCredit` path, not a rate storm).

Routing (multi-account): `src/gateway.mjs` registers the magpie gateway strategy `quota-first` (routing name `magpie-kbot/quota-first`, as `magpie plugin list` shows) — resting seats last, soon-exhausted next, the rest by the host's `used` ascending, stable on ties. It reads only host-provided fields (a wrong `used` estimate is the classic 255/256 misroute) and performs no I/O, per the moejs 20ms budget. Without selecting the strategy, routing is unchanged.

`GET /v1/models` (SDK capability discovery) is cache-first; a cold cache waits at most 2s, then serves the 7-model fallback flagged `fellBack` while the fetch keeps running in the background.

Known limits: no image input (`image:false`; upstream rejects OpenAI content arrays), no auto check-in (`checkin` only reports `done` with ledger evidence, otherwise `inactive`), catalog TTL 10 minutes (a vendor price change shows up within that window, and the change is logged).

Development: node scripts/check.mjs && node --test tests/*.test.mjs

Protocol/design details live in CHANGELOG.md, `src/loader.mjs` (request translation), `src/rate.mjs` (rate/free/tag evidence chain), `src/admission.mjs` (gate + cooldown) and `src/signer.mjs`.
