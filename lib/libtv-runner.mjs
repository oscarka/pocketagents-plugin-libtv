import { execFile, spawn } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, sep } from 'node:path'
import { promisify } from 'node:util'
import { buildCanvasUrl, findLibtvBinary, loadConfig } from './config.mjs'

const execFileAsync = promisify(execFile)
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024

export const LIBTV_CLI_INSTALL_CMD = 'curl -fsSL https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.sh | bash'
export const LIBTV_CLI_INSTALL_PS1 = 'irm https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.ps1 | iex'

export function isCliMissingError(res = null) {
  if (!res || res.ok) return false
  if (res.code === 'ENOENT') return true
  const msg = String(res.error || res.stderr || '')
  return /\bENOENT\b|command not found|not recognized as an internal|No such file or directory/i.test(msg)
}

export async function runInteractiveWebLogin({
  bin = '',
  openBrowser = true,
  waitSeconds = 120,
  cwd = process.cwd(),
  env = process.env,
  spawnImpl = spawn,
} = {}) {
  const cfg = loadConfig({ env })
  const resolvedBin = bin || findLibtvBinary({ cfg, env })
  const timeoutMs = Math.max(15, Math.min(180, Number(waitSeconds) || 120)) * 1000
  const cliArgs = ['login', 'web']
  if (openBrowser !== false) cliArgs.push('--open')

  return new Promise(resolvePromise => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let loginUrl = ''
    let child

    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }

    try {
      child = spawnImpl(resolvedBin, cliArgs, {
        cwd,
        env: { ...env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      finish({
        ok: false,
        code: err?.code || 1,
        error: err?.message || 'Failed to launch libtv login web',
      })
      return
    }

    const extractUrl = text => {
      if (loginUrl) return
      const m = String(text || '').match(/https:\/\/www\.(?:libtv\.com|liblib\.tv)\/[^\s"'<>]+callback_url=[^\s"'<>]+/i)
      if (m) loginUrl = m[0]
    }

    child.stdout?.on('data', chunk => {
      const s = chunk.toString('utf8')
      stdout += s
      extractUrl(s)
    })
    child.stderr?.on('data', chunk => {
      const s = chunk.toString('utf8')
      stderr += s
      extractUrl(s)
    })
    child.on('error', err => {
      finish({
        ok: false,
        code: err?.code || 1,
        loginUrl,
        error: err?.message || 'libtv login web error',
      })
    })
    child.on('exit', code => {
      const altUrl = loginUrl ? loginUrl.replace('https://www.libtv.com/', 'https://www.liblib.tv/') : ''
      if (code === 0) {
        finish({
          ok: true,
          code: 0,
          loginUrl,
          alternateLiblibUrl: altUrl && altUrl !== loginUrl ? altUrl : '',
          data: parseCliJsonOutput(stdout),
          stderr: stderr.trim(),
        })
      } else {
        finish({
          ok: false,
          code: code ?? 1,
          loginUrl,
          alternateLiblibUrl: altUrl && altUrl !== loginUrl ? altUrl : '',
          error: stderr.trim().slice(0, 600) || `libtv login web exited with code ${code}`,
        })
      }
    })

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      const altUrl = loginUrl ? loginUrl.replace('https://www.libtv.com/', 'https://www.liblib.tv/') : ''
      finish({
        ok: false,
        timedOut: true,
        loginUrl,
        alternateLiblibUrl: altUrl && altUrl !== loginUrl ? altUrl : '',
        error: `等待浏览器登录授权超时（${Math.round(timeoutMs / 1000)} 秒），请重新调用 libtv_login 再次弹出登录窗。`,
      })
    }, timeoutMs)
  })
}

const PROJECT_UUID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const ALLOWED_UPLOAD_EXT_MAP = Object.freeze({
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.bmp': 'image',
  '.tif': 'image',
  '.tiff': 'image',
  '.heic': 'image',
  '.heif': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.m4v': 'video',
  '.mkv': 'video',
  '.avi': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.aac': 'audio',
  '.ogg': 'audio',
  '.flac': 'audio',
})
const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.libtv',
  '.libtv-remote',
  '.dsh',
  '.aws',
  '.gnupg',
  '.kube',
  '.git',
])
const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|\.deploy\.env|credentials\.json|registry\.json|\.netrc|\.npmrc|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|.*\.(?:pem|key|p12|pfx))$/i

