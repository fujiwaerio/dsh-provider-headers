/**
 * Pluggable HTTP Transport Registry.
 *
 * Built-in transports:
 * - `'default'`: Native Node.js `fetch` (undici).
 * - `'node-http'`: Direct `node:http` / `node:https` transport that transmits
 *   ONLY the exact headers prepared by the pipeline (eliminating undici's
 *   auto-injected browser-fetch defaults `accept-language: *` and
 *   `sec-fetch-mode: cors`), with transparent gzip/deflate/br/zstd
 *   decompression and zero-buffer SSE streaming.
 *
 * External plugins (e.g. a future TLS-fingerprint-aware transport or proxy
 * adapter) can register named transports via
 * `ctx.providerHeaders.registerTransport(id, transport)`.
 */
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'

export const DEFAULT_TRANSPORT_ID = 'default'
export const NODE_HTTP_TRANSPORT_ID = 'node-http'
export const AUTO_TRANSPORT_ID = 'auto'

/**
 * Convert a Fetch `BodyInit` into a `Buffer` or `Readable` stream suitable for `node:http`.
 * @param {any} body
 * @returns {Promise<Buffer | Readable | null>}
 */
async function normalizeBody(body) {
  if (body === null || body === undefined) return null
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (typeof body.getReader === 'function') {
    return Readable.fromWeb(body)
  }
  if (typeof body.arrayBuffer === 'function') {
    return Buffer.from(await body.arrayBuffer())
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    return Readable.from(body)
  }
  return Buffer.from(String(body), 'utf8')
}

/**
 * Wrap a compressed `IncomingMessage` stream with a transparent decompressor.
 * @param {import('node:http').IncomingMessage} res
 * @returns {{ stream: Readable, decompressed: boolean }}
 */
function maybeDecompress(res) {
  const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase()
  if (!encoding || encoding === 'identity') {
    return { stream: res, decompressed: false }
  }
  let decoder = null
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decoder = zlib.createGunzip()
  } else if (encoding === 'deflate') {
    decoder = zlib.createInflate()
  } else if (encoding === 'br') {
    decoder = zlib.createBrotliDecompress()
  } else if (encoding === 'zstd' && typeof zlib.createZstdDecompress === 'function') {
    decoder = zlib.createZstdDecompress()
  }
  if (!decoder) {
    return { stream: res, decompressed: false }
  }
  res.pipe(decoder)
  res.on('error', (err) => decoder.destroy(err))
  return { stream: decoder, decompressed: true }
}

/**
 * Create a clean `node:http` / `node:https` `HttpTransport` that sends exact
 * headers without undici's browser-fetch default injections.
 */
