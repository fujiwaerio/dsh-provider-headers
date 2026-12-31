/**
 * Persistent client-identity & per-session state store.
 *
 * Persists `installationId` and per-session identifiers (`sessionUuid`,
 * `threadId`, `contextWindowId`, `windowNumber`, `turnIndex`) atomically to
 * `$DSH_HOME/storages/provider-headers/state.json` so requests within the same
 * DSH session follow the target client's real lifecycle even across restarts,
 * instead of regenerating everything or hardcoding static values.
 */
import crypto from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'

const MAX_SESSION_STATES = 500
const PERSIST_DEBOUNCE_MS = 400

/** Generate a standards-compliant RFC 9562 UUIDv7 (matching Codex session/thread/turn IDs). */
export function randomUuidV7() {
  const bytes = crypto.randomBytes(16)
  const ms = BigInt(Date.now())
  bytes[0] = Number((ms >> 40n) & 0xffn)
  bytes[1] = Number((ms >> 32n) & 0xffn)
  bytes[2] = Number((ms >> 24n) & 0xffn)
  bytes[3] = Number((ms >> 16n) & 0xffn)
  bytes[4] = Number((ms >> 8n) & 0xffn)
  bytes[5] = Number(ms & 0xffn)
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function isUuidLike(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value))
}

/**
 * Default persistent state path inside DSH's storages directory.
 */
export function defaultStatePath() {
  const dshHome = process.env.DSH_HOME || join(os.homedir(), '.dsh')
  return join(dshHome, 'storages', 'provider-headers', 'state.json')
}

export class SessionStateStore {
  /** @type {string | null} */
  _statePath
  /** @type {string} */
  _installationId
  /** @type {Map<string, { sessionUuid: string, threadId: string, contextWindowId: string, windowNumber: number, turnIndex: number, createdAt: number, lastUsed: number, resumedFromDisk: boolean }>} */
  _sessions = new Map()
  /** @type {ReturnType<typeof setTimeout> | null} */
  _flushTimer = null
  _dirty = false

  /**
   * @param {{ statePath?: string | null }} [options]
   *   Pass `statePath: null` for purely in-memory mode (e.g. unit tests).
   */
  constructor(options = {}) {
    this._statePath = options.statePath === undefined ? null : options.statePath
    this._installationId = crypto.randomUUID()
    if (this._statePath) {
      this._loadFromDisk()
    }
  }

  get installationId() {
    return this._installationId
  }

  get statePath() {
    return this._statePath
  }

