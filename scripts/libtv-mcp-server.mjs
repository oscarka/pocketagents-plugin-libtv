#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server wrapping the official LibTV CLI (`~/.libtv/libtv`).
 *
 * Design goals:
 * 1. Reuses local `~/.libtv/credentials.json` (or `LIBTV_TOKEN`) — zero extra OAuth friction.
 * 2. Exposes 14 crisp, low-token tools instead of 86 heavy remote schemas.
 * 3. Normalizes every tool result into PocketAgents' native `pluginToolEvents` telemetry format
 *    (`items[].media_url`, `items[].thumbnail_url`, `items[].asset_id`, `items[].node_id`,
 *     `project_id`, `project_url`, `plan.name`, `applied_params`) so the mobile Studio drawer
 *    renders reference assets and 16:9 playable videos with ZERO changes to PocketAgents core.
 * 4. Supports both newline-delimited JSON-RPC (NDJSON) and LSP `Content-Length` framing on stdio.
 *
 * IMPORTANT: stdout is strictly reserved for JSON-RPC frames. All diagnostics go to stderr.
 */

import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildCanvasUrl, loadConfig } from '../lib/config.mjs'
import {
  LIBTV_CLI_INSTALL_CMD,
  LIBTV_CLI_INSTALL_PS1,
  attachCanvasDownstreamLinks,
  inferUploadTypeFromPath,
  isCliMissingError,
  normalizeNodeToCanvasNode,
  normalizeNodeToStudioItem,
  normalizeProjectsList,
  normalizeRunResultToStudioPayload,
  normalizeStatusAndAccount,
  resolveProjectUuid,
  runInteractiveWebLogin,
  runLibtvCli,
  validateDownloadOutDir,
  validateSafeCliToken,
  validateUploadMediaPath,
} from '../lib/libtv-runner.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

function readPkgVersion() {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version || '0.1.0'
  } catch {
    return '0.1.0'
  }
}

