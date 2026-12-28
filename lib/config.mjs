import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const LIBTV_CANVAS_BASE_URL = 'https://www.liblib.tv/canvas?projectId='
export const LIBTV_REMOTE_MCP_URL = 'https://mcp.liblib.tv/mcp'
export const LIBTV_LANDING_ACTIVITY_URL = 'https://api2.liblib.art/api/www/landing-activities/getById?id=240'

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  libtvBin: '',
  defaultProjectUuid: '',
  preferredVideoModel: 'Seedance 2.6 Flash',
  preferredImageModel: 'Lib Image 2.6 Pro',
  watermark: 'auto', // 'auto' | 'false' | 'true'
  panelPort: 8792,
})

export function buildCanvasUrl(projectUuid = '') {
  const clean = String(projectUuid || '').trim()
  return clean ? `${LIBTV_CANVAS_BASE_URL}${encodeURIComponent(clean)}` : ''
}

export function expandHome(rawPath = '', home = homedir()) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  if (s === '~') return home
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return join(home, s.slice(2))
  }
  return s
}

export function getStateDir(env = process.env, home = homedir()) {
  const override = String(env?.LIBTV_PLUGIN_STATE_DIR || '').trim()
  if (override) return expandHome(override, home)
  return join(home, '.libtv-remote')
}

export function getConfigPath(env = process.env, home = homedir()) {
  return join(getStateDir(env, home), 'config.json')
}

export function getCredentialsPath(home = homedir()) {
  return join(home, '.libtv', 'credentials.json')
}

export function findLibtvBinary({ cfg = null, env = process.env, home = homedir() } = {}) {
  const isWin = process.platform === 'win32'
  const exeName = isWin ? 'libtv.exe' : 'libtv'
  const candidates = [
    String(env?.LIBTV_BIN || '').trim(),
    String(cfg?.libtvBin || '').trim(),
    join(home, '.libtv', exeName),
    '/usr/local/bin/libtv',
    '/opt/homebrew/bin/libtv',
  ]
    .map(p => (p ? expandHome(p, home) : ''))
    .filter(Boolean)

  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }

  // Fallback: scan PATH
  const pathSep = isWin ? ';' : ':'
  for (const dir of String(env?.PATH || '').split(pathSep)) {
    const clean = dir.trim()
    if (!clean) continue
    const full = join(clean, exeName)
    if (existsSync(full)) return full
  }
  return exeName
}

export function normalizeWatermarkPref(raw = 'auto') {
  const s = String(raw ?? 'auto').trim().toLowerCase()
  if (s === 'false' || s === '0' || s === 'no' || s === 'vip') return 'false'
  if (s === 'true' || s === '1' || s === 'yes') return 'true'
  return 'auto'
}

export function sanitizeConfig(raw = {}, { home = homedir() } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const portNum = Number(src.panelPort)
  const rawUuid = String(src.defaultProjectUuid || '').trim()
  const cleanUuid = /^[A-Za-z0-9_-]{8,64}$/.test(rawUuid) ? rawUuid : ''
  const rawBin = String(src.libtvBin || '').trim()
  const cleanBin = rawBin ? (isAbsolute(expandHome(rawBin, home)) ? resolve(expandHome(rawBin, home)) : rawBin) : ''
  return {
    version: 1,
    libtvBin: cleanBin,
    defaultProjectUuid: cleanUuid,
    preferredVideoModel: String(src.preferredVideoModel || DEFAULT_CONFIG.preferredVideoModel).trim().slice(0, 80),
    preferredImageModel: String(src.preferredImageModel || DEFAULT_CONFIG.preferredImageModel).trim().slice(0, 80),
    watermark: normalizeWatermarkPref(src.watermark),
    panelPort: Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
      ? portNum
      : DEFAULT_CONFIG.panelPort,
  }
}

export function loadConfig({ env = process.env, home = homedir() } = {}) {
  const configPath = getConfigPath(env, home)
  if (!existsSync(configPath)) {
    return sanitizeConfig(DEFAULT_CONFIG, { home })
  }
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    return sanitizeConfig(parsed, { home })
  } catch {
    return sanitizeConfig(DEFAULT_CONFIG, { home })
  }
}

export function saveConfig(nextConfig, { env = process.env, home = homedir() } = {}) {
  const stateDir = getStateDir(env, home)
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const clean = sanitizeConfig(nextConfig, { home })
  const configPath = getConfigPath(env, home)
  const tmpPath = `${configPath}.tmp.${process.pid}`
  writeFileSync(tmpPath, `${JSON.stringify(clean, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, configPath)
  try {
    chmodSync(configPath, 0o600)
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
  return { configPath, config: clean }
}

export function ensureParentDir(filePath) {
  mkdirSync(dirname(filePath), { recursive: true })
}
