#!/usr/bin/env node
/**
 * Wire-level HTTP outgoing request capture & Codex vs DSH header comparator.
 *
 * Usage:
 *   # 1. Start a local capture server (mock OpenAI Responses SSE — zero API quota spent):
 *   node tools/capture-compare.mjs serve --port 18923 --out /tmp/capture.jsonl --mock-sse
 *
 *   # 2. Or forward to a real upstream while recording redacted wire headers:
 *   node tools/capture-compare.mjs serve --port 18923 --out /tmp/capture.jsonl --upstream https://api.example.com
 *
 *   # 3. Compare Codex capture vs DSH capture and check for header leaks:
 *   node tools/capture-compare.mjs compare /tmp/codex.jsonl /tmp/dsh.jsonl
 */
import http from 'node:http'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const SENSITIVE_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
  'set-cookie',
])

const LEAK_PATTERNS = [
  /deepseek/i,
  /\bdsh\b/i,
  /x-dsh-/i,
  /x-stainless-/i,
  /undici/i,
]

function redactHeaderValue(name, value) {
  const lower = name.toLowerCase()
  const str = Array.isArray(value) ? value.join(', ') : String(value ?? '')
  if (SENSITIVE_KEYS.has(lower) || lower.includes('token') || lower.includes('secret') || lower.includes('api-key')) {
    if (lower === 'authorization' && /^bearer\s+/i.test(str)) return 'Bearer ***REDACTED***'
    return '***REDACTED***'
  }
  return str
}

function extractRawHeaders(rawHeaders) {
  const ordered = []
  const map = {}
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i]
    const val = redactHeaderValue(key, rawHeaders[i + 1])
    ordered.push([key, val])
    map[key.toLowerCase()] = val
  }
  return { ordered, map }
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv
  const opts = { _: [] }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = rest[i + 1]
      if (next && !next.startsWith('--')) {
        opts[key] = next
        i += 1
      } else {
        opts[key] = true
      }
    } else {
      opts._.push(arg)
    }
  }
  return { cmd, opts }
}

function buildMockResponsesSse(model = 'gpt-5') {
  const respId = `resp_mock_${Date.now()}`
  const itemId = `msg_mock_${Date.now()}`
  const events = [
    {
      type: 'response.created',
      response: { id: respId, object: 'response', status: 'in_progress', model, output: [] },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: 'OK (captured)',
    },
    {
      type: 'response.output_text.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      text: 'OK (captured)',
    },
    {
      type: 'response.completed',
      response: {
        id: respId,
        object: 'response',
        status: 'completed',
        model,
        output: [{ id: itemId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK (captured)' }] }],
        usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
      },
    },
  ]
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
}

function runServe(opts) {
  const host = opts.host || '127.0.0.1'
  const port = Number(opts.port || 18923)
  const outPath = opts.out || '/tmp/dsh-capture.jsonl'
  const mockSse = Boolean(opts['mock-sse'])
  const upstream = opts.upstream ? String(opts.upstream).replace(/\/+$/, '') : null
  const label = opts.label || 'capture'

  if (opts.truncate) {
    writeFileSync(outPath, '')
  }

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const rawBody = Buffer.concat(chunks)
    let parsedBody = null
    try {
      parsedBody = JSON.parse(rawBody.toString('utf8'))
    } catch {
      // non-JSON or gzipped body
    }

    const { ordered, map } = extractRawHeaders(req.rawHeaders)
    const record = {
      label,
      timestamp: new Date().toISOString(),
      httpVersion: req.httpVersion,
      method: req.method,
      url: req.url,
      headersOrdered: ordered,
      headers: map,
      bodySize: rawBody.length,
      bodyModel: parsedBody?.model ?? null,
    }
    appendFileSync(outPath, `${JSON.stringify(record)}\n`)
    console.log(`[${label}] ${req.method} ${req.url} (${ordered.length} headers) -> recorded to ${outPath}`)

    if (upstream) {
      try {
        const targetUrl = `${upstream}${req.url}`
        const forwardHeaders = new Headers()
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]
          if (k.toLowerCase() === 'host') continue
          forwardHeaders.append(k, req.rawHeaders[i + 1])
        }
        const upRes = await fetch(targetUrl, {
          method: req.method,
          headers: forwardHeaders,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
        })
        console.log(`[${label}] upstream ${targetUrl} -> HTTP ${upRes.status}`)
        res.statusCode = upRes.status
        for (const [k, v] of upRes.headers.entries()) {
          if (k.toLowerCase() === 'transfer-encoding' || k.toLowerCase() === 'content-encoding' || k.toLowerCase() === 'content-length') continue
          res.setHeader(k, v)
        }
        if (upRes.body) {
          for await (const part of upRes.body) res.write(part)
        }
        res.end()
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(err?.message ?? err) }))
      }
      return
    }

    if (mockSse) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      res.end(buildMockResponsesSse(parsedBody?.model || 'gpt-5'))
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, captured: true }))
  })

  server.listen(port, host, () => {
    console.log(`Capture server [${label}] listening on http://${host}:${port} -> ${outPath}`)
  })
}