export const LIBTV_MCP_TOOLS = [
  {
    name: 'libtv_status',
    description: 'Check LibTV CLI installation, login status, active account nickname, VIP plan tier, and currently bound canvas project.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'libtv_login',
    description: 'Trigger one-time LibTV browser login on the computer and wait for authorization to be saved permanently into ~/.libtv/credentials.json.',
    inputSchema: {
      type: 'object',
      properties: {
        open_browser: { type: 'boolean', description: 'Automatically open the system browser on the host computer (default true).' },
        wait_seconds: { type: 'integer', description: 'Seconds to wait for the user to finish signing in (default 120, range 15-180).' },
        force: { type: 'boolean', description: 'Re-authorize even if already logged in (default false).' },
      },
    },
  },
  {
    name: 'libtv_list_projects',
    description: 'List LibTV canvas projects (with cover thumbnails and canvas URLs) for the active account.',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'integer', description: 'Page number starting from 1 (default 1).' },
        page_size: { type: 'integer', description: 'Number of projects per page (default 10, max 20).' },
        name: { type: 'string', description: 'Optional substring filter on project name.' },
      },
    },
  },
  {
    name: 'libtv_create_project',
    description: 'Create a new blank LibTV canvas project and optionally bind it to the current working directory.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Canvas project display name.' },
        description: { type: 'string', description: 'Optional short project description.' },
        bind_cwd: { type: 'boolean', description: 'Bind the newly created project to cwd .libtv/project.json (default true).' },
      },
      required: ['name'],
    },
  },
  {
    name: 'libtv_list_assets',
    description: 'Inspect a LibTV canvas and return its image/video/audio nodes as selectable reference assets (with thumbnails and dimensions) for PocketAgents Studio.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Canvas UUID (auto-resolved from cwd binding or latest project if omitted).' },
        group: { type: 'string', description: 'Optional canvas group ID or display name to scope nodes.' },
        media_types: {
          type: 'array',
          items: { type: 'string', enum: ['image', 'video', 'audio'] },
          description: 'Filter node types (default ["image", "video"]).',
        },
        limit: { type: 'integer', description: 'Maximum nodes to hydrate with full URL/thumbnail metadata (default 10, max 16).' },
      },
    },
  },
  {
    name: 'libtv_read_project',
    description: 'Read a LibTV canvas and return its full node graph (video, image, audio, text, script, storyboard, groups, prompts, models, upstream/downstream links) plus generated video/image outputs for PocketAgents Studio.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Canvas UUID (auto-resolved if omitted).' },
        bind_cwd: { type: 'boolean', description: 'When true and project_id is provided, bind this canvas to cwd via `libtv project use` first (default false).' },
        group: { type: 'string', description: 'Optional group ID or display name.' },
        node_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional specific node keys/names to inspect.',
        },
        limit: { type: 'integer', description: 'Maximum nodes to hydrate with full prompt/model/media metadata (default 12, max 20).' },
      },
    },
  },
  {
    name: 'libtv_search_models',
    description: 'Search available LibTV image, video, audio, or text models (e.g. Seedance 2.6, Seedance 2.5, Kling 4.5, Lib Image 2.6, Seedream 5.5).',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['video', 'image', 'audio', 'text', 'script', 'storyboard'], description: 'Node type to search (default "video").' },
        query: { type: 'string', description: 'Optional keyword filter (e.g. "seedance", "kling", "seedream").' },
      },
    },
  },
  {
    name: 'libtv_get_model',
    description: 'Fetch the exact live parameter schema (resolutions, ratios, durations, modeTypes, draftToFinal config) for a LibTV model by name or modelKey.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model name or modelKey (e.g. "Seedance 2.6 Flash", "star-video2.6", "Lib Image 2.6 Pro").' },
      },
      required: ['model'],
    },
  },
  {
    name: 'libtv_upload_media',
    description: 'Upload a local image, MP4/MOV video, or audio file natively to a LibTV canvas as a reusable reference resource node (zero Chrome required).',
    inputSchema: {
      type: 'object',
      properties: {
        local_file: { type: 'string', description: 'Absolute or workspace-relative path to the local media file.' },
        name: { type: 'string', description: 'Display name for the created resource node (defaults to filename stem).' },
        type: { type: 'string', enum: ['image', 'video', 'audio'], description: 'Media type (auto-detected from extension if omitted).' },
        project_id: { type: 'string', description: 'Target canvas UUID (auto-resolved if omitted).' },
        group: { type: 'string', description: 'Optional target canvas group ID or display name.' },
      },
      required: ['local_file'],
    },
  },
  {
    name: 'libtv_create_image',
    description: 'Create an image generation node on a LibTV canvas, optionally connect upstream reference nodes, and run generation (set run=true ONLY after user confirms).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Image generation prompt (may reference connected upstream nodes via {{Node "<name>"}}).' },
        model: { type: 'string', description: 'Image model name or key (default "Lib Image 2.6 Pro").' },
        name: { type: 'string', description: 'Unique node display name on the canvas.' },
        project_id: { type: 'string', description: 'Target canvas UUID (auto-resolved if omitted).' },
        group: { type: 'string', description: 'Optional target group ID or name.' },
        aspect_ratio: { type: 'string', description: 'Aspect ratio (e.g. "16:9", "9:16", "1:1", "3:4", "4:3", "auto").' },
        resolution: { type: 'string', description: 'Resolution tier if supported by the model (e.g. "1K", "2K", "4K").' },
        quality: { type: 'string', description: 'Quality tier if supported (e.g. "medium", "high", "xhigh").' },
        reference_nodes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional upstream image node IDs or display names to wire via --left.',
        },
        count: { type: 'integer', description: 'Number of images to generate (default 1).' },
        run: { type: 'boolean', description: 'Whether to immediately trigger paid generation and wait for output (default false unless confirmed).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'libtv_create_video',
    description: 'Create a video generation node on a LibTV canvas (Seedance 2.6/2.5, Kling 4.5, etc.), wire optional reference image/video/audio nodes, and run generation (set run=true ONLY after user confirms).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Video prompt (reference connected nodes with {{Node "<name>"}}).' },
        model: { type: 'string', description: 'Video model name or key (default "Seedance 2.6 Flash").' },
        name: { type: 'string', description: 'Unique node display name on the canvas.' },
        project_id: { type: 'string', description: 'Target canvas UUID (auto-resolved if omitted).' },
        group: { type: 'string', description: 'Optional target group ID or name.' },
        mode_type: { type: 'string', description: 'Optional LibTV modeType (e.g. "text2video", "singleImage2video", "frames2video", "mixed2video", "videoEdit2video", "videoExtend2video").' },
        resolution: { type: 'string', description: 'Resolution (e.g. "480p", "720p", "1080p", "4k").' },
        aspect_ratio: { type: 'string', description: 'Aspect ratio (e.g. "16:9", "9:16", "1:1", "3:4", "adaptive").' },
        duration: { type: 'integer', description: 'Video duration in seconds (typically 4–30).' },
        generate_audio: { type: 'boolean', description: 'Enable native audio/soundtrack generation (maps to enableSound=on/off, default true).' },
        reference_nodes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional upstream image/video/audio node IDs or display names to wire via --left.',
        },
        run: { type: 'boolean', description: 'Whether to immediately trigger paid generation and wait synchronously for completion (default false unless confirmed).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'libtv_video_final',
    description: 'Upgrade a completed draft video node (e.g. Seedance 2.5 draft or Kling 4.5 480p draft) to a 1080p or 4K final video using saved draft parameters.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Source draft video node ID or display name.' },
        resolution: { type: 'string', enum: ['1080p', '4k'], description: 'Target final resolution (default "1080p").' },
        project_id: { type: 'string', description: 'Canvas UUID (auto-resolved if omitted).' },
        group: { type: 'string', description: 'Optional group ID or name.' },
        confirm_repeat: { type: 'boolean', description: 'Allow re-running if a final at this resolution already exists (default false).' },
      },
      required: ['node'],
    },
  },
  {
    name: 'libtv_video_hd',
    description: 'Run video super-resolution / enhancement (Topazlabs or HuoShan-画质增强) on an existing completed video node.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Source video node ID or display name.' },
        model: { type: 'string', description: 'Optional upscaler model name (default "Topazlabs").' },
        project_id: { type: 'string', description: 'Canvas UUID (auto-resolved if omitted).' },
        group: { type: 'string', description: 'Optional group ID or name.' },
      },
      required: ['node'],
    },
  },
  {
    name: 'libtv_download_media',
    description: 'Download a finished image, video, audio, or group ZIP from a LibTV canvas to a local directory.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string', description: 'Node or group ID / display name to download.' },
        out_dir: { type: 'string', description: 'Local output directory (defaults to cwd).' },
        watermark: { type: 'boolean', description: 'Assert community watermark: false for VIP watermark-free original, true for non-VIP (auto-detected from VIP status if omitted).' },
        project_id: { type: 'string', description: 'Canvas UUID (auto-resolved if omitted).' },
        group: { type: 'string', description: 'Optional group ID or name.' },
      },
      required: ['node'],
    },
  },
]

function uniqueNodeName(prefix = '节点') {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(4, 14)
  return `${prefix}-${stamp}`
}

async function hydrateNodes(nodeEntries = [], projectId, { asAsset = false, includeCanvas = false, groupByNodeId = null, runner = runLibtvCli, env = process.env, cwd = process.cwd() } = {}) {
  const items = []
  const canvasNodes = []
  for (const n of nodeEntries) {
    const key = String(n?.id || n?.nodeKey || '').trim()
    if (!key) continue
    const gName = groupByNodeId?.get(key) || n?.groupName || ''
    const det = await runner(['node', '-p', projectId, key], { cwd, env, timeoutMs: 20_000 })
    if (!det.ok || !det.data) {
      if (includeCanvas) {
        canvasNodes.push({
          node_id: key,
          name: String(n?.name || key),
          type: String(n?.type || 'asset').toLowerCase(),
          status: 'ready',
          ...(gName ? { group: gName } : {}),
          project_id: projectId,
        })
      }
      continue
    }
    const norm = normalizeNodeToStudioItem(det.data, { asAsset, projectId, groupName: gName })
    if (norm) items.push(norm)
    if (includeCanvas) {
      const cn = normalizeNodeToCanvasNode(det.data, { groupName: gName, projectId })
      if (cn) canvasNodes.push(cn)
    }
  }
  return includeCanvas ? { items, canvasNodes: attachCanvasDownstreamLinks(canvasNodes) } : items
}

