/**
 * `@aoinyanko/dsh-provider-headers` — Host Cordis plugin for DeepSeek Harness 0.4.x.
 *
 * Responsibilities:
 * 1. Exposes official volatile `Config` schema managed via `@deepseek-ai/dsh-settings`
 *    (persisted in `cordis.patch.yml` and edited live from DSH Web Settings).
 * 2. Registers Cordis service `ctx.providerHeaders` so external plugins can attach
 *    custom `HttpTransport` implementations (reserved extension point for future
 *    TLS-fingerprint-aware / proxy transports) or custom JS header transforms.
 * 3. Correlates `llm-pi-ai/request-headers` with the final outgoing `fetch` call
 *    to run ordered dynamic header pipelines (add / clean / mutate) right before
 *    wire dispatch — without modifying DSH source or interfering with retries/429.
 */
import crypto from 'node:crypto'
import { Service } from '@deepseek-ai/cordis'
import { Config, readLiveConfig } from './schema.js'
import { TransportRegistry } from './transport.js'
import { defaultStatePath, SessionStateStore } from './state-store.js'
import {
  CORRELATION_HEADER,
  applyHeaderPipeline,
  matchRule,
  redactHeaders,
} from './pipeline.js'
import { installFetchInterceptor, pruneStaleContexts } from './interceptor.js'

export { Config } from './schema.js'
export {
  TransportRegistry,
  DEFAULT_TRANSPORT_ID,
  NODE_HTTP_TRANSPORT_ID,
  AUTO_TRANSPORT_ID,
  createNodeHttpTransport,
} from './transport.js'
export { SessionStateStore, defaultStatePath, randomUuidV7 } from './state-store.js'
export {
  CORRELATION_HEADER,
  CLIENT_PROFILES,
  applyHeaderPipeline,
  applyCleanPatterns,
  applyDynamicHeaders,
  applyPresetProfile,
  matchRule,
  redactHeaders,
} from './pipeline.js'

export const name = 'provider-headers'

const DIAGNOSTICS_PATH = '/api/provider-headers/diagnostics'

/**
 * Cordis Service exposed on `ctx.providerHeaders` for sibling plugins.
 * Note: Cordis wraps Service instances in a Proxy, so avoid JS `#private` fields here.
 */
export class ProviderHeadersService extends Service {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx
   * @param {TransportRegistry} transports
   * @param {() => any} getLiveConfig
   */
  constructor(ctx, transports, getLiveConfig, sessionStore) {
    super(ctx, 'providerHeaders', true)
    this._transports = transports
    this._transforms = new Map()
    this._captures = []
    this._getLiveConfig = getLiveConfig
    this._sessionStore = sessionStore
  }

  /**
   * Advance the context window for a DSH session (e.g. after compaction completes).
   * @param {string} sessionId
   * @param {string} [compactionId]
   * @returns {number} Number of tracked provider-session entries updated.
   */
  advanceWindow(sessionId, compactionId) {
    return this._sessionStore.advanceWindow(sessionId, compactionId)
  }

  /**
   * Register a custom outgoing HTTP transport (e.g. proxy / undici dispatcher / TLS-aware transport).
   * @param {string} id
   * @param {{ send: (req: any, ctx: any) => Promise<Response>, description?: string }} transport
   * @returns {() => void}
   */
  registerTransport(id, transport) {
    return this._transports.register(id, transport)
  }

  /**
   * List registered transports (including `'default'`).
   */
  listTransports() {
    return this._transports.list()
  }

  /**
   * Register a named dynamic header transform function usable via `rule.transformModule`.
   * @param {string} id
   * @param {(ctx: any, headers: Headers) => void | Promise<void>} fn
   * @returns {() => void}
   */
  registerTransform(id, fn) {
    if (!id || typeof id !== 'string') throw new TypeError('Transform ID must be a non-empty string')
    if (typeof fn !== 'function') throw new TypeError(`Transform "${id}" must be a function`)
    this._transforms.set(id, fn)
    return () => {
      if (this._transforms.get(id) === fn) this._transforms.delete(id)
    }
  }

  /** @internal */
  get transforms() {
    return this._transforms
  }

  /** @internal */
  recordCapture(entry) {
    const maxEntries = this._getLiveConfig().capture.maxEntries
    this._captures.push(entry)
    if (this._captures.length > maxEntries) {
      this._captures.splice(0, this._captures.length - maxEntries)
    }
  }

  /** Return a shallow copy of recent redacted diagnostic captures (newest first). */
  getCaptures() {
    return [...this._captures].reverse()
  }

  /** Clear in-memory diagnostic captures. */
  clearCaptures() {
    this._captures.length = 0
  }
}

