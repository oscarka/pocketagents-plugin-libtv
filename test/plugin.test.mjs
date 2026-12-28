import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildCanvasUrl,
  loadConfig,
  normalizeWatermarkPref,
  sanitizeConfig,
  saveConfig,
} from '../lib/config.mjs'
import {
  extractUrlsFromNode,
  inferMediaType,
  inferUploadTypeFromPath,
  normalizeNodeToStudioItem,
  normalizeProjectsList,
  normalizeRunResultToStudioPayload,
  normalizeStatusAndAccount,
  parseCliJsonOutput,
  resolveProjectUuid,
} from '../lib/libtv-runner.mjs'
import {
  buildHealthPayload,
  buildPanelResponse,
  extractLibtvSignals,
  handlePanelAction,
} from '../lib/panel-logic.mjs'
import { parseFlags } from '../scripts/cli.mjs'
import {
  LIBTV_MCP_TOOLS,
  dispatchToolCall,
  handleJsonRpcMessage,
} from '../scripts/libtv-mcp-server.mjs'
import { createPanelHttpServer, startPanelServer } from '../scripts/panel-server.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

test('manifests parse cleanly and declare valid studioPanel & hostComponents', () => {
  const pa = JSON.parse(readFileSync(join(REPO_ROOT, 'pocketagents-plugin.json'), 'utf8'))
  const agy = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'))
  const mcp = JSON.parse(readFileSync(join(REPO_ROOT, 'mcp_config.json'), 'utf8'))

  assert.equal(pa.id, 'libtv')
  assert.equal(agy.name, 'libtv')
  assert.equal(pa.companionAntigravityPlugin.dir, 'libtv')
  assert.equal(pa.studioPanel.showBalanceBanner, false)
  assert.equal(pa.studioPanel.modes.length, 2)
  assert.equal(pa.studioPanel.uploadTargets.length, 3)
  assert.equal(pa.studioPanel.quickActions.length, 4)
  assert.equal(pa.studioPanel.galleryActions.length, 4)
  assert.equal(pa.prerequisites.length, 2)
  assert.deepEqual(pa.prerequisites.map(p => p.id), ['libtv_cli', 'libtv_auth'])
  assert.ok(pa.toolSubscriptions.includes('libtv_login'))
  assert.ok(pa.toolSubscriptions.includes('libtv_read_project'))
  assert.ok(pa.toolSubscriptions.includes('libtv_list_assets'))
  assert.ok(!pa.toolSubscriptions.includes('libtv_search_models'))
  assert.ok(!pa.toolSubscriptions.includes('libtv_download_media'))
  assert.equal(mcp.mcpServers.libtv_cli.command, 'node')
  assert.deepEqual(mcp.mcpServers.libtv_cli.args, ['scripts/libtv-mcp-server.mjs'])
})

