# magpie-kbot

Quark Kbot provider plugin for magpie (provider id: `kbot`, Node >= 22.19.0). Pure-HTTP signed chat, live model catalog, credit usage and points-activity status.

Install (authoritative spec):

```
powershell
magpie plugin add github:nircikt/magpie-kbot#43a5eff253bd9377fea62f4e1e0d5aa23eb63983
magpie provider on kbot
```

Back up plugin-auth.json, providers.json, plugins.json, limit-notices.json before switching. Verify with: magpie plugin list, magpie providers, magpie provider test kbot, magpie models. Expected models: 7.

Login: browser (QR code / phone SMS, one-time local page) or import from this machine's existing login.

Features: OpenAI-compatible `/v1/chat/completions` (stream + non-stream), `tools`/`tool_choice`, thinking passthrough (`enable_thinking`, disable via `enable_thinking:false`, `reasoning_effort:"none"` or `thinking.type:"disabled"`), `response_format`/`seed`, real token usage, live model catalog with 10-minute cache and fallback flag `fellBack`, quota windows (5h / 7d / month), points-activity status, and a "claim gift" card action (`claim-gift`).

Known limits: no image input (`image:false`; upstream rejects OpenAI content arrays), no auto check-in (`checkin` only reports `done` with ledger evidence, otherwise `inactive`).

Development: node scripts/check.mjs && node --test tests/*.test.mjs

Protocol/design details live in CHANGELOG.md and `src/protocol.mjs` / `src/signer.mjs`.