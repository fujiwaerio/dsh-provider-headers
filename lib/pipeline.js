/**
 * Dynamic per-provider HTTP header transformation pipeline.
 *
 * Supports:
 * - Multi-criteria rule matching (provider, baseURL, model, purpose)
 * - Persistent per-session identity & monotonic turn counters (SessionStateStore)
 * - ClientProfile presets (e.g. `openai-codex-compat`) with automatic transport
 *   header policy (`follow-profile` / `clean-fetch-defaults` / `preserve`)
 * - Header cleaning (exact name, wildcard glob `*`, or `/regex/`)
 * - Dynamic header bindings & `{{template}}` interpolation
 * - Optional external ESM transform modules & Cordis-registered transforms
 * - Secret redaction for safe diagnostic capture
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { isAbsolute, resolve } from 'node:path'
import zlib from 'node:zlib'
import { SessionStateStore, randomUuidV7 } from './state-store.js'
import { AUTO_TRANSPORT_ID, DEFAULT_TRANSPORT_ID, NODE_HTTP_TRANSPORT_ID } from './transport.js'

export { SessionStateStore, randomUuidV7 }

/** Private internal header used only to correlate `llm-pi-ai/request-headers` with outgoing `fetch`. Never leaves the process. */
export const CORRELATION_HEADER = 'x-dsh-ph-ctx'

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cf-aig-authorization',
  'cookie',
  'set-cookie',
])

const FETCH_DEFAULT_CLEAN_PATTERNS = [
  'accept-language',
  'sec-fetch-*',
]

/**
 * Match a string against either a `/regex/flags` literal or a case-insensitive substring.
 * @param {string} value
 * @param {string} pattern
 */
export function matchPattern(value, pattern) {
  if (!pattern || !pattern.trim()) return true
  const trimmed = pattern.trim()
  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    const lastSlash = trimmed.lastIndexOf('/')
    const body = trimmed.slice(1, lastSlash)
    const flags = trimmed.slice(lastSlash + 1) || 'i'
    try {
      return new RegExp(body, flags).test(value)
    } catch {
      return false
    }
  }
  return value.toLowerCase().includes(trimmed.toLowerCase())
}

/**
 * Check whether a rule matches a `PiAiRequestHeaderContext`.
 * @param {any} rule
 * @param {{ provider: string, model: string, baseURL: string, purpose?: string }} request
 */
export function matchRule(rule, request) {
  if (!rule || rule.enabled === false) return false
  const match = rule.match ?? {}
  const providers = Array.isArray(match.providers)
    ? match.providers.map((p) => String(p).trim()).filter(Boolean)
    : []
  const hasUrlFilter = Boolean(match.baseUrlPattern && match.baseUrlPattern.trim())
  const hasModelFilter = Boolean(match.modelPattern && match.modelPattern.trim())
  const purposes = Array.isArray(match.purposes)
    ? match.purposes.map((p) => String(p).trim()).filter(Boolean)
    : []

  if (providers.length === 0 && !hasUrlFilter && !hasModelFilter && purposes.length === 0) {
    return false
  }
  if (providers.length > 0 && !providers.includes(request.provider)) {
    return false
  }
  if (hasUrlFilter && !matchPattern(request.baseURL || '', match.baseUrlPattern)) {
    return false
  }
  if (hasModelFilter && !matchPattern(request.model || '', match.modelPattern)) {
    return false
  }
  if (purposes.length > 0 && !purposes.includes(request.purpose || '')) {
    return false
  }
  return true
}

/**
 * Build a case-insensitive matcher for a header-cleaning pattern
 * (exact name, glob with `*`, or `/regex/`).
 * @param {string} pattern
 * @returns {(headerName: string) => boolean}
 */