test('config save/load sanitizes fields and isolates state dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libtv-cfg-'))
  try {
    const env = { LIBTV_PLUGIN_STATE_DIR: dir }
    const { config } = saveConfig({
      defaultProjectUuid: '11111111222233334444555566667777',
      preferredVideoModel: 'Seedance 2.6',
      watermark: 'vip',
      panelPort: 8892,
    }, { env })
    assert.equal(config.defaultProjectUuid, '11111111222233334444555566667777')
    assert.equal(config.watermark, 'false')
    assert.equal(config.panelPort, 8892)
    assert.equal(loadConfig({ env }).preferredVideoModel, 'Seedance 2.6')
    assert.equal(sanitizeConfig({ defaultProjectUuid: '../bad' }).defaultProjectUuid, '')
    assert.equal(normalizeWatermarkPref('yes'), 'true')
    assert.equal(buildCanvasUrl('abc12345'), 'https://www.liblib.tv/canvas?projectId=abc12345')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('libtv-runner normalizes real LibTV image & video node JSON into PocketAgents Studio items', () => {
  const realVideoNode = {
    nodeKey: 'v-demo-001',
    nodeType: 'video',
    name: '视频节点 1',
    data: {
      type: 'video',
      name: '视频节点 1',
      url: ['https://cdn.example.invalid/demo/video.mp4'],
      poster: 'https://cdn.example.invalid/demo/poster.jpg',
      taskInfo: { status: 2, taskId: 'task-999' },
      resourceMeta: { items: [{ kind: 'video', width: 848, height: 480 }] },
    },
  }

  assert.deepEqual(extractUrlsFromNode(realVideoNode), ['https://cdn.example.invalid/demo/video.mp4'])
  assert.equal(inferMediaType(realVideoNode), 'video')

  const galleryItem = normalizeNodeToStudioItem(realVideoNode, { asAsset: false, projectId: 'proj1' })
  assert.equal(galleryItem.node_id, 'v-demo-001')
  assert.equal(galleryItem.status, 'succeeded')
  assert.equal(galleryItem.media_url, 'https://cdn.example.invalid/demo/video.mp4')
  assert.equal(galleryItem.thumbnail_url, 'https://cdn.example.invalid/demo/poster.jpg')
  assert.equal(galleryItem.width, 848)
  assert.equal(galleryItem.height, 480)

  const assetItem = normalizeNodeToStudioItem(realVideoNode, { asAsset: true, projectId: 'proj1' })
  assert.equal(assetItem.asset_id, 'v-demo-001')
  assert.equal(assetItem.node_id, undefined)
  assert.equal(assetItem.path, 'canvas:proj1')

  assert.equal(inferUploadTypeFromPath('/tmp/animatic.mp4'), 'video')
  assert.equal(inferUploadTypeFromPath('/tmp/bgm.m4a'), 'audio')
  assert.equal(inferUploadTypeFromPath('/tmp/hero.png'), 'image')
  assert.deepEqual(parseCliJsonOutput('{"a":1}\n'), { a: 1 })

  // Multi-frame NDJSON & pretty-printed multi-object stdout from `libtv node create --run`
  const twoPrettyFrames = '{\n  "nodeKey": "i-abc123",\n  "nodeType": "image"\n}\n{\n  "ok": true,\n  "nodeKey": "i-abc123",\n  "name": "雨夜古巷",\n  "taskId": "tk-99",\n  "status": 2,\n  "url": ["https://cdn.example/rain.png"]\n}\n'
  const parsedSeq = parseCliJsonOutput(twoPrettyFrames)
  assert.equal(Array.isArray(parsedSeq), true)
  assert.equal(parsedSeq.length, 2)
  const mergedRun = normalizeRunResultToStudioPayload(
    { ok: true, data: parsedSeq },
    { toolName: 'libtv_create_image', mediaType: 'image', projectId: 'proj1', nodeName: '雨夜古巷' },
  )
  assert.equal(mergedRun.status, 'succeeded')
  assert.deepEqual(mergedRun.node_ids, ['i-abc123'])
  assert.equal(mergedRun.items[0].media_url, 'https://cdn.example/rain.png')
  assert.equal(mergedRun.items[0].thumbnail_url, 'https://cdn.example/rain.png')

  // Nested `{ node, run }` response shape
  const nestedRun = normalizeRunResultToStudioPayload(
    { ok: true, data: { node: { nodeKey: 'i-nested' }, run: { ok: true, status: 2, url: ['https://cdn.example/nested.png'] } } },
    { toolName: 'libtv_create_image', mediaType: 'image', projectId: 'proj1', nodeName: '嵌套节点' },
  )
  assert.equal(nestedRun.status, 'succeeded')
  assert.deepEqual(nestedRun.node_ids, ['i-nested'])
  assert.equal(nestedRun.items[0].media_url, 'https://cdn.example/nested.png')
})

test('normalizeStatusAndAccount & normalizeProjectsList match PocketAgents telemetry schema', () => {
  const statusOut = normalizeStatusAndAccount(
    { cliVersion: '1.2.2', auth: { loggedIn: true, activeAccountId: 100001 }, binding: { projectUuid: 'proj-uuid-1' } },
    {
      user: { nickname: 'Studio User' },
      activeAccount: {
        accountId: 100001,
        memberAccount: { memberName: 'VIP Plan', effective: true },
      },
    },
  )
  assert.equal(statusOut.ok, true)
  assert.equal(statusOut.plan.name, 'VIP Plan')
  assert.equal(statusOut.project_id, 'proj-uuid-1')
  assert.match(statusOut.project_url, /projectId=proj-uuid-1/)

  const projOut = normalizeProjectsList({
    total: 1,
    projectMetaList: [
      { uuid: 'proj-uuid-1', name: 'EP.02', coverUrl: 'https://cdn.example/cover.jpg' },
    ],
  })
  assert.equal(projOut.projects.length, 1)
  assert.equal(projOut.projects[0].project_id, 'proj-uuid-1')
  assert.equal(projOut.projects[0].cover_url, 'https://cdn.example/cover.jpg')
  assert.equal(projOut.items, undefined)
})

test('dispatchToolCall handles status, upload, create_video, video_final, and resolveProjectUuid with mocked runner', async () => {
  const calls = []
  const mockRunner = async args => {
    calls.push(args)
    if (args[0] === 'status') {
      return { ok: true, data: { cliVersion: '1.2.2', auth: { loggedIn: true }, binding: { projectUuid: 'p-12345678' } } }
    }
    if (args[0] === 'account' && args[1] === 'info') {
      return { ok: true, data: { user: { nickname: 'Tester' }, activeAccount: { accountId: 1, memberAccount: { memberName: 'VIP', effective: true } } } }
    }
    if (args[0] === 'upload') {
      return { ok: true, data: { nodeKey: 'v-up-01' } }
    }
    if (args[0] === 'node' && args[1] === '-p') {
      return { ok: true, data: { nodeKey: args[3], nodeType: 'video', name: '白模', data: { type: 'video', url: ['https://cdn.example/up.mp4'] } } }
    }
    if (args[0] === 'node' && args[1] === 'create') {
      return { ok: true, data: { ok: true, nodeKey: 'v-gen-01', name: '镜头1', taskId: 'tk-1', status: 2, url: ['https://cdn.example/gen.mp4'] } }
    }
    if (args[0] === 'video' && args[1] === 'final') {
      return { ok: true, data: { ok: true, nodeKey: 'v-final-01', name: '镜头1-1080p', taskId: 'tk-2', status: 2, url: ['https://cdn.example/final1080p.mp4'] } }
    }
    return { ok: true, data: {} }
  }

  const resolved = await resolveProjectUuid({ runner: mockRunner })
  assert.equal(resolved.projectUuid, 'p-12345678')

  const st = await dispatchToolCall('libtv_status', {}, { runner: mockRunner })
  assert.equal(st.ok, true)
  assert.equal(st.plan.name, 'VIP')

  // Upload real temp file
  const tmpDir = mkdtempSync(join(tmpdir(), 'libtv-up-'))
  const sampleMp4 = join(tmpDir, 'clay.mp4')
  writeFileSync(sampleMp4, 'fake-mp4-bytes')
  try {
    const up = await dispatchToolCall('libtv_upload_media', { local_file: sampleMp4 }, { runner: mockRunner })
    assert.equal(up.ok, true)
    assert.equal(up.status, 'uploaded')
    assert.equal(up.items[0].asset_id, 'v-up-01')
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  const gen = await dispatchToolCall('libtv_create_video', {
    prompt: 'Cinematic shot referencing {{Node "白模"}}',
    model: 'Seedance 2.6 Flash',
    resolution: '720p',
    aspect_ratio: '16:9',
    duration: 5,
    generate_audio: true,
    reference_nodes: ['v-up-01'],
    run: true,
  }, { runner: mockRunner })
  assert.equal(gen.ok, true)
  assert.equal(gen.status, 'succeeded')
  assert.equal(gen.items[0].media_url, 'https://cdn.example/gen.mp4')
  assert.equal(gen.applied_params.model, 'Seedance 2.6 Flash')

  const fin = await dispatchToolCall('libtv_video_final', { node: 'v-gen-01', resolution: '1080p' }, { runner: mockRunner })
  assert.equal(fin.ok, true)
  assert.equal(fin.items[0].media_url, 'https://cdn.example/final1080p.mp4')

  // Auto-hydration fallback when `node create --run` returns minimal payload without URL
  const hydrateRunner = async args => {
    if (args[0] === 'node' && args[1] === 'create') {
      return { ok: true, data: { rawText: 'done' } }
    }
    if (args[0] === 'node' && args[1] === '-p') {
      return {
        ok: true,
        data: {
          nodeKey: 'i-hydrated',
          nodeType: 'image',
          name: args[3],
          data: {
            type: 'image',
            name: args[3],
            url: ['https://cdn.example/hydrated.png'],
            taskInfo: { status: 2 },
            resourceMeta: { items: [{ width: 2048, height: 1152 }] },
          },
        },
      }
    }
    return { ok: true, data: {} }
  }
  const hydratedImg = await dispatchToolCall('libtv_create_image', {
    project_id: 'p-12345678',
    name: '测试生图',
    prompt: '雨夜古巷',
    run: true,
  }, { runner: hydrateRunner })
  assert.equal(hydratedImg.ok, true)
  assert.equal(hydratedImg.status, 'succeeded')
  assert.deepEqual(hydratedImg.node_ids, ['i-hydrated'])
  assert.equal(hydratedImg.items[0].media_url, 'https://cdn.example/hydrated.png')
  assert.equal(hydratedImg.items[0].width, 2048)
  assert.equal(hydratedImg.items[0].height, 1152)

  // Ensure non-asset tools (search_models, download_media, prepared run=false node) NEVER emit items[]
  const catalogRunner = async args => {
    if (args[0] === 'model' && args[1] === 'search') {
      return { ok: true, data: { matches: [{ modelKey: 'lib-image-2.6-s', modelName: 'Lib Image 2.6 Pro', icon: 'https://cdn.example/logo.png' }] } }
    }
    if (args[0] === 'download') {
      return { ok: true, data: '/tmp/test.png\n' }
    }
    if (args[0] === 'node' && args[1] === 'create') {
      return { ok: true, data: { nodeKey: 'i-draft-only', nodeType: 'image' } }
    }
    return { ok: true, data: {} }
  }
  const searchOut = await dispatchToolCall('libtv_search_models', { type: 'image' }, { runner: catalogRunner })
  assert.equal(searchOut.ok, true)
  assert.equal(searchOut.models.length, 1)
  assert.equal(searchOut.items, undefined)

  const dlOut = await dispatchToolCall('libtv_download_media', { project_id: 'p-12345678', node: 'i-1', watermark: false }, { runner: catalogRunner })
  assert.equal(dlOut.ok, true)
  assert.equal(dlOut.files.length, 1)
  assert.equal(dlOut.items, undefined)

  const stagedOut = await dispatchToolCall('libtv_create_image', { project_id: 'p-12345678', prompt: 'draft', run: false }, { runner: catalogRunner })
  assert.equal(stagedOut.ok, true)
  assert.equal(stagedOut.status, 'prepared')
  assert.equal(stagedOut.items, undefined)
})

test('MCP JSON-RPC handler & stdio process support NDJSON initialize + tools/list', async () => {
  const initReply = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  })
  assert.equal(initReply.result.serverInfo.name, 'libtv-cli-mcp')

  const listReply = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(listReply.result.tools.length, LIBTV_MCP_TOOLS.length)

  // Spawn real stdio MCP server and exchange NDJSON initialize + tools/list
  const serverPath = join(REPO_ROOT, 'scripts', 'libtv-mcp-server.mjs')
  const replies = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    let buf = ''
    const timer = setTimeout(() => {
      child.kill()
      rejectPromise(new Error('MCP stdio timeout'))
    }, 5000)
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const ln of lines) {
        if (!ln.trim()) continue
        out.push(JSON.parse(ln))
        if (out.length >= 2) {
          clearTimeout(timer)
          child.kill()
          resolvePromise(out)
        }
      }
    })
    child.on('error', err => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  })
  assert.equal(replies[0].id, 1)
  assert.equal(replies[1].id, 2)
  assert.equal(replies[1].result.tools.length, 14)
})

