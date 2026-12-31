# `@aoinyanko/dsh-provider-headers`

Dynamic per-provider outgoing HTTP header pipeline (**add / clean / mutate**) with persistent session state, optional `node-http` transport, pluggable `HttpTransport` extension points, and native **DeepSeek Harness 0.4.x** Web UI integration.

## Features

- **Pure DSH 0.4.x Plugin**: Uses official Cordis `Config` (`@deepseek-ai/schemastery` `.volatile()`), `@deepseek-ai/dsh-settings` (`ctx.configForms`), `settings.section`, and `settings.models.provider-card` — zero standalone config files and zero modifications to DSH source code.
- **Native DSH Web UI**:
  - **Settings → Models**: Every `llm-pi-ai` provider card displays an inline **Request Header Template** strip to bind/switch templates with one click.
  - **Settings → Provider Headers**: Full rule & template editor styled with DSH `--dsw-alias-*` tokens, plus an in-page redacted diagnostic capture viewer.
- **Final-Wire Dynamic Header Pipeline**: Correlates `llm-pi-ai/request-headers` with the final outgoing `fetch` call so SDK-added headers (e.g. `x-stainless-*`, `user-agent`) can be cleaned, rewritten, or dynamically generated.
- **Persistent Session Lifecycle (`SessionStateStore`)**: Persists `installationId` and per-session identifiers (`session-id`, `thread-id`, `context_window_id`, `window_id`, monotonic `turnIndex`) atomically to `$DSH_HOME/storages/provider-headers/state.json`, minting fresh UUIDv7 `turn_id` values per turn.
- **Optional `node-http` Transport & `transportHeaderPolicy`**: Follows `ClientProfile` by default (`follow-profile`) — automatically eliminates undici's browser-fetch default headers (`accept-language: *`, `sec-fetch-mode: cors`) when the target profile does not emit them, with transparent `zstd`/`gzip`/`deflate`/`br` decompression and zero-buffer SSE streaming.
- **Reserved Transport Extension Point**: Exposes Cordis service `ctx.providerHeaders.registerTransport(id, transport)` so future TLS-fingerprint-aware or proxy transports can plug into any rule without changing the header pipeline.
- **No 429 / Retry Interference**: Leaves all retry, backoff, and rate-limit handling to DSH's native `llm-retry`.
- **Wire-Level Capture & Diff Tool**: `tools/capture-compare.mjs` records redacted outgoing HTTP wire headers (in mock SSE or TLS-terminating reverse-proxy mode) and compares DSH against Codex CLI for header alignment and zero leakage.

## Installation (DSH 0.4.x)

```bash
# From GitHub
dsh plugin --profile web add github:fujiwaerio/dsh-provider-headers

# Or from a local checkout
dsh plugin --profile web add /path/to/dsh-provider-headers
```

## Plugging in a Custom Transport (Future TLS / Proxy Support)

```js
export const inject = ['providerHeaders']

export function apply(ctx) {
  ctx.effect(() => ctx.providerHeaders.registerTransport('custom-tls', {
    description: 'Custom TLS-aware transport',
    async send(req, pipelineCtx) {
      // Forward req.url, req.method, req.headers, req.body via custom dispatcher/proxy
      return fetch(req.url, req.finalInit)
    },
  }))
}
```