export function compileHeaderMatcher(pattern) {
  const trimmed = String(pattern ?? '').trim()
  if (!trimmed) return () => false
  if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    const lastSlash = trimmed.lastIndexOf('/')
    const body = trimmed.slice(1, lastSlash)
    const flags = trimmed.slice(lastSlash + 1) || 'i'
    try {
      const re = new RegExp(body, flags.includes('i') ? flags : `${flags}i`)
      return (name) => re.test(name)
    } catch {
      return () => false
    }
  }
  if (trimmed.includes('*')) {
    const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    const re = new RegExp(`^${escaped}$`, 'i')
    return (name) => re.test(name)
  }
  const lower = trimmed.toLowerCase()
  return (name) => name.toLowerCase() === lower
}

/**
 * Remove headers matching any of the provided patterns.
 * @param {Headers} headers
 * @param {string[]} patterns
 */
export function applyCleanPatterns(headers, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return
  const matchers = patterns.map(compileHeaderMatcher)
  const keys = [...headers.keys()]
  for (const key of keys) {
    if (matchers.some((fn) => fn(key))) {
      headers.delete(key)
    }
  }
}

/**
 * Interpolate `{{var}}` placeholders in a header value template.
 * @param {string} template
 * @param {Record<string, string | number>} vars
 */
export function interpolateTemplate(template, vars) {
  return String(template).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    const val = vars[key]
    return val === undefined || val === null ? '' : String(val)
  })
}

let cachedOsDescriptor = null

function getOsDescriptor() {
  if (cachedOsDescriptor) return cachedOsDescriptor
  const platform = os.platform()
  const arch = os.arch()
  const archLabel = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : arch
  if (platform === 'linux') {
    try {
      const release = readFileSync('/etc/os-release', 'utf8')
      const nameMatch = /^NAME="?([^"\n]+)"?/m.exec(release)
      const verMatch = /^VERSION_ID="?([^"\n]+)"?/m.exec(release)
      if (nameMatch) {
        const distro = nameMatch[1].replace(/\s+GNU\/Linux$/i, '').trim()
        const ver = verMatch ? `${verMatch[1]}${verMatch[1].includes('.') ? '' : '.0.0'}` : os.release()
        cachedOsDescriptor = `${distro} ${ver}; ${archLabel}`
        return cachedOsDescriptor
      }
    } catch {
      // fall through
    }
    cachedOsDescriptor = `Linux ${os.release()}; ${archLabel}`
    return cachedOsDescriptor
  }
  const osLabel = platform === 'darwin' ? 'Mac OS' : platform === 'win32' ? 'Windows' : platform
  cachedOsDescriptor = `${osLabel} ${os.release()}; ${archLabel}`
  return cachedOsDescriptor
}

function buildCodexUserAgent(originator = 'codex_cli_rs', version = '0.180.0') {
  return `${originator}/${version} (${getOsDescriptor()}) unknown (${originator}; ${version})`
}

/**
 * Built-in ClientProfile specs.
 * Each profile declares whether it expects clean transport headers (no browser
 * `accept-language` / `sec-fetch-*` defaults) and how to synthesize its
 * stateful wire headers.
 */