test('panel-logic & HTTP panel server conform to PocketAgents External Plugin v1.1 protocol', async () => {
  const sig = extractLibtvSignals('Seedance 2.6 已生成完成，画布：https://www.liblib.tv/canvas?projectId=11111111222233334444555566667777')
  assert.equal(sig.mentioned, true)
  assert.equal(sig.renderDone, true)
  assert.equal(sig.canvasUrl, 'https://www.liblib.tv/canvas?projectId=11111111222233334444555566667777')

  const silent = buildPanelResponse({ event: 'task_completed', lastOutput: 'Fixed unit test in React.' }, {})
  assert.equal(silent.panel, null)

  const donePanel = buildPanelResponse({
    event: 'task_completed',
    lastOutput: 'Seedance 2.5 样片 480p 生成完成，画布：https://www.liblib.tv/canvas?projectId=11111111222233334444555566667777',
  }, {})
  assert.equal(donePanel.panel.tone, 'success')
  assert.ok(donePanel.panel.options.some(o => o.id === 'opt_upgrade_1080p'))

  const health = buildHealthPayload({ preferredVideoModel: 'Seedance 2.6' }, '0.1.0')
  assert.equal(health.ok, true)
  assert.equal(health.shortLabel, '📺 LibTV')

  let saved = null
  const act = handlePanelAction({ actionId: 'toggle_model' }, { preferredVideoModel: 'Seedance 2.6 Flash' }, next => {
    saved = next
    return next
  })
  assert.equal(act.ok, true)
  assert.equal(saved.preferredVideoModel, 'Seedance 2.6')

  // Spin up HTTP panel server on ephemeral port
  const tmpState = mkdtempSync(join(tmpdir(), 'libtv-pnl-'))
  const srv = createPanelHttpServer({ token: 'secret-token-123', env: { LIBTV_PLUGIN_STATE_DIR: tmpState } })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  try {
    const unauth = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(unauth.status, 401)
    const authed = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: 'Bearer secret-token-123' },
    })
    assert.equal(authed.status, 200)
    assert.equal(authed.headers.get('x-content-type-options'), 'nosniff')
    const body = await authed.json()
    assert.equal(body.name, 'LibTV Studio')
  } finally {
    srv.close()
    rmSync(tmpState, { recursive: true, force: true })
  }

  const parsed = parseFlags(['panel', '--port', '8799', '--with-remote-mcp'])
  assert.equal(parsed.command, 'panel')
  assert.equal(parsed.flags.port, 8799)
  assert.equal(parsed.flags.withRemoteMcp, true)
})

