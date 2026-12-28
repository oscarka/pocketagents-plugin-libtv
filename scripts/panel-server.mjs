#!/usr/bin/env node
/**
 * Optional PocketAgents External Plugin v1.1 HTTP server for LibTV Studio.
 *
 * Implements PocketAgents EXTERNAL_PLUGIN_PROTOCOL.md:
 *   - GET  /health
 *   - POST /api/panel  (and /panel)
 *   - POST /api/action (and /action)
 *   - POST /api/events/user-spoke (and /events/user-spoke)
 *
 * Zero third-party dependencies. Listens on 127.0.0.1:8792 by default.
 */

import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, saveConfig } from '../lib/config.mjs'
import {
  buildHealthPayload,
  buildPanelResponse,
  handlePanelAction,
} from '../lib/panel-logic.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const LOOPBACK_HOST_HEADER_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::\d{1,5})?$/i

export function isLoopbackBindHost(host = '127.0.0.1') {
  const h = String(host || '').trim().toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

function isAllowedLoopbackHostHeader(hostHeader = '') {
  const h = String(hostHeader || '').trim()
  if (!h) return true
  return LOOPBACK_HOST_HEADER_RE.test(h)
}

function readVersion() {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version || '0.1.0'
  } catch {
    return '0.1.0'
  }
}

function checkBearerAuth(req, expectedToken = '') {
  if (!expectedToken) return true
  const auth = String(req.headers.authorization || '')
  if (!auth.startsWith('Bearer ')) return false
  const got = Buffer.from(auth.slice(7))
  const want = Buffer.from(expectedToken)
  if (got.length !== want.length) return false
  return timingSafeEqual(got, want)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new Error('Payload too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

export function createPanelHttpServer({
  token = '',
  env = process.env,
  version = readVersion(),
  enforceLoopbackHost = true,
} = {}) {
  return createServer(async (req, res) => {
    try {
      if (enforceLoopbackHost && !isAllowedLoopbackHostHeader(req.headers.host)) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden Host' })
      }
      const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = urlObj.pathname.replace(/\/+$/, '') || '/'

      if (!checkBearerAuth(req, token)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      }

      if (req.method === 'GET' && pathname === '/health') {
        const cfg = loadConfig({ env })
        return sendJson(res, 200, buildHealthPayload(cfg, version))
      }

      if (req.method === 'POST' && (pathname === '/api/panel' || pathname === '/panel')) {
        const body = await readJsonBody(req)
        const cfg = loadConfig({ env })
        return sendJson(res, 200, buildPanelResponse(body, cfg))
      }

      if (req.method === 'POST' && (pathname === '/api/action' || pathname === '/action')) {
        const body = await readJsonBody(req)
        const cfg = loadConfig({ env })
        const result = handlePanelAction(body, cfg, next => saveConfig(next, { env }).config)
        return sendJson(res, result.ok ? 200 : 400, result)
      }

      if (
        req.method === 'POST'
        && (pathname === '/api/events/user-spoke' || pathname === '/events/user-spoke')
      ) {
        await readJsonBody(req).catch(() => ({}))
        return sendJson(res, 200, { ok: true })
      }

      return sendJson(res, 404, { ok: false, error: 'Not Found' })
    } catch (err) {
      const code = err?.message === 'Payload too large' ? 413 : 400
      return sendJson(res, code, { ok: false, error: err?.message || 'Bad Request' })
    }
  })
}

export async function startPanelServer({
  host = '127.0.0.1',
  port = 8792,
  token = '',
  env = process.env,
} = {}) {
  const loopback = isLoopbackBindHost(host)
  const cleanToken = String(token || '').trim()
  if (!loopback && !cleanToken) {
    throw new Error(`Refusing to bind non-loopback host "${host}" without a Bearer token (pass --token or set LIBTV_PANEL_TOKEN).`)
  }
  const server = createPanelHttpServer({
    token: cleanToken,
    env,
    enforceLoopbackHost: loopback,
  })
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(port, host, () => resolvePromise())
  })
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  console.log(`📺 LibTV Studio PocketAgents panel listening on http://${host}:${actualPort}`)
  if (token) console.log('   Auth: Bearer token enabled')
  console.log('   In PocketAgents → Settings → Extensions → External Plugins, add this URL to enable quick controls.')
  return server
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  startPanelServer({
    host: process.env.LIBTV_PANEL_HOST || '127.0.0.1',
    port: Number(process.env.LIBTV_PANEL_PORT || 8792),
    token: process.env.LIBTV_PANEL_TOKEN || '',
  }).catch(err => {
    console.error(`❌ Failed to start panel server: ${err.message}`)
    process.exit(1)
  })
}
