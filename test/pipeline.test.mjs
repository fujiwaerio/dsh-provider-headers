import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import zlib from 'node:zlib'
import {
  CORRELATION_HEADER,
  SessionStateStore,
  applyCleanPatterns,
  applyHeaderPipeline,
  matchRule,
  redactHeaders,
} from '../lib/pipeline.js'
import {
  TransportRegistry,
  DEFAULT_TRANSPORT_ID,
  NODE_HTTP_TRANSPORT_ID,
  createNodeHttpTransport,
} from '../lib/transport.js'
import { installFetchInterceptor } from '../lib/interceptor.js'

test('matchRule matches by provider, baseUrlPattern, modelPattern, and rejects empty rules', () => {
  const req = { provider: 'keyruo', model: 'gpt-5.4', baseURL: 'https://api.keyruo.test/v1', purpose: 'agent' }

  assert.equal(matchRule({ enabled: true, match: {} }, req), false)
  assert.equal(matchRule({ enabled: false, match: { providers: ['keyruo'] } }, req), false)
  assert.equal(matchRule({ enabled: true, match: { providers: ['keyruo'] } }, req), true)
  assert.equal(matchRule({ enabled: true, match: { providers: ['other'] } }, req), false)
  assert.equal(matchRule({ enabled: true, match: { baseUrlPattern: 'keyruo.test' } }, req), true)
  assert.equal(matchRule({ enabled: true, match: { baseUrlPattern: '/keyruo\\.test\\/v1$/' } }, req), true)
  assert.equal(matchRule({ enabled: true, match: { providers: ['keyruo'], modelPattern: 'gpt-5' } }, req), true)
  assert.equal(matchRule({ enabled: true, match: { providers: ['keyruo'], modelPattern: 'claude' } }, req), false)
})

test('applyCleanPatterns removes exact, glob, and regex headers case-insensitively', () => {
  const h = new Headers({
    'User-Agent': 'DeepSeek-Harness/0.4.0',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'Linux',
    'X-Client-Request-Id': 'abc',
    'Content-Type': 'application/json',
  })
  applyCleanPatterns(h, ['x-stainless-*', 'x-client-request-id', '/^user-agent$/i'])
  assert.equal(h.has('x-stainless-lang'), false)
  assert.equal(h.has('x-stainless-os'), false)
  assert.equal(h.has('x-client-request-id'), false)
  assert.equal(h.has('user-agent'), false)
  assert.equal(h.get('content-type'), 'application/json')
})