test('security hardening blocks sensitive/non-media uploads, CLI flag injection, and unsafe panel binds', async () => {
  let runnerCalled = false
  const neverCalledRunner = async () => {
    runnerCalled = true
    return { ok: true, data: {} }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'libtv-sec-'))
  try {
    const envFile = join(tmpDir, '.env')
    const txtFile = join(tmpDir, 'notes.txt')
    const credFile = join(tmpDir, 'credentials.json')
    const symlinkPng = join(tmpDir, 'disguised.png')
    writeFileSync(envFile, 'SECRET=1')
    writeFileSync(txtFile, 'plain text')
    writeFileSync(credFile, '{"token":"fake"}')
    symlinkSync(credFile, symlinkPng)

    for (const badPath of [envFile, txtFile, credFile, symlinkPng, tmpDir]) {
      const res = await dispatchToolCall('libtv_upload_media', {
        local_file: badPath,
        project_id: '11111111222233334444555566667777',
      }, { runner: neverCalledRunner })
      assert.equal(res.ok, false, `Expected upload rejection for ${badPath}`)
    }

    // CLI leading-dash flag injection guards
    const badProject = await dispatchToolCall('libtv_read_project', { project_id: '--run' }, { runner: neverCalledRunner })
    assert.equal(badProject.ok, false)

    const badName = await dispatchToolCall('libtv_create_image', {
      project_id: '11111111222233334444555566667777',
      name: '--run',
      prompt: 'test',
    }, { runner: neverCalledRunner })
    assert.equal(badName.ok, false)

    const badRef = await dispatchToolCall('libtv_create_video', {
      project_id: '11111111222233334444555566667777',
      prompt: 'test',
      reference_nodes: ['--project'],
    }, { runner: neverCalledRunner })
    assert.equal(badRef.ok, false)

    const badNode = await dispatchToolCall('libtv_video_final', {
      project_id: '11111111222233334444555566667777',
      node: '-p',
    }, { runner: neverCalledRunner })
    assert.equal(badNode.ok, false)

    const badOutDir = await dispatchToolCall('libtv_download_media', {
      project_id: '11111111222233334444555566667777',
      node: 'v-demo-001',
      out_dir: '/tmp/.ssh/drop',
    }, { runner: neverCalledRunner })
    assert.equal(badOutDir.ok, false)

    assert.equal(runnerCalled, false)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  // Non-loopback panel bind without Bearer token must refuse to start
  await assert.rejects(
    () => startPanelServer({ host: '0.0.0.0', port: 0, token: '' }),
    /Refusing to bind non-loopback host/,
  )

  // Loopback panel server rejects DNS-rebinding Host headers with 403
  const srv = createPanelHttpServer({ token: '', enforceLoopbackHost: true })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  try {
    const httpMod = await import('node:http')
    const statusCode = await new Promise((resolvePromise, rejectPromise) => {
      const req = httpMod.request({
        hostname: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        headers: { Host: 'evil-rebind.example:8792' },
      }, res => {
        res.resume()
        resolvePromise(res.statusCode)
      })
      req.on('error', rejectPromise)
      req.end()
    })
    assert.equal(statusCode, 403)
  } finally {
    srv.close()
  }
})