export function validateProjectUuid(raw = '') {
  const s = String(raw || '').trim()
  if (!s) return { ok: false, error: 'project_id 不能为空' }
  if (!PROJECT_UUID_RE.test(s)) {
    return { ok: false, error: 'project_id 格式无效（仅允许字母/数字开头，长度 8-64 位的字母、数字、连字符和下划线）' }
  }
  return { ok: true, value: s }
}

export function validateSafeCliToken(raw = '', fieldName = 'arg', { maxLen = 160 } = {}) {
  const s = String(raw || '').trim()
  if (!s) return { ok: false, error: `${fieldName} 不能为空` }
  if (s.length > maxLen) {
    return { ok: false, error: `${fieldName} 长度超出限制（最多 ${maxLen} 字符）` }
  }
  if (CONTROL_CHAR_RE.test(s)) {
    return { ok: false, error: `${fieldName} 包含非法控制字符` }
  }
  if (s.startsWith('-')) {
    return { ok: false, error: `${fieldName} 不能以 "-" 开头（防止 CLI 选项注入）` }
  }
  return { ok: true, value: s }
}

function hasSensitivePathComponent(targetPath = '') {
  const parts = String(targetPath || '').split(/[\\/]+/).filter(Boolean)
  for (const part of parts) {
    if (SENSITIVE_DIR_SEGMENTS.has(part.toLowerCase())) return true
  }
  const base = basename(String(targetPath || ''))
  if (SENSITIVE_BASENAME_RE.test(base)) return true
  // Also protect ~/.config/gh and ~/.config/gcloud style credential trees
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i].toLowerCase() === '.config' && /^(gh|gcloud|clash|mihomo)$/i.test(parts[i + 1])) {
      return true
    }
  }
  return false
}

export function validateUploadMediaPath(absPath = '') {
  const raw = String(absPath || '').trim()
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: 'local_file 路径无效' }
  }
  if (hasSensitivePathComponent(raw)) {
    return { ok: false, error: '拒绝上传敏感目录或凭据文件（安全防护）' }
  }
  if (!existsSync(raw)) {
    return { ok: false, error: `本地文件不存在：${raw}` }
  }
  let realPath = raw
  try {
    realPath = realpathSync(raw)
  } catch {
    return { ok: false, error: `无法解析文件路径：${raw}` }
  }
  if (hasSensitivePathComponent(realPath)) {
    return { ok: false, error: '拒绝上传指向敏感目录或凭据文件的软链接（安全防护）' }
  }
  let st
  try {
    st = statSync(realPath)
  } catch {
    return { ok: false, error: `无法读取文件状态：${raw}` }
  }
  if (!st.isFile()) {
    return { ok: false, error: 'local_file 必须是普通媒体文件，不能是目录或设备文件' }
  }
  const ext = extname(realPath).toLowerCase()
  const detectedType = ALLOWED_UPLOAD_EXT_MAP[ext]
  if (!detectedType) {
    return {
      ok: false,
      error: `不支持的文件扩展名「${ext || '(无后缀)'}」：出于安全限制，仅允许上传图片、视频或音频媒体文件`,
    }
  }
  return { ok: true, realPath, detectedType, ext }
}

export function validateDownloadOutDir(absDir = '') {
  const raw = String(absDir || '').trim()
  if (!raw || CONTROL_CHAR_RE.test(raw) || raw.startsWith('-')) {
    return { ok: false, error: 'out_dir 路径无效' }
  }
  const normalized = raw.endsWith(sep) ? raw.slice(0, -1) : raw
  if (hasSensitivePathComponent(normalized)) {
    return { ok: false, error: '拒绝将媒体文件下载写入敏感系统/凭据目录（安全防护）' }
  }
  return { ok: true, value: raw }
}

function extractJsonObjectsSequentially(text = '') {
  const results = []
  const len = text.length
  let i = 0
  while (i < len) {
    while (i < len && text[i] !== '{' && text[i] !== '[') i += 1
    if (i >= len) break
    const openChar = text[i]
    const closeChar = openChar === '{' ? '}' : ']'
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let j = i; j < len; j += 1) {
      const ch = text[j]
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }
      if (ch === '"') {
        inString = true
      } else if (ch === openChar) {
        depth += 1
      } else if (ch === closeChar) {
        depth -= 1
        if (depth === 0) {
          end = j + 1
          break
        }
      }
    }
    if (end < 0) break
    const slice = text.slice(i, end)
    try {
      results.push(JSON.parse(slice))
      i = end
    } catch {
      i += 1
    }
  }
  return results
}