test('SessionStateStore persists installationId and per-session IDs across restarts', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'dsh-ph-state-'))
  const statePath = join(dir, 'state.json')
  try {
    const store1 = new SessionStateStore({ statePath })
    const t1 = store1.nextTurn('sess-persist-1', 'custom-aistar')
    const t2 = store1.nextTurn('sess-persist-1', 'custom-aistar')
    store1.flush()

    assert.equal(t1.sessionUuid, t2.sessionUuid)
    assert.equal(t1.threadId, t2.threadId)
    assert.equal(t1.contextWindowId, t2.contextWindowId)
    assert.equal(t1.windowId, t2.windowId)
    assert.equal(t1.turnIndex, 1)
    assert.equal(t2.turnIndex, 2)
    assert.notEqual(t1.turnId, t2.turnId)
    assert.equal(t1.historyInitialization, 'new')
    assert.equal(t2.historyInitialization, 'new')

    // Simulate process restart with a fresh SessionStateStore pointing at same file
    const store2 = new SessionStateStore({ statePath })
    const t3 = store2.nextTurn('sess-persist-1', 'custom-aistar')
    assert.equal(t3.installationId, t1.installationId)
    assert.equal(t3.sessionUuid, t1.sessionUuid)
    assert.equal(t3.threadId, t1.threadId)
    assert.equal(t3.contextWindowId, t1.contextWindowId)
    assert.equal(t3.turnIndex, 3)
    assert.notEqual(t3.turnId, t2.turnId)
    assert.equal(t3.historyInitialization, 'resumed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SessionStateStore.advanceWindow increments windowNumber, rotates contextWindowId, deduplicates compactionId, and persists', () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'dsh-ph-compact-'))
  const statePath = join(dir, 'state.json')
  try {
    const store1 = new SessionStateStore({ statePath })
    const before = store1.nextTurn('sess-compact-1', 'custom-keyruo')
    assert.equal(before.windowNumber, 0)
    assert.equal(before.windowId, `${before.sessionUuid}:0`)

    // Advance on compaction cmp-1
    const count1 = store1.advanceWindow('sess-compact-1', 'cmp-1')
    assert.equal(count1, 1)
    // Duplicate compactionId must be a no-op
    const dupCount = store1.advanceWindow('sess-compact-1', 'cmp-1')
    assert.equal(dupCount, 0)

    const after1 = store1.nextTurn('sess-compact-1', 'custom-keyruo')
    assert.equal(after1.sessionUuid, before.sessionUuid)
    assert.equal(after1.threadId, before.threadId)
    assert.equal(after1.installationId, before.installationId)
    assert.equal(after1.windowNumber, 1)
    assert.equal(after1.windowId, `${before.sessionUuid}:1`)
    assert.notEqual(after1.contextWindowId, before.contextWindowId)

    // Verify persistence across restart + second compaction
    const store2 = new SessionStateStore({ statePath })
    const count2 = store2.advanceWindow('sess-compact-1', 'cmp-2')
    assert.equal(count2, 1)
    const after2 = store2.nextTurn('sess-compact-1', 'custom-keyruo')
    assert.equal(after2.windowNumber, 2)
    assert.equal(after2.windowId, `${before.sessionUuid}:2`)
    assert.notEqual(after2.contextWindowId, after1.contextWindowId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyHeaderPipeline follows ClientProfile transportHeaderPolicy and cleans leaks', async () => {
  const store = new SessionStateStore({ statePath: null })
  const rule = {
    id: 'r1',
    enabled: true,
    profile: 'openai-codex-compat',
    transportHeaderPolicy: 'follow-profile',
    clean: [],
    set: { 'x-trace-turn': '{{turnIndex}}' },
    dynamic: {},
    transportId: 'auto',
  }
  const request = { provider: 'custom-aistar', model: 'gpt-6.3-astra', baseURL: 'https://sub.aistar151.cc/v1', sessionId: 'sess-123' }

  const h1 = new Headers({
    [CORRELATION_HEADER]: 'corr-1',
    'user-agent': 'DeepSeek-Harness/0.4.0-alpha.1',
    'x-stainless-lang': 'js',
    'accept-language': '*',
    'sec-fetch-mode': 'cors',
    authorization: 'Bearer sk-secret-123',
  })
  const res1 = await applyHeaderPipeline({
    headers: h1,
    matchedRules: [rule],
    request,
    url: 'https://sub.aistar151.cc/v1/responses',
    method: 'POST',
    sessionStore: store,
  })

  assert.equal(res1.transportId, NODE_HTTP_TRANSPORT_ID, 'follow-profile + openai-codex-compat should auto-select node-http')
  assert.equal(h1.has(CORRELATION_HEADER), false)
  assert.equal(h1.has('x-stainless-lang'), false)
  assert.equal(h1.has('accept-language'), false)
  assert.equal(h1.has('sec-fetch-mode'), false)
  assert.equal(h1.get('accept'), 'text/event-stream')
  assert.equal(h1.get('originator'), 'codex_cli_rs')
  assert.equal(h1.get('session-id'), h1.get('thread-id'))
  assert.equal(h1.get('x-client-request-id'), h1.get('session-id'))
  assert.equal(h1.get('x-codex-window-id'), `${h1.get('session-id')}:0`)
  assert.equal(h1.get('x-trace-turn'), '1')
  assert.equal(/dsh|deepseek/i.test(h1.get('user-agent')), false)

  const redacted = redactHeaders(h1)
  assert.equal(redacted.authorization, 'Bearer ***REDACTED***')

  // Custom profile with follow-profile stays on default fetch
  const customRes = await applyHeaderPipeline({
    headers: new Headers(),
    matchedRules: [{ id: 'r2', enabled: true, profile: 'custom', transportHeaderPolicy: 'follow-profile', transportId: 'auto' }],
    request,
    url: 'https://sub.aistar151.cc/v1/responses',
    method: 'POST',
    sessionStore: store,
  })
  assert.equal(customRes.transportId, DEFAULT_TRANSPORT_ID)
})