export const CLIENT_PROFILES = {
  'openai-codex-compat': {
    preferNodeHttpTransport: true,
    cleanFetchDefaults: true,
    apply(headers, vars) {
      applyCleanPatterns(headers, [
        'x-stainless-*',
        'x-title',
        'http-referer',
        'x-dsh-*',
        ...FETCH_DEFAULT_CLEAN_PATTERNS,
      ])
      const originator = 'codex_cli_rs'
      if (typeof vars.url === 'string' && /\/responses(?:\?|$)/i.test(vars.url)) {
        headers.set('accept', 'text/event-stream')
      }
      // Codex Rust reqwest advertises `zstd,gzip` when zstd is supported.
      headers.set('accept-encoding', typeof zlib.createZstdDecompress === 'function' ? 'zstd,gzip' : 'gzip')
      headers.set('user-agent', buildCodexUserAgent(originator, '0.180.0'))
      headers.set('originator', originator)
      headers.set('session-id', vars.sessionUuid)
      headers.set('thread-id', vars.threadId)
      headers.set('x-client-request-id', vars.sessionUuid)
      headers.set('x-codex-window-id', vars.windowId)
      headers.set('x-codex-beta-features', 'remote_compaction_v2')
      headers.set('x-codex-turn-metadata', JSON.stringify({
        installation_id: vars.installationId,
        session_id: vars.sessionUuid,
        thread_id: vars.threadId,
        agent_name: '/root',
        turn_id: vars.turnId,
        window_id: vars.windowId,
        window_number: vars.windowNumber,
        context_window_id: vars.contextWindowId,
        request_kind: 'turn',
        history_initialization: vars.historyInitialization,
        root_turn_id: vars.turnId,
        thread_source: 'user',
        turn_trigger: 'user',
        sandbox: 'seccomp',
        sandbox_mode: 'workspace-write',
        auto_review_enabled: false,
        node_repl_auto_review_required: false,
        node_repl_disabled: false,
        turn_started_at_unix_ms: vars.turnStartedAtUnixMs,
        analytics_enabled: true,
        model: vars.model,
      }))
    },
  },
}

/**
 * Apply a built-in dynamic ClientProfile.
 * @param {string} profile
 * @param {Headers} headers
 * @param {Record<string, any>} vars
 */
export function applyPresetProfile(profile, headers, vars) {
  if (!profile || profile === 'custom') return null
  const spec = CLIENT_PROFILES[profile]
  if (!spec) return null
  spec.apply(headers, vars)
  return spec
}

/**
 * Apply structured dynamic header bindings.
 * @param {Headers} headers
 * @param {any} dynamic
 * @param {Record<string, any>} vars
 */
export function applyDynamicHeaders(headers, dynamic, vars) {
  if (!dynamic || typeof dynamic !== 'object') return
  if (dynamic.sessionIdHeader && dynamic.sessionIdHeader.trim()) {
    headers.set(dynamic.sessionIdHeader.trim(), vars.sessionUuid)
  }
  if (dynamic.threadIdHeader && dynamic.threadIdHeader.trim()) {
    headers.set(dynamic.threadIdHeader.trim(), vars.threadId)
  }
  if (dynamic.turnMetadataHeader && dynamic.turnMetadataHeader.trim()) {
    headers.set(dynamic.turnMetadataHeader.trim(), JSON.stringify({
      installation_id: vars.installationId,
      session_id: vars.sessionUuid,
      thread_id: vars.threadId,
      turn_id: vars.turnId,
      window_id: vars.windowId,
      context_window_id: vars.contextWindowId,
      turn_index: vars.turnIndex,
      model: vars.model,
    }))
  }
}

/** @type {Map<string, Function>} */
const loadedTransformCache = new Map()

async function loadTransformModule(modulePath) {
  const trimmed = String(modulePath ?? '').trim()
  if (!trimmed) return null
  const abs = isAbsolute(trimmed) ? trimmed : resolve(process.cwd(), trimmed)
  if (loadedTransformCache.has(abs)) return loadedTransformCache.get(abs)
  const mod = await import(pathToFileURL(abs).href)
  const fn = typeof mod.transform === 'function'
    ? mod.transform
    : typeof mod.default === 'function'
      ? mod.default
      : null
  if (!fn) {
    throw new TypeError(`Transform module "${abs}" must export a transform(ctx, headers) function`)
  }
  loadedTransformCache.set(abs, fn)
  return fn
}

/**
 * Execute the full ordered header transformation pipeline for one outgoing request.
 *
 * @param {object} params
 * @param {Headers} params.headers
 * @param {Array<any>} params.matchedRules
 * @param {{ provider: string, model: string, baseURL: string, sessionId?: string, purpose?: string }} params.request
 * @param {string} params.url
 * @param {string} params.method
 * @param {SessionStateStore} params.sessionStore
 * @param {Map<string, Function>} [params.registeredTransforms]
 * @param {{ warn?: (msg: string) => void }} [params.logger]
 * @returns {Promise<{ transportId: string, vars: Record<string, any> }>}
 */