export async function dispatchToolCall(toolName, rawArgs = {}, deps = {}) {
  const runner = deps.runner || runLibtvCli
  const loginRunner = deps.loginRunner || runInteractiveWebLogin
  const env = deps.env || process.env
  const cwd = deps.cwd || process.cwd()
  const cfg = deps.cfg || loadConfig({ env })
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}

  if (toolName === 'libtv_status') {
    const stRes = await runner(['status'], { cwd, env, timeoutMs: 15_000 })
    if (!stRes.ok && isCliMissingError(stRes)) {
      return {
        ok: false,
        tool: toolName,
        status: 'cli_missing',
        cli_installed: false,
        install_command: LIBTV_CLI_INSTALL_CMD,
        install_command_windows: LIBTV_CLI_INSTALL_PS1,
        next_action: 'install_libtv_cli',
        summary: `⚠️ 电脑尚未安装官方 libtv CLI。请在征得用户确认后执行安装命令（macOS/Linux: ${LIBTV_CLI_INSTALL_CMD}），安装完成后再调用 libtv_login 弹出浏览器完成一次性登录。`,
      }
    }
    let accRes = null
    if (stRes?.data?.auth?.loggedIn) {
      accRes = await runner(['account', 'info'], { cwd, env, timeoutMs: 25_000 })
    }
    return {
      cli_installed: true,
      ...normalizeStatusAndAccount(stRes?.data || {}, accRes?.ok ? accRes.data : null),
    }
  }

  if (toolName === 'libtv_login') {
    const stRes = await runner(['status'], { cwd, env, timeoutMs: 15_000 })
    if (!stRes.ok && isCliMissingError(stRes)) {
      return {
        ok: false,
        tool: toolName,
        status: 'cli_missing',
        cli_installed: false,
        install_command: LIBTV_CLI_INSTALL_CMD,
        install_command_windows: LIBTV_CLI_INSTALL_PS1,
        next_action: 'install_libtv_cli',
        summary: `⚠️ 电脑尚未安装官方 libtv CLI，无法启动登录。请先安装官方 CLI（${LIBTV_CLI_INSTALL_CMD}）后再调用 libtv_login。`,
      }
    }
    if (stRes?.data?.auth?.loggedIn && !args.force) {
      const accRes = await runner(['account', 'info'], { cwd, env, timeoutMs: 25_000 })
      const norm = normalizeStatusAndAccount(stRes.data, accRes?.ok ? accRes.data : null)
      return {
        ...norm,
        tool: toolName,
        status: 'already_logged_in',
        credentials_path: '~/.libtv/credentials.json',
        summary: `✅ 当前电脑已登录 LibTV（${norm.account_name || '当前账号'}${norm.plan?.name ? ` · ${norm.plan.name}` : ''}），无需重复授权。`,
      }
    }
    const openBrowser = args.open_browser !== false
    const waitSeconds = Math.max(15, Math.min(180, Number(args.wait_seconds) || 120))
    const loginRes = await loginRunner({ openBrowser, waitSeconds, cwd, env })
    if (!loginRes.ok) {
      return {
        ok: false,
        tool: toolName,
        status: loginRes.timedOut ? 'login_timeout' : 'error',
        ...(loginRes.loginUrl ? { login_url: loginRes.loginUrl } : {}),
        ...(loginRes.alternateLiblibUrl ? { alternate_login_url: loginRes.alternateLiblibUrl } : {}),
        error: loginRes.error || 'LibTV 登录未完成',
        summary: loginRes.timedOut
          ? `⏳ 等待浏览器登录超时（${waitSeconds} 秒）。请确认电脑浏览器窗口后重新调用 libtv_login。`
          : `❌ LibTV 登录失败：${loginRes.error || '未知错误'}`,
      }
    }
    const afterSt = await runner(['status'], { cwd, env, timeoutMs: 15_000 })
    const afterAcc = await runner(['account', 'info'], { cwd, env, timeoutMs: 25_000 })
    const norm = normalizeStatusAndAccount(afterSt?.data || { auth: { loggedIn: true } }, afterAcc?.ok ? afterAcc.data : null)
    return {
      ...norm,
      ok: true,
      tool: toolName,
      status: 'logged_in',
      credentials_path: '~/.libtv/credentials.json',
      summary: `✅ LibTV 授权登录成功（${norm.account_name || '当前账号'}${norm.plan?.name ? ` · ${norm.plan.name}` : ''}），凭证已永久保存到 ~/.libtv/credentials.json，后续无需重复登录。`,
    }
  }

  if (toolName === 'libtv_list_projects') {
    const cliArgs = ['project', 'list']
    if (args.page) cliArgs.push('-p', String(Math.max(1, Number(args.page) || 1)))
    const pageSize = Math.min(20, Math.max(1, Number(args.page_size) || 10))
    cliArgs.push('-s', String(pageSize))
    if (typeof args.name === 'string' && args.name.trim()) {
      const check = validateSafeCliToken(args.name, 'name', { maxLen: 120 })
      if (!check.ok) return { ok: false, tool: toolName, status: 'error', error: check.error }
      cliArgs.push('--name', check.value)
    }
    const res = await runner(cliArgs, { cwd, env, timeoutMs: 25_000 })
    if (!res.ok) return { ok: false, tool: toolName, status: 'error', error: res.error }
    return normalizeProjectsList(res.data || {})
  }

  if (toolName === 'libtv_create_project') {
    const titleCheck = validateSafeCliToken(args.name, 'name', { maxLen: 120 })
    if (!titleCheck.ok) return { ok: false, tool: toolName, status: 'error', error: titleCheck.error }
    const title = titleCheck.value
    const cliArgs = ['project', 'create', title]
    if (typeof args.description === 'string' && args.description.trim()) {
      const descCheck = validateSafeCliToken(args.description, 'description', { maxLen: 300 })
      if (!descCheck.ok) return { ok: false, tool: toolName, status: 'error', error: descCheck.error }
      cliArgs.push('-d', descCheck.value)
    }
    const res = await runner(cliArgs, { cwd, env, timeoutMs: 30_000 })
    if (!res.ok) return { ok: false, tool: toolName, status: 'error', error: res.error }
    const uuid = String(res.data?.uuid || res.data?.projectMeta?.uuid || '').trim()
    if (uuid && args.bind_cwd !== false) {
      await runner(['project', 'use', uuid], { cwd, env, timeoutMs: 15_000 }).catch(() => {})
    }
    return {
      ok: true,
      tool: toolName,
      status: 'created',
      title,
      ...(uuid ? { project_id: uuid, project_url: buildCanvasUrl(uuid) } : {}),
      summary: `✅ 已新建画布「${title}」${uuid ? ` (${uuid})` : ''}`,
    }
  }

  if (toolName === 'libtv_list_assets' || toolName === 'libtv_read_project') {
    const resolved = await resolveProjectUuid({ projectId: args.project_id, cfg, cwd, runner, env })
    if (!resolved.ok) return { ok: false, tool: toolName, status: 'error', error: resolved.error }
    const projectId = resolved.projectUuid
    const isAssetMode = toolName === 'libtv_list_assets'

    if (!isAssetMode && args.bind_cwd && args.project_id) {
      await runner(['project', 'use', projectId], { cwd, env, timeoutMs: 15_000 }).catch(() => {})
    }

    if (!isAssetMode && Array.isArray(args.node_ids) && args.node_ids.length > 0) {
      const targetNodes = []
      for (const rawId of args.node_ids.slice(0, 12)) {
        const idCheck = validateSafeCliToken(rawId, 'node_ids', { maxLen: 120 })
        if (!idCheck.ok) return { ok: false, tool: toolName, status: 'error', error: idCheck.error }
        targetNodes.push({ id: idCheck.value })
      }
      const { items, canvasNodes } = await hydrateNodes(targetNodes, projectId, { asAsset: false, includeCanvas: true, runner, env, cwd })
      return {
        ok: true,
        tool: toolName,
        status: items.some(i => i.media_url) ? 'succeeded' : 'ok',
        project_id: projectId,
        project_url: buildCanvasUrl(projectId),
        count: items.length,
        items,
        canvas_nodes: canvasNodes,
        summary: `已拉取画布 ${projectId.slice(0, 8)} 的 ${items.length} 个指定节点。`,
      }
    }

    const listArgs = ['node', 'list', '-p', projectId]
    if (typeof args.group === 'string' && args.group.trim()) {
      const grpCheck = validateSafeCliToken(args.group, 'group', { maxLen: 120 })
      if (!grpCheck.ok) return { ok: false, tool: toolName, status: 'error', error: grpCheck.error }
      listArgs.push('-g', grpCheck.value)
    }
    const listRes = await runner(listArgs, { cwd, env, timeoutMs: 25_000 })
    if (!listRes.ok) return { ok: false, tool: toolName, status: 'error', error: listRes.error }

    const rawNodes = Array.isArray(listRes.data?.nodes) ? listRes.data.nodes : []
    let projectName = ''
    const groupsOut = []
    const groupByNodeId = new Map()
    if (!isAssetMode) {
      const grpRes = await runner(['group', 'list', '-p', projectId], { cwd, env, timeoutMs: 15_000 }).catch(() => null)
      if (grpRes?.ok && Array.isArray(grpRes.data?.groups)) {
        for (const g of grpRes.data.groups.slice(0, 12)) {
          if (!g || typeof g !== 'object') continue
          const gid = String(g.id || g.groupId || g.nodeKey || '').trim()
          const gname = String(g.name || g.title || gid).trim()
          const memberIds = Array.isArray(g.nodeIds || g.nodes) ? (g.nodeIds || g.nodes) : []
          for (const mid of memberIds) {
            const k = typeof mid === 'string' ? mid : String(mid?.id || mid?.nodeKey || '')
            if (k) groupByNodeId.set(k, gname)
          }
          if (gid || gname) {
            groupsOut.push({
              group_id: gid || gname,
              name: gname,
              count: Number(g.count || memberIds.length || 0),
            })
          }
        }
      }
      const pListRes = await runner(['project', 'list', '-s', '12'], { cwd, env, timeoutMs: 15_000 }).catch(() => null)
      if (pListRes?.ok && Array.isArray(pListRes.data?.projectMetaList)) {
        const hit = pListRes.data.projectMetaList.find(p => p && String(p.uuid) === projectId)
        if (hit?.name) projectName = String(hit.name).trim()
      }
    }

    if (isAssetMode) {
      const allowedTypes = Array.isArray(args.media_types) && args.media_types.length > 0
        ? new Set(args.media_types.map(t => String(t).toLowerCase()))
        : new Set(['image', 'video'])
      const filtered = rawNodes.filter(n => allowedTypes.has(String(n?.type || '').toLowerCase()))
      const limit = Math.min(16, Math.max(1, Number(args.limit) || 10))
      const items = await hydrateNodes(filtered.slice(0, limit), projectId, { asAsset: true, runner, env, cwd })
      const usable = items.filter(it => Boolean(it.thumbnail_url || (it.width && it.width > 0)))
      return {
        ok: true,
        tool: toolName,
        status: usable.length > 0 ? 'ok' : 'empty',
        project_id: projectId,
        project_url: buildCanvasUrl(projectId),
        count: usable.length,
        total: filtered.length,
        items: usable,
        summary: `已同步画布 ${projectId.slice(0, 8)} 的 ${usable.length} 项参考素材（画布共 ${filtered.length} 个媒体节点）。`,
      }
    }

    // Full canvas read: hydrate all node types (video, image, audio, text, script, storyboard)
    const prioritized = [
      ...rawNodes.filter(n => n?.type === 'video'),
      ...rawNodes.filter(n => n?.type === 'image'),
      ...rawNodes.filter(n => n?.type !== 'video' && n?.type !== 'image'),
    ]
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 12))
    const { items: hydratedItems, canvasNodes } = await hydrateNodes(prioritized.slice(0, limit), projectId, {
      asAsset: false,
      includeCanvas: true,
      groupByNodeId,
      runner,
      env,
      cwd,
    })
    // Include any unhydrated overflow nodes as lightweight stubs so total node count matches reality
    const hydratedIds = new Set(canvasNodes.map(n => n.node_id))
    for (const extra of prioritized.slice(limit, 32)) {
      const id = String(extra?.id || extra?.nodeKey || '').trim()
      if (!id || hydratedIds.has(id)) continue
      canvasNodes.push({
        node_id: id,
        name: String(extra?.name || id),
        type: String(extra?.type || 'asset').toLowerCase(),
        status: 'ready',
        ...(groupByNodeId.get(id) ? { group: groupByNodeId.get(id) } : {}),
        project_id: projectId,
      })
    }
    const playableMedia = hydratedItems.filter(it => Boolean(it.media_url))

    return {
      ok: true,
      tool: toolName,
      status: playableMedia.length > 0 ? 'succeeded' : (canvasNodes.length > 0 ? 'ok' : 'empty'),
      project_id: projectId,
      ...(projectName ? { project_name: projectName } : {}),
      project_url: buildCanvasUrl(projectId),
      count: playableMedia.length,
      total: rawNodes.length,
      items: playableMedia,
      canvas_nodes: canvasNodes,
      ...(groupsOut.length > 0 ? { groups: groupsOut } : {}),
      summary: `已同步画布${projectName ? `「${projectName}」` : ` ${projectId.slice(0, 8)}`}：共 ${rawNodes.length} 个节点（${playableMedia.length} 项成品媒体${groupsOut.length ? ` · ${groupsOut.length} 个分组` : ''}）。`,
    }
  }

  if (toolName === 'libtv_search_models') {
    const allowedSearchTypes = new Set(['video', 'image', 'audio', 'text', 'script', 'storyboard'])
    const type = String(args.type || 'video').trim().toLowerCase()
    if (!allowedSearchTypes.has(type)) {
      return { ok: false, tool: toolName, status: 'error', error: `unsupported model type: ${type}` }
    }
    const cliArgs = ['model', 'search', '--type', type]
    if (typeof args.query === 'string' && args.query.trim()) {
      const qCheck = validateSafeCliToken(args.query, 'query', { maxLen: 80 })
      if (!qCheck.ok) return { ok: false, tool: toolName, status: 'error', error: qCheck.error }
      cliArgs.push(qCheck.value)
    }
    const res = await runner(cliArgs, { cwd, env, timeoutMs: 25_000 })
    if (!res.ok) return { ok: false, tool: toolName, status: 'error', error: res.error }
    const matches = Array.isArray(res.data?.matches) ? res.data.matches : []
    // Intentionally omit `items[]` so model brand icons never pollute PocketAgents' Reference Asset Picker.
    return {
      ok: true,
      tool: toolName,
      status: 'ok',
      count: matches.length,
      models: matches.slice(0, 20).map(m => ({
        modelKey: m.modelKey,
        modelName: String(m.modelName || '').trim(),
        vip: Boolean(m.vip),
        labels: Array.isArray(m.labels) ? m.labels : [],
        description: String(m.description || ''),
        estimatedTime: m.estimatedTime || '',
      })),
      summary: `共查到 ${matches.length} 个可用 ${type} 模型，推荐：${matches.slice(0, 4).map(m => String(m.modelName || m.modelKey).trim()).join(' / ')}`,
    }
  }

  if (toolName === 'libtv_get_model') {
    const modelCheck = validateSafeCliToken(args.model, 'model', { maxLen: 100 })
    if (!modelCheck.ok) return { ok: false, tool: toolName, status: 'error', error: modelCheck.error }
    const modelName = modelCheck.value
    const res = await runner(['model', modelName], { cwd, env, timeoutMs: 25_000 })
    if (!res.ok) return { ok: false, tool: toolName, status: 'error', error: res.error }
    const props = res.data?.schema?.properties || {}
    const config = res.data?.schema?.config || {}
    const pickEnum = field => {
      const f = props[field]
      if (!f) return null
      if (Array.isArray(f.enum)) {
        return f.enum.map(v => (typeof v === 'object' && v ? (v.value ?? v.displayName) : v))
      }
      if (typeof f.min === 'number' && typeof f.max === 'number') {
        return { min: f.min, max: f.max, default: f.default }
      }
      return f.default ?? null
    }
    return {
      ok: true,
      tool: toolName,
      status: 'ok',
      title: String(res.data?.modelName || modelName).trim(),
      model_key: String(res.data?.modelKey || ''),
      node_type: String(res.data?.nodeType || ''),
      supported_modes: Object.keys(props?.modeType?.items || {}),
      resolutions: pickEnum('resolution'),
      ratios: pickEnum('ratio'),
      durations: pickEnum('duration'),
      qualities: pickEnum('quality'),
      enable_sound: pickEnum('enableSound'),
      draft_to_final: config.draftToFinal || null,
      summary: `模型「${String(res.data?.modelName || modelName).trim()}」Schema 已就绪（清晰度: ${JSON.stringify(pickEnum('resolution'))}，画幅: ${JSON.stringify(pickEnum('ratio'))}）。`,
    }
  }

  if (toolName === 'libtv_upload_media') {
    const localFile = String(args.local_file || '').trim()
    if (!localFile) return { ok: false, tool: toolName, status: 'error', error: 'local_file is required' }
    const absPath = resolve(cwd, localFile)
    const pathCheck = validateUploadMediaPath(absPath)
    if (!pathCheck.ok) {
      return { ok: false, tool: toolName, status: 'error', error: pathCheck.error }
    }
    const resolved = await resolveProjectUuid({ projectId: args.project_id, cfg, cwd, runner, env })
    if (!resolved.ok) return { ok: false, tool: toolName, status: 'error', error: resolved.error }
    const projectId = resolved.projectUuid
    const mediaType = inferUploadTypeFromPath(pathCheck.realPath, args.type)
    const rawStem = basename(pathCheck.realPath).replace(/\.[^.]+$/, '').replace(/^-+/, '').slice(0, 48) || '参考素材'
    const nodeNameCheck = validateSafeCliToken(args.name || rawStem, 'name', { maxLen: 100 })
    if (!nodeNameCheck.ok) return { ok: false, tool: toolName, status: 'error', error: nodeNameCheck.error }
    const nodeName = nodeNameCheck.value

    const cliArgs = ['upload', nodeName, '-f', pathCheck.realPath, '-t', mediaType, '-p', projectId]
    if (typeof args.group === 'string' && args.group.trim()) {
      const grpCheck = validateSafeCliToken(args.group, 'group', { maxLen: 120 })
      if (!grpCheck.ok) return { ok: false, tool: toolName, status: 'error', error: grpCheck.error }
      cliArgs.push('-g', grpCheck.value)
    }
    const res = await runner(cliArgs, { cwd, env, timeoutMs: 180_000 })
    if (!res.ok) return { ok: false, tool: toolName, status: 'error', error: res.error }

    const nodeKey = String(res.data?.nodeKey || res.data?.id || '').trim()
    let hydratedItem = null
    if (nodeKey) {
      const det = await runner(['node', '-p', projectId, nodeKey], { cwd, env, timeoutMs: 20_000 })
      if (det.ok && det.data) {
        hydratedItem = normalizeNodeToStudioItem(det.data, { asAsset: true, projectId })
      }
    }
    const item = hydratedItem || {
      asset_id: nodeKey || nodeName,
      name: nodeName,
      type: mediaType,
      path: `canvas:${projectId}`,
    }

    return {
      ok: true,
      tool: toolName,
      status: 'uploaded',
      ...(mediaType === 'image' && nodeKey ? { image_id: nodeKey } : {}),
      project_id: projectId,
      project_url: buildCanvasUrl(projectId),
      ...(nodeKey ? { node_ids: [nodeKey] } : {}),
      items: [item],
      summary: `✅ 已原生上传「${nodeName}」(${mediaType}) 到画布 ${projectId.slice(0, 8)}，节点 ID：${nodeKey || '(已创建)'}`,
    }
  }

  if (toolName === 'libtv_create_image' || toolName === 'libtv_create_video') {
    const isVideo = toolName === 'libtv_create_video'
    const prompt = String(args.prompt || '').trim()
    if (!prompt) return { ok: false, tool: toolName, status: 'error', error: 'prompt is required' }
    const resolved = await resolveProjectUuid({ projectId: args.project_id, cfg, cwd, runner, env })
    if (!resolved.ok) return { ok: false, tool: toolName, status: 'error', error: resolved.error }
    const projectId = resolved.projectUuid
    const nameCheck = validateSafeCliToken(args.name || uniqueNodeName(isVideo ? '视频' : '图片'), 'name', { maxLen: 100 })
    if (!nameCheck.ok) return { ok: false, tool: toolName, status: 'error', error: nameCheck.error }
    const nodeName = nameCheck.value
    const modelCheck = validateSafeCliToken(args.model || (isVideo ? cfg.preferredVideoModel : cfg.preferredImageModel), 'model', { maxLen: 100 })
    if (!modelCheck.ok) return { ok: false, tool: toolName, status: 'error', error: modelCheck.error }
    const model = modelCheck.value
    const shouldRun = Boolean(args.run)

    const cliArgs = ['node', 'create', nodeName, '-t', isVideo ? 'video' : 'image', '-p', projectId, `--prompt=${prompt}`, '-s', `model=${model}`]
    if (typeof args.group === 'string' && args.group.trim()) {
      const grpCheck = validateSafeCliToken(args.group, 'group', { maxLen: 120 })
      if (!grpCheck.ok) return { ok: false, tool: toolName, status: 'error', error: grpCheck.error }
      cliArgs.push('-g', grpCheck.value)
    }
    if (typeof args.aspect_ratio === 'string' && args.aspect_ratio.trim()) {
      const arCheck = validateSafeCliToken(args.aspect_ratio, 'aspect_ratio', { maxLen: 32 })
      if (!arCheck.ok) return { ok: false, tool: toolName, status: 'error', error: arCheck.error }
      cliArgs.push('-s', `ratio=${arCheck.value}`)
    }
    if (typeof args.resolution === 'string' && args.resolution.trim()) {
      const resCheck = validateSafeCliToken(args.resolution, 'resolution', { maxLen: 32 })
      if (!resCheck.ok) return { ok: false, tool: toolName, status: 'error', error: resCheck.error }
      cliArgs.push('-s', `resolution=${resCheck.value}`)
    }
    if (isVideo) {
      if (typeof args.mode_type === 'string' && args.mode_type.trim()) {
        const modeCheck = validateSafeCliToken(args.mode_type, 'mode_type', { maxLen: 48 })
        if (!modeCheck.ok) return { ok: false, tool: toolName, status: 'error', error: modeCheck.error }
        cliArgs.push('-s', `modeType=${modeCheck.value}`)
      }
      if (args.duration !== undefined && Number.isFinite(Number(args.duration))) {
        cliArgs.push('-s', `duration=${Math.round(Number(args.duration))}`)
      }
      if (typeof args.generate_audio === 'boolean') {
        cliArgs.push('-s', `enableSound=${args.generate_audio ? 'on' : 'off'}`)
      }
    } else {
      if (typeof args.quality === 'string' && args.quality.trim()) {
        const qCheck = validateSafeCliToken(args.quality, 'quality', { maxLen: 32 })
        if (!qCheck.ok) return { ok: false, tool: toolName, status: 'error', error: qCheck.error }
        cliArgs.push('-s', `quality=${qCheck.value}`)
      }
      if (args.count !== undefined && Number.isFinite(Number(args.count))) {
        cliArgs.push('-s', `count=${Math.max(1, Math.min(4, Math.round(Number(args.count))))}`)
      }
    }
    if (Array.isArray(args.reference_nodes)) {
      for (const ref of args.reference_nodes) {
        const refCheck = validateSafeCliToken(ref, 'reference_nodes', { maxLen: 120 })
        if (!refCheck.ok) return { ok: false, tool: toolName, status: 'error', error: refCheck.error }
        cliArgs.push('--left', refCheck.value)
      }
    }
    if (shouldRun) {
      cliArgs.push('--run')
    }

    const res = await runner(cliArgs, {
      cwd,
      env,
      timeoutMs: shouldRun ? 600_000 : 30_000,
    })

    const appliedParams = {
      model,
      ...(args.resolution ? { resolution: String(args.resolution) } : {}),
      ...(args.aspect_ratio ? { aspect_ratio: String(args.aspect_ratio) } : {}),
      ...(isVideo && args.duration !== undefined ? { duration: Number(args.duration) } : {}),
      ...(isVideo && typeof args.generate_audio === 'boolean' ? { generate_audio: args.generate_audio } : {}),
      prompt,
    }
    const payload = normalizeRunResultToStudioPayload(res, {
      toolName,
      mediaType: isVideo ? 'video' : 'image',
      projectId,
      nodeName,
      appliedParams,
    })
    if (payload.ok && shouldRun && (!payload.items?.[0]?.media_url || !payload.node_ids?.length)) {
      const lookupTarget = payload.node_ids?.[0] || nodeName
      const det = await runner(['node', '-p', projectId, lookupTarget], { cwd, env, timeoutMs: 20_000 })
      if (det.ok && det.data) {
        const hydrated = normalizeNodeToStudioItem(det.data, { asAsset: false, projectId })
        if (hydrated) {
          payload.node_ids = [hydrated.node_id]
          payload.items = [hydrated]
          if (hydrated.media_url) {
            payload.status = 'succeeded'
            payload.summary = `✅ 已生成「${hydrated.name}」(${hydrated.type})，共 ${(hydrated.media_urls || [hydrated.media_url]).length} 条产物`
          }
        }
      }
    }
    return payload
  }

  if (toolName === 'libtv_video_final') {
    const nodeCheck = validateSafeCliToken(args.node, 'node', { maxLen: 120 })
    if (!nodeCheck.ok) return { ok: false, tool: toolName, status: 'error', error: nodeCheck.error }
    const node = nodeCheck.value
    const resolved = await resolveProjectUuid({ projectId: args.project_id, cfg, cwd, runner, env })
    if (!resolved.ok) return { ok: false, tool: toolName, status: 'error', error: resolved.error }
    const projectId = resolved.projectUuid
    const resolution = String(args.resolution || '1080p').trim().toLowerCase()
    if (resolution !== '1080p' && resolution !== '4k') {
      return { ok: false, tool: toolName, status: 'error', error: 'resolution must be "1080p" or "4k"' }
    }
    const cliArgs = ['video', 'final', '-n', node, '-p', projectId, '--resolution', resolution]
    if (typeof args.group === 'string' && args.group.trim()) {
      const grpCheck = validateSafeCliToken(args.group, 'group', { maxLen: 120 })
      if (!grpCheck.ok) return { ok: false, tool: toolName, status: 'error', error: grpCheck.error }
      cliArgs.push('-g', grpCheck.value)
    }
    if (args.confirm_repeat) cliArgs.push('--confirm-repeat')

    const res = await runner(cliArgs, { cwd, env, timeoutMs: 600_000 })
    const payload = normalizeRunResultToStudioPayload(res, {
      toolName,
      mediaType: 'video',
      projectId,
      nodeName: `${node}-${resolution}`,
      appliedParams: { resolution },
    })
    if (payload.ok && !payload.items?.[0]?.media_url && payload.node_ids?.[0]) {
      const det = await runner(['node', '-p', projectId, payload.node_ids[0]], { cwd, env, timeoutMs: 20_000 })
      if (det.ok && det.data) {
        const hydrated = normalizeNodeToStudioItem(det.data, { asAsset: false, projectId })
        if (hydrated?.media_url) {
          payload.items = [hydrated]
          payload.status = 'succeeded'
          payload.summary = `✅ 已升级正片「${hydrated.name}」(${resolution})，共 ${(hydrated.media_urls || [hydrated.media_url]).length} 条产物`
        }
      }
    }
    return payload
  }

  if (toolName === 'libtv_video_hd') {
    const nodeCheck = validateSafeCliToken(args.node, 'node', { maxLen: 120 })
    if (!nodeCheck.ok) return { ok: false, tool: toolName, status: 'error', error: nodeCheck.error }
    const node = nodeCheck.value
    const resolved = await resolveProjectUuid({ projectId: args.project_id, cfg, cwd, runner, env })
    if (!resolved.ok) return { ok: false, tool: toolName, status: 'error', error: resolved.error }
    const projectId = resolved.projectUuid
    const cliArgs = ['video', 'hd', '-n', node, '-p', projectId]
    if (typeof args.model === 'string' && args.model.trim()) {
      const modelCheck = validateSafeCliToken(args.model, 'model', { maxLen: 100 })
      if (!modelCheck.ok) return { ok: false, tool: toolName, status: 'error', error: modelCheck.error }
      cliArgs.push('--model', modelCheck.value)
    }
    if (typeof args.group === 'string' && args.group.trim()) {
      const grpCheck = validateSafeCliToken(args.group, 'group', { maxLen: 120 })
      if (!grpCheck.ok) return { ok: false, tool: toolName, status: 'error', error: grpCheck.error }
      cliArgs.push('-g', grpCheck.value)
    }

    const res = await runner(cliArgs, { cwd, env, timeoutMs: 600_000 })
    const payload = normalizeRunResultToStudioPayload(res, {
      toolName,
      mediaType: 'video',
      projectId,
      nodeName: `${node}-HD`,
    })
    if (payload.ok && !payload.items?.[0]?.media_url && payload.node_ids?.[0]) {
      const det = await runner(['node', '-p', projectId, payload.node_ids[0]], { cwd, env, timeoutMs: 20_000 })
      if (det.ok && det.data) {
        const hydrated = normalizeNodeToStudioItem(det.data, { asAsset: false, projectId })
        if (hydrated?.media_url) {
          payload.items = [hydrated]
          payload.status = 'succeeded'
          payload.summary = `✅ 已超分「${hydrated.name}」，共 ${(hydrated.media_urls || [hydrated.media_url]).length} 条产物`
        }
      }
    }
    return payload
  }

  if (toolName === 'libtv_download_media') {
    const nodeCheck = validateSafeCliToken(args.node, 'node', { maxLen: 120 })
    if (!nodeCheck.ok) return { ok: false, tool: toolName, status: 'error', error: nodeCheck.error }
    const node = nodeCheck.value

    let safeOutDir = ''
    if (typeof args.out_dir === 'string' && args.out_dir.trim()) {
      const absOutDir = resolve(cwd, args.out_dir.trim())
      const dirCheck = validateDownloadOutDir(absOutDir)
      if (!dirCheck.ok) return { ok: false, tool: toolName, status: 'error', error: dirCheck.error }
      safeOutDir = dirCheck.value
    }
    let safeGroup = ''
    if (typeof args.group === 'string' && args.group.trim()) {
      const grpCheck = validateSafeCliToken(args.group, 'group', { maxLen: 120 })
      if (!grpCheck.ok) return { ok: false, tool: toolName, status: 'error', error: grpCheck.error }
      safeGroup = grpCheck.value
    }

    const resolved = await resolveProjectUuid({ projectId: args.project_id, cfg, cwd, runner, env })
    if (!resolved.ok) return { ok: false, tool: toolName, status: 'error', error: resolved.error }
    const projectId = resolved.projectUuid

    let watermarkBool
    if (typeof args.watermark === 'boolean') {
      watermarkBool = args.watermark
    } else if (cfg.watermark === 'false') {
      watermarkBool = false
    } else if (cfg.watermark === 'true') {
      watermarkBool = true
    } else {
      // Auto-detect VIP status via account info
      const acc = await runner(['account', 'info'], { cwd, env, timeoutMs: 20_000 })
      const effectiveVip = Boolean(acc?.data?.activeAccount?.memberAccount?.effective)
      watermarkBool = !effectiveVip
    }

    const cliArgs = ['download', '-n', node, '-p', projectId, '--watermark', watermarkBool ? 'true' : 'false']
    if (safeOutDir) {
      cliArgs.push('-o', safeOutDir)
    }
    if (safeGroup) {
      cliArgs.push('-g', safeGroup)
    }
    const res = await runner(cliArgs, { cwd, env, timeoutMs: 180_000, parseJson: false })
    if (!res.ok) return { ok: false, tool: toolName, status: 'error', error: res.error }
    const files = String(res.data || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    // Intentionally omit `items[]` so local file paths without thumbs never pollute the Reference Asset Picker.
    return {
      ok: true,
      tool: toolName,
      status: 'downloaded',
      project_id: projectId,
      project_url: buildCanvasUrl(projectId),
      count: files.length,
      files: files.map(p => ({ name: basename(p), path: p })),
      summary: files.length > 0
        ? `✅ 已下载 ${files.length} 个文件到本地：${files.join(', ')}`
        : '下载完成但未返回文件路径。',
    }
  }

  return { ok: false, tool: toolName, status: 'error', error: `Unknown tool: ${toolName}` }
}