export function parseCliJsonOutput(rawStdout = '') {
  const text = String(rawStdout || '').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    const seq = extractJsonObjectsSequentially(text)
    if (seq.length === 1) return seq[0]
    if (seq.length > 1) return seq
    return { rawText: text }
  }
}

export async function runLibtvCli(
  args = [],
  {
    bin = '',
    cwd = process.cwd(),
    timeoutMs = 120_000,
    env = process.env,
    parseJson = true,
    execImpl = execFileAsync,
  } = {},
) {
  const cfg = loadConfig({ env })
  const resolvedBin = bin || findLibtvBinary({ cfg, env })
  const childEnv = {
    ...env,
    // Keep non-interactive, clean JSON output
    NO_COLOR: '1',
  }
  try {
    const { stdout, stderr } = await execImpl(resolvedBin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      env: childEnv,
    })
    return {
      ok: true,
      bin: resolvedBin,
      args,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
      data: parseJson ? parseCliJsonOutput(stdout) : String(stdout || '').trim(),
    }
  } catch (err) {
    const stdout = String(err?.stdout || '')
    const stderr = String(err?.stderr || '')
    const parsedErr = parseJson ? parseCliJsonOutput(stdout) : null
    const errMsg = [
      parsedErr?.failedReason,
      parsedErr?.message,
      stderr.trim(),
      err?.message,
    ].find(Boolean) || 'libtv command failed'
    return {
      ok: false,
      bin: resolvedBin,
      args,
      code: err?.code ?? 1,
      stdout,
      stderr,
      data: parsedErr,
      error: String(errMsg).slice(0, 800),
    }
  }
}

function flattenNodeFrames(input) {
  const frames = []
  const visit = obj => {
    if (!obj || typeof obj !== 'object') return
    if (Array.isArray(obj)) {
      for (const entry of obj) visit(entry)
      return
    }
    frames.push(obj)
    for (const k of ['node', 'created', 'run', 'result', 'output', 'data']) {
      if (obj[k] && typeof obj[k] === 'object') visit(obj[k])
    }
  }
  visit(input)
  return frames
}