test('node-http transport sends exact headers without undici defaults and decompresses gzip', async () => {
  /** @type {Record<string, string | string[] | undefined>} */
  let receivedHeaders = {}
  const server = http.createServer((req, res) => {
    receivedHeaders = req.headers
    const payload = zlib.gzipSync(Buffer.from('data: {"ok":true}\n\n'))
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'content-encoding': 'gzip',
      'content-length': String(payload.byteLength),
    })
    res.end(payload)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()

  const transport = createNodeHttpTransport()
  try {
    const reqHeaders = new Headers({
      accept: 'text/event-stream',
      'accept-encoding': 'gzip',
      'content-type': 'application/json',
      'user-agent': 'codex_cli_rs/0.180.0 (Debian 13.0.0; x86_64) unknown (codex_cli_rs; 0.180.0)',
      originator: 'codex_cli_rs',
    })
    const response = await transport.send({
      url: `http://127.0.0.1:${port}/v1/responses`,
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({ model: 'gpt-6.3-astra' }),
      signal: null,
    })

    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'data: {"ok":true}\n\n')
    assert.equal(receivedHeaders['accept-language'], undefined, 'node-http must NOT inject accept-language')
    assert.equal(receivedHeaders['sec-fetch-mode'], undefined, 'node-http must NOT inject sec-fetch-mode')
    assert.equal(receivedHeaders.originator, 'codex_cli_rs')
    assert.equal(receivedHeaders.accept, 'text/event-stream')
  } finally {
    transport.destroy()
    await new Promise((r) => server.close(r))
  }
})

test('TransportRegistry resolves default, node-http, and custom pluggable transports', async () => {
  let defaultCalled = false
  const registry = new TransportRegistry(() => async () => {
    defaultCalled = true
    return new Response('default-ok')
  })

  try {
    const def = registry.resolve(undefined)
    assert.equal(def.id, DEFAULT_TRANSPORT_ID)
    await def.transport.send({ url: 'http://localhost', finalInit: {} }, {})
    assert.equal(defaultCalled, true)

    assert.equal(registry.resolve(NODE_HTTP_TRANSPORT_ID).id, NODE_HTTP_TRANSPORT_ID)

    let customCalled = false
    const unregister = registry.register('tls-proxy', {
      description: 'Custom TLS-aware proxy transport',
      async send() {
        customCalled = true
        return new Response('custom-ok')
      },
    })
    assert.equal(registry.list().some((t) => t.id === 'tls-proxy'), true)
    const custom = registry.resolve('tls-proxy')
    assert.equal(custom.id, 'tls-proxy')
    await custom.transport.send({ url: 'http://localhost', finalInit: {} }, {})
    assert.equal(customCalled, true)

    unregister()
    assert.equal(registry.resolve('tls-proxy').id, DEFAULT_TRANSPORT_ID)
  } finally {
    registry.dispose()
  }
})

test('installFetchInterceptor only intercepts tagged requests and strips correlation header', async () => {
  const prevFetch = globalThis.fetch
  const wireCalls = []
  globalThis.fetch = async (input, init) => {
    wireCalls.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response('ok')
  }

  const pending = new Map()
  const { dispose } = installFetchInterceptor({
    pendingContexts: pending,
    onIntercept: async ({ url, headers, originalFetch }) => {
      headers.set('x-injected', 'yes')
      return originalFetch(url, { headers })
    },
  })

  try {
    await fetch('https://example.com/normal', { headers: { 'x-normal': '1' } })
    assert.equal(wireCalls[0].headers.get('x-injected'), null)
    assert.equal(wireCalls[0].headers.get('x-normal'), '1')

    pending.set('id-1', { request: { provider: 'p1' }, matchedRules: [] })
    await fetch('https://example.com/v1/responses', {
      headers: { [CORRELATION_HEADER]: 'id-1', 'x-orig': '2' },
    })
    assert.equal(wireCalls[1].headers.has(CORRELATION_HEADER), false)
    assert.equal(wireCalls[1].headers.get('x-injected'), 'yes')
    assert.equal(wireCalls[1].headers.get('x-orig'), '2')
  } finally {
    dispose()
    globalThis.fetch = prevFetch
  }
})