export async function applyHeaderPipeline({
  headers,
  matchedRules,
  request,
  url,
  method,
  sessionStore,
  registeredTransforms,
  logger,
}) {
  headers.delete(CORRELATION_HEADER)

  const turn = sessionStore.nextTurn(request.sessionId, request.provider)
  const vars = {
    ...turn,
    provider: request.provider,
    model: request.model,
    baseURL: request.baseURL,
    purpose: request.purpose ?? '',
    url,
    method,
  }

  let explicitTransportId = AUTO_TRANSPORT_ID
  let autoPrefersNodeHttp = false

  for (const rule of matchedRules) {
    const policy = rule.transportHeaderPolicy || 'follow-profile'

    // 1. Built-in ClientProfile (if any)
    const profileSpec = applyPresetProfile(rule.profile, headers, vars)

    // 2. Apply transportHeaderPolicy
    if (policy === 'clean-fetch-defaults') {
      applyCleanPatterns(headers, FETCH_DEFAULT_CLEAN_PATTERNS)
      autoPrefersNodeHttp = true
    } else if (policy === 'follow-profile') {
      if (profileSpec?.preferNodeHttpTransport) {
        autoPrefersNodeHttp = true
      }
    } else if (policy === 'preserve') {
      autoPrefersNodeHttp = false
    }

    // 3. Explicit cleaning (exact, wildcard glob, or /regex/)
    applyCleanPatterns(headers, rule.clean)

    // 4. Structured dynamic bindings
    applyDynamicHeaders(headers, rule.dynamic, vars)

    // 5. Explicit sets with template interpolation
    if (rule.set && typeof rule.set === 'object') {
      for (const [key, rawValue] of Object.entries(rule.set)) {
        const name = String(key).trim()
        if (!name) continue
        if (rawValue === null || rawValue === undefined) {
          headers.delete(name)
        } else {
          headers.set(name, interpolateTemplate(rawValue, vars))
        }
      }
    }

    // 6. Optional custom transform (registered by ID or loaded from local ESM file)
    if (rule.transformModule && rule.transformModule.trim()) {
      const ref = rule.transformModule.trim()
      try {
        const fn = registeredTransforms?.get(ref) ?? await loadTransformModule(ref)
        if (fn) {
          await fn({ request, vars, url, method, rule }, headers)
        }
      } catch (err) {
        logger?.warn?.(`provider-headers: transform "${ref}" failed for rule "${rule.id}": ${err?.message ?? err}`)
      }
    }

    // 7. Transport binding (explicit non-auto wins)
    const tid = rule.transportId ? String(rule.transportId).trim() : AUTO_TRANSPORT_ID
    if (tid && tid !== AUTO_TRANSPORT_ID) {
      explicitTransportId = tid
    }
  }

  headers.delete(CORRELATION_HEADER)

  const transportId = explicitTransportId !== AUTO_TRANSPORT_ID
    ? explicitTransportId
    : (autoPrefersNodeHttp ? NODE_HTTP_TRANSPORT_ID : DEFAULT_TRANSPORT_ID)

  return { transportId, vars }
}

/**
 * Produce a redacted plain-object snapshot of a `Headers` instance for safe
 * diagnostics and comparison logs.
 * @param {Headers} headers
 * @returns {Record<string, string>}
 */
export function redactHeaders(headers) {
  /** @type {Record<string, string>} */
  const result = {}
  for (const [rawKey, value] of headers.entries()) {
    const key = rawKey.toLowerCase()
    if (SENSITIVE_HEADERS.has(key) || key.includes('token') || key.includes('secret') || key.includes('api-key')) {
      if (key === 'authorization' && /^bearer\s+/i.test(value)) {
        result[key] = 'Bearer ***REDACTED***'
      } else {
        result[key] = '***REDACTED***'
      }
    } else {
      result[key] = value
    }
  }
  return result
}