test('libtv_status distinguishes cli_missing vs login_required and libtv_login handles one-time browser auth', async () => {
  const missingRunner = async () => ({ ok: false, code: 'ENOENT', error: 'spawn libtv ENOENT' })
  const stMissing = await dispatchToolCall('libtv_status', {}, { runner: missingRunner })
  assert.equal(stMissing.ok, false)
  assert.equal(stMissing.status, 'cli_missing')
  assert.equal(stMissing.cli_installed, false)
  assert.match(stMissing.install_command, /install-libtv-cli\.sh/)

  const loginMissing = await dispatchToolCall('libtv_login', {}, { runner: missingRunner })
  assert.equal(loginMissing.ok, false)
  assert.equal(loginMissing.status, 'cli_missing')

  let loggedIn = false
  let loginCalls = 0
  const statefulRunner = async args => {
    if (args[0] === 'status') {
      return { ok: true, data: { cliVersion: '1.2.2', auth: { loggedIn } } }
    }
    if (args[0] === 'account' && args[1] === 'info') {
      return {
        ok: true,
        data: {
          user: { nickname: 'Creator' },
          activeAccount: { accountId: 100001, memberAccount: { memberName: 'VIP Plan', effective: true } },
        },
      }
    }
    return { ok: true, data: {} }
  }
  const mockLoginRunner = async () => {
    loginCalls += 1
    loggedIn = true
    return { ok: true, code: 0, loginUrl: 'https://www.libtv.com/zh?callback_url=http://127.0.0.1:9999/callback' }
  }

  const stUnauth = await dispatchToolCall('libtv_status', {}, { runner: statefulRunner })
  assert.equal(stUnauth.ok, false)
  assert.equal(stUnauth.status, 'login_required')
  assert.equal(stUnauth.next_action, 'call_libtv_login')

  const loginRes = await dispatchToolCall('libtv_login', {}, { runner: statefulRunner, loginRunner: mockLoginRunner })
  assert.equal(loginRes.ok, true)
  assert.equal(loginRes.status, 'logged_in')
  assert.equal(loginRes.account_name, 'Creator')
  assert.equal(loginCalls, 1)

  // Calling libtv_login again short-circuits without popping another browser
  const again = await dispatchToolCall('libtv_login', {}, { runner: statefulRunner, loginRunner: mockLoginRunner })
  assert.equal(again.ok, true)
  assert.equal(again.status, 'already_logged_in')
  assert.equal(loginCalls, 1)
})