  _loadFromDisk() {
    if (!this._statePath) return
    try {
      const raw = readFileSync(this._statePath, 'utf8')
      const data = JSON.parse(raw)
      if (data && typeof data === 'object') {
        if (typeof data.installationId === 'string' && isUuidLike(data.installationId)) {
          this._installationId = data.installationId
        }
        if (data.sessions && typeof data.sessions === 'object') {
          const entries = Object.entries(data.sessions)
            .filter(([, v]) => v && typeof v === 'object' && typeof v.sessionUuid === 'string')
            .sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0))
            .slice(-MAX_SESSION_STATES)
          for (const [k, v] of entries) {
            this._sessions.set(k, {
              sessionUuid: v.sessionUuid,
              threadId: typeof v.threadId === 'string' ? v.threadId : v.sessionUuid,
              contextWindowId: typeof v.contextWindowId === 'string' ? v.contextWindowId : randomUuidV7(),
              windowNumber: Number.isInteger(v.windowNumber) ? v.windowNumber : 0,
              turnIndex: Number.isInteger(v.turnIndex) ? v.turnIndex : 0,
              lastCompactionId: typeof v.lastCompactionId === 'string' ? v.lastCompactionId : null,
              createdAt: Number.isFinite(v.createdAt) ? v.createdAt : Date.now(),
              lastUsed: Number.isFinite(v.lastUsed) ? v.lastUsed : Date.now(),
              resumedFromDisk: true,
            })
          }
        }
      }
    } catch {
      // Fresh state file; will be created on first flush.
      this._dirty = true
      this.flush()
    }
  }

  _scheduleFlush() {
    if (!this._statePath) return
    this._dirty = true
    if (this._flushTimer) return
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null
      this.flush()
    }, PERSIST_DEBOUNCE_MS)
    if (typeof this._flushTimer.unref === 'function') this._flushTimer.unref()
  }

  /** Atomically flush pending state to disk. */
  flush() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer)
      this._flushTimer = null
    }
    if (!this._statePath || !this._dirty) return
    try {
      mkdirSync(dirname(this._statePath), { recursive: true, mode: 0o700 })
      const sessionsObj = {}
      for (const [k, v] of this._sessions.entries()) {
        sessionsObj[k] = {
          sessionUuid: v.sessionUuid,
          threadId: v.threadId,
          contextWindowId: v.contextWindowId,
          windowNumber: v.windowNumber,
          turnIndex: v.turnIndex,
          ...(v.lastCompactionId ? { lastCompactionId: v.lastCompactionId } : {}),
          createdAt: v.createdAt,
          lastUsed: v.lastUsed,
        }
      }
      const payload = JSON.stringify({
        version: 1,
        installationId: this._installationId,
        sessions: sessionsObj,
      }, null, 2)
      const tmp = `${this._statePath}.tmp.${process.pid}.${Date.now()}`
      writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this._statePath)
      this._dirty = false
    } catch {
      // Non-fatal: keep operating in memory if filesystem is temporarily unavailable.
    }
  }

  /**
   * Advance and return per-request state for a DSH session.
   * Same `(provider, sessionId)` keeps stable `sessionUuid`, `threadId`,
   * `contextWindowId`, `windowId`, while advancing `turnIndex` and minting
   * a fresh UUIDv7 `turnId` per turn (persisted across restarts).
   *
   * @param {string | undefined} sessionId
   * @param {string} [scopeKey]
   */
  nextTurn(sessionId, scopeKey = '') {
    const key = sessionId
      ? (scopeKey ? `${scopeKey}:${sessionId}` : String(sessionId))
      : '__ephemeral__'
    let entry = this._sessions.get(key)
    let isBrandNew = false
    if (!entry) {
      isBrandNew = true
      if (this._sessions.size >= MAX_SESSION_STATES) {
        const oldestKey = this._sessions.keys().next().value
        if (oldestKey !== undefined) this._sessions.delete(oldestKey)
      }
      const derivedUuid = sessionId && isUuidLike(sessionId) ? sessionId : randomUuidV7()
      const now = Date.now()
      entry = {
        sessionUuid: derivedUuid,
        threadId: derivedUuid,
        contextWindowId: randomUuidV7(),
        windowNumber: 0,
        turnIndex: 0,
        lastCompactionId: null,
        createdAt: now,
        lastUsed: now,
        resumedFromDisk: false,
      }
      this._sessions.set(key, entry)
    } else {
      // Refresh LRU insertion order.
      this._sessions.delete(key)
      this._sessions.set(key, entry)
    }

    entry.turnIndex += 1
    entry.lastUsed = Date.now()

    if (isBrandNew && this._statePath) {
      this._dirty = true
      this.flush()
    } else {
      this._scheduleFlush()
    }

    const turnId = randomUuidV7()
    const historyInitialization = entry.resumedFromDisk ? 'resumed' : 'new'
    return {
      sessionId: sessionId || entry.sessionUuid,
      sessionUuid: entry.sessionUuid,
      threadId: entry.threadId,
      contextWindowId: entry.contextWindowId,
      windowNumber: entry.windowNumber,
      windowId: `${entry.sessionUuid}:${entry.windowNumber}`,
      turnIndex: entry.turnIndex,
      turnId,
      requestId: randomUuidV7(),
      installationId: this._installationId,
      historyInitialization,
      turnStartedAtUnixMs: Date.now(),
      timestamp: new Date().toISOString(),
    }
  }

  /**
   * Advance the context window after a successful compaction (`compaction/end`),
   * matching Codex's `state.advance_auto_compact_window()` lifecycle:
   * - increments `windowNumber` (updating `x-codex-window-id` to `<sessionUuid>:<windowNumber>`)
   * - rotates `contextWindowId` to a fresh UUIDv7
   * - keeps `sessionUuid`, `threadId`, and `installationId` intact
   * - deduplicates repeated notifications carrying the same `compactionId`
   *
   * @param {string} sessionId
   * @param {string | undefined} [compactionId]
   * @returns {number} Number of tracked provider-session entries advanced.
   */
  advanceWindow(sessionId, compactionId) {
    if (!sessionId || typeof sessionId !== 'string') return 0
    const suffix = `:${sessionId}`
    let advanced = 0
    const now = Date.now()
    for (const [key, entry] of this._sessions.entries()) {
      if (key !== sessionId && !key.endsWith(suffix)) continue
      if (compactionId && entry.lastCompactionId === compactionId) continue
      entry.windowNumber = (Number.isInteger(entry.windowNumber) ? entry.windowNumber : 0) + 1
      entry.contextWindowId = randomUuidV7()
      entry.lastCompactionId = compactionId ?? null
      entry.lastUsed = now
      advanced += 1
    }
    if (advanced > 0) {
      this._dirty = true
      if (this._statePath) this.flush()
    }
    return advanced
  }
}