function loadLastRecord(filePath) {
  const text = readFileSync(filePath, 'utf8').trim()
  if (!text) throw new Error(`Empty capture file: ${filePath}`)
  const lines = text.split(/\r?\n/).filter(Boolean)
  // Prefer the last POST inference request (e.g. /responses or /chat/completions).
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const obj = JSON.parse(lines[i])
    if (obj.method === 'POST') return obj
  }
  return JSON.parse(lines[lines.length - 1])
}

function runCompare(files) {
  if (files.length < 2) {
    console.error('Usage: capture-compare.mjs compare <codex.jsonl> <dsh.jsonl>')
    process.exit(1)
  }
  const ref = loadLastRecord(files[0])
  const cand = loadLastRecord(files[1])

  const ignoreTransportHeaders = new Set(['host', 'content-length', 'connection', 'accept-encoding'])
  const refKeys = new Set(Object.keys(ref.headers).filter((k) => !ignoreTransportHeaders.has(k)))
  const candKeys = new Set(Object.keys(cand.headers).filter((k) => !ignoreTransportHeaders.has(k)))

  const missingInDsh = [...refKeys].filter((k) => !candKeys.has(k)).sort()
  const extraInDsh = [...candKeys].filter((k) => !refKeys.has(k)).sort()
  const common = [...refKeys].filter((k) => candKeys.has(k)).sort()

  const leaks = []
  for (const [k, v] of Object.entries(cand.headers)) {
    for (const pat of LEAK_PATTERNS) {
      if (pat.test(k) || pat.test(String(v))) {
        leaks.push({ header: k, value: v, matched: String(pat) })
        break
      }
    }
  }

  console.log('=== Wire Header Comparison ===')
  console.log(`Reference (Codex): ${ref.method} ${ref.url} (${ref.timestamp})`)
  console.log(`Candidate (DSH):   ${cand.method} ${cand.url} (${cand.timestamp})`)
  console.log('')

  console.log('--- Common Headers ---')
  for (const k of common) {
    const same = ref.headers[k] === cand.headers[k]
    console.log(`  [${same ? 'EXACT' : 'DIFF '}] ${k}`)
    if (same) {
      console.log(`          = ${cand.headers[k]}`)
    } else {
      console.log(`          Codex: ${ref.headers[k]}`)
      console.log(`          DSH:   ${cand.headers[k]}`)
    }
  }

  console.log('')
  console.log(`--- Missing in DSH (${missingInDsh.length}) ---`)
  for (const k of missingInDsh) {
    console.log(`  - ${k}: ${ref.headers[k]}`)
  }

  console.log('')
  console.log(`--- Extra in DSH (${extraInDsh.length}) ---`)
  for (const k of extraInDsh) {
    console.log(`  + ${k}: ${cand.headers[k]}`)
  }

  console.log('')
  console.log(`--- Leak Check (${leaks.length} findings) ---`)
  if (leaks.length === 0) {
    console.log('  PASS: No DSH / DeepSeek / Stainless / internal correlation leaks detected.')
  } else {
    for (const l of leaks) {
      console.log(`  LEAK: ${l.header}: ${l.value} (matched ${l.matched})`)
    }
    process.exitCode = 2
  }
}

const { cmd, opts } = parseArgs(process.argv.slice(2))
if (cmd === 'serve') {
  runServe(opts)
} else if (cmd === 'compare') {
  runCompare(opts._)
} else {
  console.error('Unknown command. Use "serve" or "compare".')
  process.exit(1)
}
