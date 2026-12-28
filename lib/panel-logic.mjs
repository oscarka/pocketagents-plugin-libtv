import { buildCanvasUrl } from './config.mjs'

const CANVAS_URL_RE = /https:\/\/www\.(?:liblib\.tv|libtv\.com)\/canvas\?projectId=[A-Za-z0-9_-]+/i
const LIBTV_MENTION_RE = /\b(libtv|liblib|seedance|kling|seedream|star-video|libtv_create_|libtv_video_final|libtv_upload_media)\b/i

export function extractLibtvSignals(text = '') {
  const s = String(text || '')
  const mentioned = LIBTV_MENTION_RE.test(s)
  const canvasMatch = s.match(CANVAS_URL_RE)
  const awaitingConfirmation = mentioned && (
    /确认.{0,12}(提交|生成|开跑|执行)|先不要提交|核对.{0,12}参数|confirm.{0,20}(generate|render|submit)/i.test(s)
  )
  const renderDone = mentioned && (
    /(已完成|生成完成|已生成|status['":\s]+succeeded|成片已出|出片完成|升级为\s*(?:1080p|4k))/i.test(s)
  )
  const needsLogin = mentioned && (
    /(libtv login|login_required|尚未登录|凭据已过期|401|AUTH_)/i.test(s)
  )
  const isDraftMentioned = /(样片|480p|star-video2\.5-draft|draftToFinal|video final)/i.test(s)

  return {
    mentioned,
    canvasUrl: canvasMatch ? canvasMatch[0] : '',
    awaitingConfirmation,
    renderDone,
    needsLogin,
    isDraftMentioned,
  }
}

export function buildHealthPayload(cfg = {}, version = '0.1.0') {
  const projShort = cfg.defaultProjectUuid ? `画布 ${cfg.defaultProjectUuid.slice(0, 8)}` : '自动匹配画布'
  return {
    ok: true,
    name: 'LibTV Studio',
    shortLabel: '📺 LibTV',
    version,
    statusText: `${cfg.preferredVideoModel || 'Seedance 2.6 Flash'} · ${projShort}`,
  }
}

export function buildPanelResponse(body = {}, cfg = {}) {
  const event = String(body?.event || 'task_completed')
  const lastOutput = String(body?.lastOutput || '')
  const sessionTitle = String(body?.sessionTitle || body?.project || '当前会话')
  const signals = extractLibtvSignals(lastOutput)
  const videoModel = cfg.preferredVideoModel || 'Seedance 2.6 Flash'
  const defaultCanvas = buildCanvasUrl(cfg.defaultProjectUuid)

  if (event === 'task_completed' && !signals.mentioned) {
    return { ok: true, panel: null }
  }

  if (signals.awaitingConfirmation) {
    return {
      ok: true,
      panel: {
        id: `libtv_confirm_${Date.now()}`,
        title: '📺 LibTV 生成确认',
        badge: '待确认参数',
        tone: 'warning',
        subtitle: videoModel,
        body: 'AI 已完成 LibTV 模型 Schema 与目标画布核对。确认参数无误后，点下方按钮立即提交生成并等待成片。',
        tags: [videoModel, 'CLI MCP'],
        options: [
          {
            id: 'opt_confirm_run',
            label: '确认参数并立即生成',
            style: 'primary',
            kind: 'fill',
            text: '参数没问题，请立即调用 libtv_create_video（run=true）提交生成并等待出片返回观看链接。',
          },
          {
            id: 'opt_switch_draft',
            label: '改 480p 样片先试跑',
            style: 'default',
            kind: 'fill',
            text: '先改用 Seedance 2.5（样片模式）480p 跑一版小样，满意再升 1080p 正片。',
          },
          {
            id: 'opt_list_assets',
            label: '同步画布素材',
            style: 'ghost',
            kind: 'fill',
            text: '请先调用 libtv_list_assets 列出当前画布里的参考素材节点。',
          },
        ],
      },
      notify: event === 'task_completed'
        ? {
            title: `📺 LibTV 待确认 · ${sessionTitle}`,
            body: '模型与画布已核对完毕，点开一键确认提交生成',
          }
        : undefined,
    }
  }

  if (signals.renderDone) {
    const options = []
    if (signals.isDraftMentioned) {
      options.push({
        id: 'opt_upgrade_1080p',
        label: '满意，样片升 1080p 正片',
        style: 'primary',
        kind: 'fill',
        text: '这版样片效果满意，请调用 libtv_video_final 升级为 1080p 正片并返回新成片链接。',
      })
    }
    options.push(
      {
        id: 'opt_video_hd',
        label: 'Topaz 超分高清',
        style: signals.isDraftMentioned ? 'default' : 'primary',
        kind: 'fill',
        text: '请对刚才生成的视频节点调用 libtv_video_hd（Topazlabs）做高清超分处理。',
      },
      {
        id: 'opt_download',
        label: '下载无水印原片',
        style: 'default',
        kind: 'fill',
        text: '请调用 libtv_download_media（watermark=false）把刚才的成片下载到电脑本地并告诉我路径。',
      },
    )
    const canvasHref = signals.canvasUrl || defaultCanvas
    if (canvasHref) {
      options.push({
        id: 'opt_copy_canvas',
        label: '复制画布链接',
        style: 'ghost',
        kind: 'copy',
        text: canvasHref,
      })
    }
    return {
      ok: true,
      panel: {
        id: `libtv_done_${Date.now()}`,
        title: '📺 LibTV 出片完成',
        badge: '已出片',
        tone: 'success',
        subtitle: videoModel,
        body: canvasHref
          ? `视频/图片已写入 LibTV 画布：${canvasHref}`
          : '生成已完成并写入 LibTV 画布，可直接升正片、超分或下载原片。',
        tags: ['已同步画布', 'LibTV CLI'],
        options,
      },
      notify: event === 'task_completed'
        ? {
            title: `✅ LibTV 出片完成 · ${sessionTitle}`,
            body: '点开查看结果，或一键升 1080p / Topaz 超分',
          }
        : undefined,
    }
  }

  if (signals.needsLogin && event === 'task_completed') {
    return {
      ok: true,
      panel: {
        id: `libtv_auth_${Date.now()}`,
        title: '📺 LibTV 需要重新登录',
        badge: '待登录',
        tone: 'warning',
        subtitle: '~/.libtv/credentials.json',
        body: '检测到 LibTV CLI 凭据缺失或过期，请在电脑端运行 libtv login web 完成一次性登录。',
        tags: ['CLI 凭据'],
        options: [
          {
            id: 'opt_recheck',
            label: '我已登录，重新检查',
            style: 'primary',
            kind: 'fill',
            text: '我已完成 LibTV 登录，请重新调用 libtv_status 检查账号和画布状态并继续刚才的任务。',
          },
        ],
      },
    }
  }

  return {
    ok: true,
    panel: {
      id: `libtv_deck_${Date.now()}`,
      title: '📺 LibTV 制片快捷栏',
      badge: videoModel,
      tone: 'info',
      subtitle: cfg.defaultProjectUuid ? `默认画布 ${cfg.defaultProjectUuid.slice(0, 8)}` : '自动匹配最近画布',
      body: '选择下方快捷指令，一键填入输入框发送给电脑端 LibTV CLI MCP 执行。',
      tags: ['Seedance 2.6', 'Kling 4.5', '原生直传'],
      options: [
        {
          id: 'opt_status',
          label: '查账号与画布',
          style: 'primary',
          kind: 'fill',
          text: '请调用 libtv_status 和 libtv_list_projects 查看当前 LibTV 账号、VIP 套餐与最近画布。',
        },
        {
          id: 'opt_sync_assets',
          label: '同步画布素材与成片',
          style: 'default',
          kind: 'fill',
          text: '请调用 libtv_list_assets 和 libtv_read_project 同步当前 LibTV 画布的参考素材与已生成视频。',
        },
        {
          id: 'opt_toggle_model',
          label: videoModel === 'Seedance 2.6 Flash' ? '切默认模型：Seedance 2.6' : '切默认模型：Seedance 2.6 Flash',
          style: 'ghost',
          kind: 'callback',
          actionId: 'toggle_model',
        },
        {
          id: 'opt_bind_project',
          label: '设置默认画布 UUID',
          style: 'ghost',
          kind: 'callback',
          actionId: 'set_default_project',
          inputPlaceholder: '粘贴 LibTV 画布 UUID（留空清空）…',
        },
      ],
    },
  }
}

export function handlePanelAction(body = {}, cfg = {}, saveFn) {
  const actionId = String(body?.actionId || '').trim()
  const inputText = String(body?.inputText || '').trim()

  if (actionId === 'toggle_model') {
    const nextModel = cfg.preferredVideoModel === 'Seedance 2.6 Flash'
      ? 'Seedance 2.6'
      : 'Seedance 2.6 Flash'
    const updated = saveFn({ ...cfg, preferredVideoModel: nextModel })
    return {
      ok: true,
      toast: `已切换默认视频模型：${nextModel}`,
      panel: buildPanelResponse({ event: 'manual_trigger' }, updated).panel,
    }
  }

  if (actionId === 'set_default_project') {
    if (inputText && !/^[A-Za-z0-9_-]{8,64}$/.test(inputText)) {
      return { ok: false, error: '画布 UUID 格式无效（仅允许字母、数字、连字符和下划线）' }
    }
    const updated = saveFn({ ...cfg, defaultProjectUuid: inputText })
    return {
      ok: true,
      toast: inputText ? `已绑定默认画布：${inputText}` : '已清空默认画布（将自动匹配最近画布）',
      panel: buildPanelResponse({ event: 'manual_trigger' }, updated).panel,
    }
  }

  return { ok: false, error: `未知动作：${actionId || '(empty)'}` }
}