/**
 * Cordis plugin entry point.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const getLive = () => readLiveConfig(config)
  const pendingContexts = new Map()
  const sessionStore = new SessionStateStore({ statePath: defaultStatePath() })
  ctx.effect(() => () => sessionStore.flush(), 'provider-headers: flush persistent session state')

  // Register custom Web settings surface instead of raw auto-generated form.
  ctx.inject(['settings'], (child) => {
    child.effect(
      () => child.settings.configure({ auto: false }, ctx.fiber),
      'provider-headers: custom settings surface',
    )
  })

  // Install scoped fetch interceptor (restored automatically on plugin unload).
  let originalFetchRef = globalThis.fetch
  const transports = new TransportRegistry(() => originalFetchRef)
  ctx.effect(() => () => transports.dispose(), 'provider-headers: dispose http agents')
  const service = new ProviderHeadersService(ctx, transports, getLive, sessionStore)

  const interceptor = installFetchInterceptor({
    pendingContexts,
    onIntercept: async ({ contextEntry, url, method, headers, input, init }) => {
      const live = getLive()
      const headersBefore = live.capture.enabled ? redactHeaders(headers) : null

      const { transportId, vars } = await applyHeaderPipeline({
        headers,
        matchedRules: contextEntry.matchedRules,
        request: contextEntry.request,
        url,
        method,
        sessionStore,
        registeredTransforms: service.transforms,
        logger: ctx.logger,
      })

      const resolvedTransport = transports.resolve(transportId)

      if (live.capture.enabled) {
        service.recordCapture({
          id: vars.requestId,
          timestamp: vars.timestamp,
          provider: contextEntry.request.provider,
          model: contextEntry.request.model,
          purpose: contextEntry.request.purpose ?? '',
          method,
          url,
          matchedRuleIds: contextEntry.matchedRules.map((r) => r.id),
          transportId: resolvedTransport.id,
          headersBefore,
          headersAfter: redactHeaders(headers),
        })
      }

      const isRequestObj = typeof Request !== 'undefined' && input instanceof Request
      const finalInit = {
        ...(init ?? {}),
        method,
        headers,
      }
      if (isRequestObj && finalInit.body === undefined && input.body !== null) {
        finalInit.body = input.body
        if (finalInit.duplex === undefined) finalInit.duplex = 'half'
      }
      if (isRequestObj && finalInit.signal === undefined && input.signal !== undefined) {
        finalInit.signal = input.signal
      }

      return resolvedTransport.transport.send(
        {
          url,
          method,
          headers,
          body: finalInit.body,
          signal: finalInit.signal,
          originalInput: input,
          originalInit: init,
          finalInit,
        },
        {
          request: contextEntry.request,
          vars,
          matchedRules: contextEntry.matchedRules,
        },
      )
    },
  })
  originalFetchRef = interceptor.originalFetch
  ctx.effect(() => interceptor.dispose, 'provider-headers: scoped fetch interceptor')

  // Periodic stale-context cleanup so aborted pre-fetch calls never leak memory.
  const pruneTimer = setInterval(() => pruneStaleContexts(pendingContexts), 30_000)
  pruneTimer.unref()
  ctx.effect(() => () => clearInterval(pruneTimer), 'provider-headers: context GC')

  // Advance context window identifiers when a DSH session completes compaction,
  // matching Codex's `advance_auto_compact_window()` lifecycle.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'compaction/end') return
    if (event.data?.error !== undefined) return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (!sessionId) return
    const compactionId = typeof event.data?.compactionId === 'string' ? event.data.compactionId : undefined
    const updated = sessionStore.advanceWindow(sessionId, compactionId)
    if (updated > 0) {
      ctx.logger?.debug?.(`provider-headers: advanced context window for session "${sessionId}" (${updated} route(s))`)
    }
  })

  // Hook official `llm-pi-ai/request-headers` waterfall to tag matching inference calls.
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const live = getLive()
    if (!live.enabled) return next()

    const matchedRules = live.rules.filter((rule) => matchRule(rule, request))
    if (matchedRules.length === 0 && !live.capture.enabled) {
      return next()
    }

    const correlationId = crypto.randomUUID()
    pendingContexts.set(correlationId, {
      request: { ...request },
      matchedRules,
      createdAt: Date.now(),
    })
    headers.set(CORRELATION_HEADER, correlationId)
    return next()
  })

  // Optional diagnostics endpoint on DSH webServer (read-only capture viewer & transport list).
  ctx.inject(['webServer'], (child) => {
    const handler = async (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      if (req.method === 'GET') {
        res.end(JSON.stringify({
          ok: true,
          transports: service.listTransports(),
          captures: service.getCaptures(),
        }))
        return
      }
      if (req.method === 'DELETE') {
        service.clearCaptures()
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(405).end(JSON.stringify({ ok: false, error: 'method_not_allowed' }))
    }

    child.effect(
      () => child.webServer.register({ kind: 'exact', path: DIAGNOSTICS_PATH, handler }),
      'provider-headers: diagnostics endpoint',
    )
  })
}