export function createNodeHttpTransport() {
  const httpAgent = new http.Agent({ keepAlive: true })
  const httpsAgent = new https.Agent({ keepAlive: true })

  return {
    description: 'Direct node:http/https (no undici accept-language / sec-fetch-mode)',
    /**
     * @param {any} req
     * @returns {Promise<Response>}
     */
    async send(req) {
      const parsed = new URL(req.url)
      const isHttps = parsed.protocol === 'https:'
      if (!isHttps && parsed.protocol !== 'http:') {
        throw new TypeError(`node-http transport only supports http/https URLs (got ${parsed.protocol})`)
      }

      const body = await normalizeBody(req.body)
      /** @type {Record<string, string>} */
      const outHeaders = {}
      for (const [key, value] of req.headers.entries()) {
        outHeaders[key] = value
      }
      if (Buffer.isBuffer(body) && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        outHeaders['content-length'] = String(body.byteLength)
      }

      const signal = req.signal ?? null
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      }

      const mod = isHttps ? https : http
      const agent = isHttps ? httpsAgent : httpAgent

      return new Promise((resolve, reject) => {
        let settled = false
        const fail = (err) => {
          if (settled) return
          settled = true
          cleanupSignal()
          reject(err)
        }

        const clientReq = mod.request(parsed, {
          method: req.method,
          headers: outHeaders,
          agent,
        }, (res) => {
          if (settled) return
          settled = true

          const status = res.statusCode ?? 500
          const statusText = res.statusMessage ?? ''
          const { stream, decompressed } = maybeDecompress(res)

          const responseHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            const lower = k.toLowerCase()
            if (decompressed && (lower === 'content-encoding' || lower === 'content-length')) continue
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item)
            } else {
              responseHeaders.set(k, v)
            }
          }

          if (signal) {
            const onAbortDuringBody = () => {
              res.destroy(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
              stream.destroy(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
            }
            if (signal.aborted) {
              onAbortDuringBody()
            } else {
              signal.addEventListener('abort', onAbortDuringBody, { once: true })
              stream.once('close', () => signal.removeEventListener('abort', onAbortDuringBody))
              stream.once('end', () => signal.removeEventListener('abort', onAbortDuringBody))
            }
          }
          cleanupSignal()

          const noBodyStatus = status === 204 || status === 205 || status === 304 || req.method === 'HEAD'
          const webBody = noBodyStatus ? null : Readable.toWeb(stream)
          resolve(new Response(webBody, { status, statusText, headers: responseHeaders }))
        })

        const onAbort = () => {
          const reason = signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
          clientReq.destroy(reason)
          fail(reason)
        }
        const cleanupSignal = () => {
          if (signal) signal.removeEventListener('abort', onAbort)
        }
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true })
        }

        clientReq.on('error', fail)

        if (body === null) {
          clientReq.end()
        } else if (Buffer.isBuffer(body)) {
          clientReq.end(body)
        } else {
          body.on('error', (err) => {
            clientReq.destroy(err)
            fail(err)
          })
          body.pipe(clientReq)
        }
      })
    },
    destroy() {
      httpAgent.destroy()
      httpsAgent.destroy()
    },
  }
}

export class TransportRegistry {
  /** @type {Map<string, any>} */
  _transports = new Map()
  /** @type {() => typeof globalThis.fetch} */
  _getDefaultFetch
  _nodeHttpTransport

  /**
   * @param {() => typeof globalThis.fetch} getDefaultFetch
   */
  constructor(getDefaultFetch) {
    this._getDefaultFetch = getDefaultFetch
    this._transports.set(DEFAULT_TRANSPORT_ID, {
      description: 'Native Node.js fetch (undici)',
      send: (req) => this._getDefaultFetch()(req.url, req.finalInit),
    })
    this._nodeHttpTransport = createNodeHttpTransport()
    this._transports.set(NODE_HTTP_TRANSPORT_ID, this._nodeHttpTransport)
  }

  /**
   * Register a custom transport implementation.
   * @param {string} id
   * @param {{ send: (req: any, ctx: any) => Promise<Response>, description?: string }} transport
   * @returns {() => void} Disposer that unregisters the transport.
   */
  register(id, transport) {
    if (!id || typeof id !== 'string') {
      throw new TypeError('Transport ID must be a non-empty string')
    }
    if (id === DEFAULT_TRANSPORT_ID || id === NODE_HTTP_TRANSPORT_ID || id === AUTO_TRANSPORT_ID) {
      throw new Error(`Cannot overwrite reserved transport "${id}"`)
    }
    if (!transport || typeof transport.send !== 'function') {
      throw new TypeError(`Transport "${id}" must provide a send(req, ctx) function`)
    }
    this._transports.set(id, transport)
    return () => {
      if (this._transports.get(id) === transport) {
        this._transports.delete(id)
      }
    }
  }

  /**
   * Resolve a transport by ID, falling back to `'default'` when omitted or unknown.
   * @param {string | undefined} id
   */
  resolve(id) {
    const key = (id && id.trim() && id.trim() !== AUTO_TRANSPORT_ID) ? id.trim() : DEFAULT_TRANSPORT_ID
    const hit = this._transports.get(key)
    if (hit) return { id: key, transport: hit }
    return { id: DEFAULT_TRANSPORT_ID, transport: this._transports.get(DEFAULT_TRANSPORT_ID) }
  }

  /** List registered transport IDs and descriptions. */
  list() {
    return [
      { id: AUTO_TRANSPORT_ID, description: 'Follow ClientProfile / transportHeaderPolicy (recommended)' },
      ...[...this._transports.entries()].map(([id, t]) => ({
        id,
        description: t.description ?? '',
      })),
    ]
  }

  dispose() {
    this._nodeHttpTransport?.destroy?.()
  }
}