export async function handleJsonRpcMessage(msg, deps = {}) {
  if (!msg || typeof msg !== 'object') return null
  const id = msg.id
  const method = String(msg.method || '')

  // JSON-RPC notifications have no id and expect no reply
  if (id === undefined || id === null) {
    return null
  }

  if (method === 'initialize') {
    const clientVer = String(msg.params?.protocolVersion || '2024-11-05')
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVer,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'libtv-cli-mcp',
          version: readPkgVersion(),
        },
        instructions: 'LibTV CLI MCP bridge: always check libtv_status first. If status is cli_missing, ask user confirmation to install official libtv CLI; if status is login_required, call libtv_login to pop up one-time browser auth on the host computer. Confirm model parameters via libtv_get_model, upload local files natively with libtv_upload_media, and never pass run=true on paid image/video renders until the user explicitly confirms.',
      },
    }
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: LIBTV_MCP_TOOLS },
    }
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name || '')
    const toolArgs = msg.params?.arguments || {}
    try {
      const payload = await dispatchToolCall(toolName, toolArgs, deps)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(payload, null, 2),
            },
          ],
          isError: payload?.ok === false,
        },
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, tool: toolName, error: err?.message || String(err) }),
            },
          ],
          isError: true,
        },
      }
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  }
}

function startStdioServer() {
  let buf = Buffer.alloc(0)
  let detectedFraming = '' // 'lsp' | 'ndjson'

  const writeReply = obj => {
    if (!obj) return
    const payload = JSON.stringify(obj)
    if (detectedFraming === 'lsp') {
      const byteLen = Buffer.byteLength(payload, 'utf8')
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`)
    } else {
      process.stdout.write(`${payload}\n`)
    }
  }

  const processMessage = async rawJson => {
    let msg
    try {
      msg = JSON.parse(rawJson)
    } catch (err) {
      process.stderr.write(`[libtv-mcp] invalid JSON-RPC payload: ${err.message}\n`)
      return
    }
    const reply = await handleJsonRpcMessage(msg)
    if (reply) writeReply(reply)
  }

  const drainBuffer = () => {
    while (buf.length > 0) {
      // Skip leading CR/LF whitespace in NDJSON mode
      if (!detectedFraming) {
        const preview = buf.toString('utf8', 0, Math.min(buf.length, 32)).trimStart()
        if (!preview) {
          buf = Buffer.alloc(0)
          return
        }
        detectedFraming = /^content-length:/i.test(preview) ? 'lsp' : 'ndjson'
      }

      if (detectedFraming === 'lsp') {
        const sepIdx = buf.indexOf('\r\n\r\n')
        if (sepIdx < 0) return
        const headerStr = buf.subarray(0, sepIdx).toString('utf8')
        const m = /content-length:\s*(\d+)/i.exec(headerStr)
        if (!m) {
          buf = buf.subarray(sepIdx + 4)
          continue
        }
        const len = Number(m[1])
        const bodyStart = sepIdx + 4
        if (buf.length < bodyStart + len) return
        const bodyStr = buf.subarray(bodyStart, bodyStart + len).toString('utf8')
        buf = buf.subarray(bodyStart + len)
        void processMessage(bodyStr)
      } else {
        const nlIdx = buf.indexOf(0x0a)
        if (nlIdx < 0) return
        const line = buf.subarray(0, nlIdx).toString('utf8').trim()
        buf = buf.subarray(nlIdx + 1)
        if (line) void processMessage(line)
      }
    }
  }

  process.stdin.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    drainBuffer()
  })

  process.stdin.on('end', () => {
    // Allow any in-flight tool call promises to settle naturally
  })

  process.stderr.write(`[libtv-mcp] libtv-cli-mcp v${readPkgVersion()} ready on stdio\n`)
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  startStdioServer()
}