test('libtv_read_project returns full canvas_nodes (video/image/text), groups, upstream/downstream links, and bind_cwd', async () => {
  const seenCalls = []
  const canvasRunner = async args => {
    seenCalls.push(args)
    if (args[0] === 'project' && args[1] === 'use') return { ok: true, data: {} }
    if (args[0] === 'node' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          nodes: [
            { id: 't-script-1', type: 'text', name: '分镜脚本' },
            { id: 'i-hero-1', type: 'image', name: '雨夜剑客' },
            { id: 'v-shot-1', type: 'video', name: '拔剑镜头' },
          ],
        },
      }
    }
    if (args[0] === 'group' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          groups: [{ id: 'g-act1', name: '第一幕', nodeIds: ['t-script-1', 'i-hero-1', 'v-shot-1'] }],
        },
      }
    }
    if (args[0] === 'project' && args[1] === 'list') {
      return {
        ok: true,
        data: { projectMetaList: [{ uuid: '66c6520014274567922ac71e22c851fb', name: '雨夜古巷测试画布' }] },
      }
    }
    if (args[0] === 'node' && args[1] === '-p') {
      const key = args[3]
      if (key === 't-script-1') {
        return { ok: true, data: { nodeKey: key, nodeType: 'text', name: '分镜脚本', data: { type: 'text', text: '第一镜：雨夜古巷背影' } } }
      }
      if (key === 'i-hero-1') {
        return {
          ok: true,
          data: {
            nodeKey: key,
            nodeType: 'image',
            name: '雨夜剑客',
            data: {
              type: 'image',
              url: ['https://cdn.example/hero.png'],
              params: { prompt: '参考 {{Node "分镜脚本"}} 生成雨夜剑客', model: 'Lib Image 2.6 Pro', settings: { ratio: '16:9', resolution: '2K' } },
              taskInfo: { status: 2 },
              resourceMeta: { items: [{ width: 2048, height: 1152 }] },
            },
          },
        }
      }
      if (key === 'v-shot-1') {
        return {
          ok: true,
          data: {
            nodeKey: key,
            nodeType: 'video',
            name: '拔剑镜头',
            data: {
              type: 'video',
              url: ['https://cdn.example/shot.mp4'],
              params: { prompt: '参考 {{Node "雨夜剑客"}} 缓缓拔剑', model: 'Seedance 2.6 Flash', settings: { ratio: '16:9', resolution: '720p', duration: 5 } },
              taskInfo: { status: 2 },
            },
          },
        }
      }
    }
    return { ok: true, data: {} }
  }

  const out = await dispatchToolCall('libtv_read_project', {
    project_id: '66c6520014274567922ac71e22c851fb',
    bind_cwd: true,
  }, { runner: canvasRunner })

  assert.equal(out.ok, true)
  assert.equal(out.project_name, '雨夜古巷测试画布')
  assert.equal(out.groups.length, 1)
  assert.equal(out.groups[0].name, '第一幕')
  assert.equal(out.canvas_nodes.length, 3)
  assert.equal(out.items.length, 2, 'only playable video/image media go to items[]')
  const hero = out.canvas_nodes.find(n => n.node_id === 'i-hero-1')
  assert.equal(hero.group, '第一幕')
  assert.equal(hero.model, 'Lib Image 2.6 Pro')
  assert.equal(hero.resolution, '2K')
  assert.deepEqual(hero.upstream, ['分镜脚本'])
  assert.deepEqual(hero.downstream, ['拔剑镜头'])
  assert.ok(seenCalls.some(a => a[0] === 'project' && a[1] === 'use'), 'bind_cwd=true must run libtv project use')

  // Verify pocketagents-plugin.json declares supportsCanvas, mediaTypes, and subscribes to libtv_list_projects
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'pocketagents-plugin.json'), 'utf8'))
  assert.equal(manifest.studioPanel.supportsCanvas, true)
  const up1080 = manifest.studioPanel.galleryActions.find(a => a.id === 'final_1080p')
  assert.deepEqual(up1080.mediaTypes, ['video'])
  assert.ok(manifest.toolSubscriptions.includes('libtv_list_projects'), 'toolSubscriptions must include libtv_list_projects for Canvas Switcher')
})