export function extractUrlsFromNode(nodeObj = {}) {
  const frames = flattenNodeFrames(nodeObj)
  const urls = []
  const pushUrl = u => {
    const s = String(u || '').trim()
    if (s && /^https?:\/\//i.test(s) && !urls.includes(s)) urls.push(s)
  }
  for (const data of frames) {
    if (Array.isArray(data?.url)) {
      for (const u of data.url) pushUrl(u)
    } else if (typeof data?.url === 'string') {
      pushUrl(data.url)
    }
    if (Array.isArray(data?.urls)) {
      for (const u of data.urls) pushUrl(u)
    }
    for (const key of ['mediaUrl', 'videoUrl', 'imageUrl', 'previewPath', 'originalPath']) {
      if (typeof data?.[key] === 'string') pushUrl(data[key])
    }
    if (Array.isArray(data?.draftToFinal?.outputs)) {
      for (const o of data.draftToFinal.outputs) pushUrl(o?.url)
    }
    if (Array.isArray(data?.resourceMeta?.items)) {
      for (const it of data.resourceMeta.items) pushUrl(it?.sourceUrl || it?.url)
    }
    // Fallback: inspect JSON-encoded taskInfo.taskResult
    if (typeof data?.taskInfo?.taskResult === 'string' && data.taskInfo.taskResult.trim().startsWith('{')) {
      try {
        const tr = JSON.parse(data.taskInfo.taskResult)
        for (const bucket of [tr?.videos, tr?.images, tr?.audios]) {
          if (!Array.isArray(bucket)) continue
          for (const entry of bucket) {
            pushUrl(entry?.previewPath || entry?.originalPath || entry?.url)
          }
        }
      } catch {
        // ignore malformed taskResult
      }
    }
  }
  return urls
}

export function inferMediaType(nodeObj = {}, urls = []) {
  const rawType = String(nodeObj?.nodeType || nodeObj?.data?.type || nodeObj?.type || '').trim().toLowerCase()
  if (rawType === 'video' || rawType === 'video-clip') return 'video'
  if (rawType === 'image') return 'image'
  if (rawType === 'audio') return 'audio'
  if (rawType === 'text' || rawType === 'script' || rawType === 'storyboard') return rawType
  const first = String(urls[0] || '')
  if (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(first)) return 'video'
  if (/\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(first)) return 'image'
  if (/\.(mp3|wav|m4a|aac|ogg|flac)(\?|$)/i.test(first)) return 'audio'
  return rawType || 'asset'
}

function extractNodeMetadata(nodeObj = {}, groupName = '') {
  const data = nodeObj?.data && typeof nodeObj.data === 'object' ? nodeObj.data : nodeObj
  const params = data?.params && typeof data.params === 'object' ? data.params : {}
  const settings = params?.settings && typeof params.settings === 'object' ? params.settings : {}
  const model = String(params.model || data?.modelName || data?.model || '').trim().slice(0, 80)
  const rawPrompt = params.prompt || data?.prompt || data?.text || data?.content || ''
  const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim().slice(0, 600) : ''
  const resolution = String(settings.resolution || params.resolution || '').trim().slice(0, 24)
  const aspectRatio = String(settings.ratio || settings.aspect_ratio || params.ratio || '').trim().slice(0, 24)
  const rawDuration = Number(settings.duration ?? params.duration ?? 0)
  const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : 0
  const group = String(groupName || nodeObj?.groupName || data?.groupName || '').trim().slice(0, 64)

  const upstream = []
  const addUp = v => {
    const s = String(v || '').trim().slice(0, 64)
    if (s && !upstream.includes(s) && upstream.length < 6) upstream.push(s)
  }
  for (const list of [nodeObj?.left, data?.left, data?.upstream, data?.references]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string') addUp(item)
      else if (item && typeof item === 'object') addUp(item.name || item.nodeKey || item.id)
    }
  }
  if (prompt) {
    const re = /\{\{\s*Node\s+"([^"]{1,80})"\s*\}\}/g
    let m
    while ((m = re.exec(prompt)) !== null) {
      addUp(m[1])
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(prompt ? { prompt } : {}),
    ...(resolution ? { resolution } : {}),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(duration > 0 ? { duration } : {}),
    ...(group ? { group } : {}),
    ...(upstream.length > 0 ? { upstream } : {}),
  }
}

export function normalizeNodeToCanvasNode(nodeObj = {}, { groupName = '', projectId = '' } = {}) {
  const data = nodeObj?.data && typeof nodeObj.data === 'object' ? nodeObj.data : nodeObj
  const nodeKey = String(nodeObj?.nodeKey || nodeObj?.id || data?.nodeKey || '').trim()
  if (!nodeKey) return null
  const name = String(nodeObj?.name || data?.name || nodeKey).trim()
  const urls = extractUrlsFromNode(nodeObj)
  const mediaType = inferMediaType(nodeObj, urls)
  const metaItem = Array.isArray(data?.resourceMeta?.items) ? data.resourceMeta.items[0] : null
  const width = Number(metaItem?.width || metaItem?.encodedWidth || data?.contentWidth || 0) || 0
  const height = Number(metaItem?.height || metaItem?.encodedHeight || data?.contentHeight || 0) || 0
  const poster = String(data?.poster || '').trim()
  const thumbUrl = poster || (mediaType === 'image' ? (urls[0] || '') : '')
  const rawStatus = data?.taskInfo?.status
  const statusStr = data?.taskInfo?.loading || rawStatus === 1
    ? 'running'
    : rawStatus === 2 || urls.length > 0 || mediaType === 'text' || mediaType === 'script' || mediaType === 'storyboard'
      ? 'succeeded'
      : rawStatus === 3
        ? 'failed'
        : rawStatus === 4
          ? 'timeout'
          : 'ready'

  return {
    node_id: nodeKey,
    name,
    type: mediaType,
    status: statusStr,
    ...extractNodeMetadata(nodeObj, groupName),
    ...(urls[0] ? { media_url: urls[0] } : {}),
    ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
    ...(width > 0 ? { width: Math.round(width) } : {}),
    ...(height > 0 ? { height: Math.round(height) } : {}),
    ...(projectId ? { project_id: projectId } : {}),
  }
}

export function attachCanvasDownstreamLinks(canvasNodes = []) {
  if (!Array.isArray(canvasNodes) || canvasNodes.length === 0) return []
  const byId = new Map()
  const byName = new Map()
  for (const n of canvasNodes) {
    if (!n || typeof n !== 'object') continue
    if (n.node_id) byId.set(String(n.node_id), n)
    if (n.name) byName.set(String(n.name), n)
  }
  const downstreamMap = new Map()
  for (const n of canvasNodes) {
    if (!n || !Array.isArray(n.upstream)) continue
    for (const ref of n.upstream) {
      const target = byId.get(String(ref)) || byName.get(String(ref))
      if (!target || target === n) continue
      const key = target.node_id || target.name
      if (!downstreamMap.has(key)) downstreamMap.set(key, [])
      const arr = downstreamMap.get(key)
      const label = n.name || n.node_id
      if (label && !arr.includes(label) && arr.length < 6) arr.push(label)
    }
  }
  return canvasNodes.map(n => {
    const key = n.node_id || n.name
    const down = downstreamMap.get(key)
    return down && down.length > 0 ? { ...n, downstream: down } : n
  })
}

/**
 * Normalize a LibTV node detail object into PocketAgents Studio's native `items[]` entry.
 *
 * - When `asAsset === true`, emits `asset_id` (and omits `node_id` / `status: "succeeded"`) so
 *   PocketAgents `extractStudioTelemetry()` mounts it in the 2-column selectable Reference Asset Picker.
 * - When `asAsset === false`, emits `node_id` + `status: "succeeded"` + `media_url` so
 *   PocketAgents mounts it in the 16:9 inline video/image Generated Media Gallery.
 */
export function normalizeNodeToStudioItem(nodeObj = {}, { asAsset = false, projectId = '', groupName = '' } = {}) {
  const data = nodeObj?.data && typeof nodeObj.data === 'object' ? nodeObj.data : nodeObj
  const nodeKey = String(nodeObj?.nodeKey || nodeObj?.id || data?.nodeKey || '').trim()
  if (!nodeKey) return null
  const name = String(nodeObj?.name || data?.name || nodeKey).trim()
  const urls = extractUrlsFromNode(nodeObj)
  const mediaType = inferMediaType(nodeObj, urls)
  const metaItem = Array.isArray(data?.resourceMeta?.items) ? data.resourceMeta.items[0] : null
  const width = Number(metaItem?.width || metaItem?.encodedWidth || data?.contentWidth || 0) || 0
  const height = Number(metaItem?.height || metaItem?.encodedHeight || data?.contentHeight || 0) || 0
  const poster = String(data?.poster || '').trim()
  const thumbUrl = poster || (mediaType === 'image' ? (urls[0] || '') : '')
  const extraMeta = extractNodeMetadata(nodeObj, groupName)

  if (asAsset) {
    return {
      asset_id: nodeKey,
      name,
      type: mediaType,
      ...(extraMeta.group ? { group: extraMeta.group } : {}),
      ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
      ...(width > 0 ? { width: Math.round(width) } : {}),
      ...(height > 0 ? { height: Math.round(height) } : {}),
      ...(projectId ? { path: `canvas:${projectId}` } : {}),
    }
  }

  const rawStatus = data?.taskInfo?.status
  const statusStr = rawStatus === 2 || urls.length > 0
    ? 'succeeded'
    : rawStatus === 3
      ? 'failed'
      : rawStatus === 4
        ? 'timeout'
        : 'ready'

  return {
    node_id: nodeKey,
    name,
    type: mediaType,
    status: statusStr,
    ...extraMeta,
    ...(urls[0] ? { media_url: urls[0] } : {}),
    ...(urls.length > 0 ? { media_urls: urls } : {}),
    ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
    ...(width > 0 ? { width: Math.round(width) } : {}),
    ...(height > 0 ? { height: Math.round(height) } : {}),
  }
}

export function normalizeRunResultToStudioPayload(runRes, {
  toolName = 'libtv_create_video',
  mediaType = 'video',
  projectId = '',
  nodeName = '',
  appliedParams = null,
} = {}) {
  const frames = flattenNodeFrames(runRes?.data)
  let nodeKey = ''
  let taskId = ''
  let finalName = ''
  let explicitOkFalse = false
  let rawStatus = null
  let failedReason = ''
  let poster = ''
  let width = 0
  let height = 0

  for (const f of frames) {
    const nk = String(f.newNodeKey || f.nodeKey || f.id || '').trim()
    if (nk) nodeKey = nk
    const tk = String(f.taskId || f.taskInfo?.taskId || '').trim()
    if (tk) taskId = tk
    const nm = String(f.name || '').trim()
    if (nm) finalName = nm
    if (f.ok === false) explicitOkFalse = true
    if (f.status !== undefined && f.status !== null) rawStatus = f.status
    if (f.taskInfo?.status !== undefined && f.taskInfo?.status !== null) rawStatus = f.taskInfo.status
    if (typeof f.failedReason === 'string' && f.failedReason.trim()) failedReason = f.failedReason.trim()
    if (typeof f.poster === 'string' && f.poster.trim()) poster = f.poster.trim()
    const metaItem = Array.isArray(f.resourceMeta?.items) ? f.resourceMeta.items[0] : null
    const w = Number(metaItem?.width || metaItem?.encodedWidth || f.contentWidth || f.width || 0) || 0
    const h = Number(metaItem?.height || metaItem?.encodedHeight || f.contentHeight || f.height || 0) || 0
    if (w > 0) width = Math.round(w)
    if (h > 0) height = Math.round(h)
  }

  const urls = extractUrlsFromNode(runRes?.data)
  finalName = finalName || nodeName || nodeKey || 'LibTV 产物'
  const ok = Boolean(runRes?.ok && !explicitOkFalse)
  const status = !ok
    ? 'failed'
    : urls.length > 0 || rawStatus === 2
      ? 'succeeded'
      : 'prepared'

  const thumbUrl = poster || (mediaType === 'image' && urls[0] ? urls[0] : '')
  // Only emit items[] when real render media URLs exist — never pollute PocketAgents'
  // asset picker with empty unrendered draft placeholders (run=false).
  const item = urls.length > 0
    ? {
        node_id: nodeKey || `libtv_${Date.now()}`,
        name: finalName,
        type: mediaType,
        status,
        media_url: urls[0],
        media_urls: urls,
        ...(thumbUrl ? { thumbnail_url: thumbUrl } : {}),
        ...(width > 0 ? { width } : {}),
        ...(height > 0 ? { height } : {}),
      }
    : null

  return {
    ok,
    tool: toolName,
    status,
    ...(projectId ? { project_id: projectId, project_url: buildCanvasUrl(projectId) } : {}),
    ...(taskId ? { task_id: taskId } : {}),
    ...(nodeKey ? { node_ids: [nodeKey] } : {}),
    ...(appliedParams && Object.keys(appliedParams).length > 0 ? { applied_params: appliedParams } : {}),
    ...(item ? { items: [item] } : {}),
    summary: ok
      ? (urls.length > 0
          ? `✅ 已生成「${finalName}」(${mediaType})，共 ${urls.length} 条产物`
          : `✅ 已在画布创建节点「${finalName}」${nodeKey ? `(${nodeKey})` : ''}`)
      : `❌ 执行失败：${runRes?.error || failedReason || '未知错误'}`,
    ...(ok ? {} : { error: runRes?.error || failedReason || 'libtv generation failed' }),
  }
}

export function normalizeStatusAndAccount(statusData = {}, accountData = null) {
  const auth = statusData?.auth || {}
  const binding = statusData?.binding || {}
  const active = accountData?.activeAccount || null
  const member = active?.memberAccount || null
  const user = accountData?.user || null
  const projectUuid = String(binding.projectUuid || '').trim()
  const loggedIn = Boolean(auth.loggedIn)
  const planName = String(member?.memberName || '').trim()
  const nickname = String(user?.nickname || active?.accountName || '').trim()
  const isVip = Boolean(member?.effective || Number(member?.accountLevel || 0) > 0)

  return {
    ok: loggedIn,
    tool: 'libtv_status',
    status: loggedIn ? 'ready' : 'login_required',
    ...(planName ? { plan: { name: planName } } : {}),
    ...(projectUuid ? { project_id: projectUuid, project_url: buildCanvasUrl(projectUuid) } : {}),
    is_vip: isVip,
    cli_version: String(statusData?.cliVersion || ''),
    account_name: nickname,
    account_id: active?.accountId ?? auth.activeAccountId ?? null,
    summary: loggedIn
      ? `✅ 已登录 LibTV（${nickname || '当前账号'}${planName ? ` · ${planName}` : ''}）${projectUuid ? ` · 已绑定画布 ${projectUuid.slice(0, 8)}` : ' · 尚未绑定默认画布'}`
      : '🔐 尚未登录 LibTV，请调用 libtv_login 在电脑端弹出浏览器完成一次性授权（完成后将永久保存，无需重复登录）。',
    next_action: loggedIn ? 'ready' : 'call_libtv_login',
  }
}

export function normalizeProjectsList(projData = {}) {
  const list = Array.isArray(projData?.projectMetaList)
    ? projData.projectMetaList
    : (Array.isArray(projData?.projects) ? projData.projects : [])
  const projects = list
    .filter(p => p && p.uuid)
    .slice(0, 12)
    .map(p => ({
      project_id: String(p.uuid),
      name: String(p.name || p.uuid),
      ...(p.coverUrl ? { cover_url: String(p.coverUrl) } : {}),
      ...(Number(p.updatedAtMs || p.updatedAt || 0) > 0 ? { updated_at: Number(p.updatedAtMs || p.updatedAt) } : {}),
      ...(Number(p.nodeCount || 0) > 0 ? { node_count: Number(p.nodeCount) } : {}),
      project_url: buildCanvasUrl(p.uuid),
    }))
  const first = list[0] || null
  return {
    ok: true,
    tool: 'libtv_list_projects',
    status: 'ok',
    count: Number(projData?.total ?? projects.length),
    ...(first?.uuid ? { project_id: String(first.uuid), project_name: String(first.name || ''), project_url: buildCanvasUrl(first.uuid) } : {}),
    projects,
    summary: projects.length > 0
      ? `共找到 ${Number(projData?.total ?? projects.length)} 张 LibTV 画布，最近画布：「${projects[0].name}」`
      : '当前账号下暂无画布，可调用 libtv_create_project 新建画布。',
  }
}

export function inferUploadTypeFromPath(localFile = '', explicitType = '') {
  const t = String(explicitType || '').trim().toLowerCase()
  if (t === 'image' || t === 'video' || t === 'audio') return t
  const ext = basename(String(localFile || '')).toLowerCase()
  if (/\.(mp4|mov|webm|m4v|mkv|avi)$/.test(ext)) return 'video'
  if (/\.(mp3|wav|m4a|aac|ogg|flac)$/.test(ext)) return 'audio'
  return 'image'
}

export async function resolveProjectUuid({
  projectId = '',
  cfg = null,
  cwd = process.cwd(),
  runner = runLibtvCli,
  env = process.env,
} = {}) {
  const explicit = String(projectId || '').trim()
  if (explicit) {
    const check = validateProjectUuid(explicit)
    if (!check.ok) return { ok: false, projectUuid: '', error: check.error }
    return { ok: true, projectUuid: check.value, source: 'arg' }
  }

  // 1. Check current directory `.libtv/project.json` via `libtv status`
  const stRes = await runner(['status'], { cwd, env, timeoutMs: 15_000 })
  const bound = String(stRes?.data?.binding?.projectUuid || '').trim()
  if (bound) return { ok: true, projectUuid: bound, source: 'cwd_binding' }

  // 2. Check plugin config defaultProjectUuid
  const activeCfg = cfg || loadConfig({ env })
  if (activeCfg?.defaultProjectUuid) {
    return { ok: true, projectUuid: activeCfg.defaultProjectUuid, source: 'plugin_config' }
  }

  // 3. Fallback to the user's most recently updated project
  const listRes = await runner(['project', 'list', '-s', '1'], { cwd, env, timeoutMs: 25_000 })
  const firstUuid = String(listRes?.data?.projectMetaList?.[0]?.uuid || '').trim()
  if (firstUuid) return { ok: true, projectUuid: firstUuid, source: 'latest_project' }

  return {
    ok: false,
    projectUuid: '',
    error: '未找到可用的 LibTV 画布：请传入 project_id 或先调用 libtv_create_project 新建画布。',
  }
}
