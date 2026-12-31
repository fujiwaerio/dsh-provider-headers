/**
 * Scoped, restorable `globalThis.fetch` interceptor that activates ONLY for
 * outgoing `llm-pi-ai` inference requests tagged with our short-lived internal
 * correlation header (`x-dsh-ph-ctx`).
 *
 * Non-tagged requests (Web UI, model discovery, tools, etc.) bypass the
 * pipeline immediately with zero mutation.
 */
import { CORRELATION_HEADER } from './pipeline.js'

const CONTEXT_TTL_MS = 60_000

/**
 * Extract the correlation header from `fetch(input, init)` without mutating caller objects.
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 * @returns {string | null}
 */
function readCorrelationId(input, init) {
  if (init?.headers) {
    const h = init.headers
    if (h instanceof Headers) {
      const v = h.get(CORRELATION_HEADER)
      if (v) return v
    } else if (Array.isArray(h)) {
      for (const [k, v] of h) {
        if (String(k).toLowerCase() === CORRELATION_HEADER) return String(v)
      }
    } else if (typeof h === 'object') {
      for (const [k, v] of Object.entries(h)) {
        if (k.toLowerCase() === CORRELATION_HEADER && v != null) return String(v)
      }
    }
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.headers.get(CORRELATION_HEADER)
  }
  return null
}

/**
 * Merge headers from `input` (if `Request`) and `init.headers` into a fresh `Headers` instance.
 * @param {RequestInfo | URL} input
 * @param {RequestInit | undefined} init
 * @returns {Headers}
 */
function cloneMergedHeaders(input, init) {
  const merged = new Headers()
  if (typeof Request !== 'undefined' && input instanceof Request) {
    for (const [k, v] of input.headers.entries()) merged.set(k, v)
  }
  if (init?.headers) {
    const overrides = new Headers(init.headers)
    for (const [k, v] of overrides.entries()) merged.set(k, v)
  }
  return merged
}

/**
 * Purge stale pending context entries that never reached `fetch` (e.g. aborted early).
 * @param {Map<string, { createdAt: number }>} pendingContexts
 */
export function pruneStaleContexts(pendingContexts) {
  const now = Date.now()
  for (const [id, entry] of pendingContexts.entries()) {
    if (now - entry.createdAt > CONTEXT_TTL_MS) {
      pendingContexts.delete(id)
    }
  }
}

/**
 * Install the scoped `fetch` interceptor and return a disposer that restores
 * the original `globalThis.fetch`.
 *
 * @param {object} options
 * @param {Map<string, any>} options.pendingContexts
 * @param {(args: {
 *   correlationId: string,
 *   contextEntry: any,
 *   url: string,
 *   method: string,
 *   headers: Headers,
 *   input: RequestInfo | URL,
 *   init: RequestInit | undefined,
 *   originalFetch: typeof globalThis.fetch,
 * }) => Promise<Response>} options.onIntercept
 * @returns {{ dispose: () => void, originalFetch: typeof globalThis.fetch }}
 */
export function installFetchInterceptor({ pendingContexts, onIntercept }) {
  const originalFetch = globalThis.fetch

  /** @type {typeof globalThis.fetch} */
  const wrappedFetch = async function providerHeadersFetch(input, init) {
    const correlationId = readCorrelationId(input, init)
    if (!correlationId) {
      return originalFetch.call(globalThis, input, init)
    }

    const contextEntry = pendingContexts.get(correlationId)
    pendingContexts.delete(correlationId)

    const headers = cloneMergedHeaders(input, init)
    headers.delete(CORRELATION_HEADER)

    const isRequestObj = typeof Request !== 'undefined' && input instanceof Request
    const url = isRequestObj ? input.url : String(input)
    const method = (init?.method ?? (isRequestObj ? input.method : 'GET')).toUpperCase()

    if (!contextEntry) {
      // Stale or unknown correlation ID: strip it and forward transparently.
      const cleanInit = { ...(init ?? {}), headers }
      return originalFetch.call(globalThis, isRequestObj ? new Request(input, { headers }) : input, cleanInit)
    }

    return onIntercept({
      correlationId,
      contextEntry,
      url,
      method,
      headers,
      input,
      init,
      originalFetch,
    })
  }

  globalThis.fetch = wrappedFetch

  const dispose = () => {
    if (globalThis.fetch === wrappedFetch) {
      globalThis.fetch = originalFetch
    }
    pendingContexts.clear()
  }

  return { dispose, originalFetch }
}
