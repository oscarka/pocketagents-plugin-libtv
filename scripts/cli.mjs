#!/usr/bin/env node
/**
 * pocketagents-plugin-libtv (libtv-remote) CLI
 *
 * Subcommands:
 *   setup       Interactive setup wizard (default project, model, optional Antigravity install)
 *   login       Run `libtv login web --open` using the installed LibTV CLI
 *   status      Display plugin config, resolved `libtv` binary, and login status
 *   doctor      Run read-only environment & LibTV connectivity diagnostics
 *   panel       Start optional PocketAgents External Plugin v1.1 HTTP panel server
 *   help        Show usage information
 */

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import {
  LIBTV_REMOTE_MCP_URL,
  findLibtvBinary,
  getConfigPath,
  getCredentialsPath,
  loadConfig,
  saveConfig,
} from '../lib/config.mjs'
import { runLibtvCli } from '../lib/libtv-runner.mjs'
import { startPanelServer } from './panel-server.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')

function readPkgVersion() {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version || '0.1.0'
  } catch {
    return '0.1.0'
  }
}

export function parseFlags(argv = []) {
  const positionals = []
  const flags = {
    project: '',
    videoModel: '',
    imageModel: '',
    port: null,
    host: '',
    token: '',
    yes: false,
    withRemoteMcp: false,
    installAntigravity: false,
    help: false,
    version: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] || '')
    if (a === '-h' || a === '--help') flags.help = true
    else if (a === '-v' || a === '--version') flags.version = true
    else if (a === '-y' || a === '--yes') flags.yes = true
    else if (a === '--with-remote-mcp') flags.withRemoteMcp = true
    else if (a === '--install-antigravity') flags.installAntigravity = true
    else if (a === '--project' && argv[i + 1]) flags.project = argv[++i]
    else if (a.startsWith('--project=')) flags.project = a.slice('--project='.length)
    else if (a === '--video-model' && argv[i + 1]) flags.videoModel = argv[++i]
    else if (a === '--image-model' && argv[i + 1]) flags.imageModel = argv[++i]
    else if ((a === '-p' || a === '--port') && argv[i + 1]) flags.port = Number(argv[++i])
    else if (a.startsWith('--port=')) flags.port = Number(a.slice('--port='.length))
    else if (a === '--host' && argv[i + 1]) flags.host = argv[++i]
    else if (a.startsWith('--host=')) flags.host = a.slice('--host='.length)
    else if (a === '--token' && argv[i + 1]) flags.token = argv[++i]
    else if (a.startsWith('--token=')) flags.token = a.slice('--token='.length)
    else if (!a.startsWith('-')) positionals.push(a)
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags }
}

function printHelp() {
  console.log(`pocketagents-plugin-libtv (LibTV Studio) v${readPkgVersion()}

PocketAgents plugin for LibTV Studio (also works with Antigravity, Claude Code & Codex).

Usage:
  pocketagents-plugin-libtv <command> [options]

Commands:
  setup       Configure default project/models and optionally install into Antigravity
  login       Run \`libtv login web --open\` for one-time browser login
  status      Display current config, resolved \`libtv\` binary, and login state
  doctor      Run read-only environment & LibTV API connectivity diagnostics
  panel       Start optional PocketAgents External Plugin v1.1 panel server (port 8792)
  help        Show this help message

Options:
  --project <uuid>           Default LibTV canvas UUID
  --video-model <name>       Default video model (default: Seedance 2.6 Flash)
  --image-model <name>       Default image model (default: Lib Image 2.6 Pro)
  --install-antigravity      Install/update plugin in ~/.gemini/config/plugins/libtv
  --with-remote-mcp          Also register official remote MCP (${LIBTV_REMOTE_MCP_URL})
  --port <number>            Panel port (default: 8792)
  --host <addr>              Panel bind address (default: 127.0.0.1)
  --token <secret>           Optional Bearer token for panel requests
  -y, --yes                  Non-interactive mode
`)
}

function installIntoAntigravityPlugins({ withRemoteMcp = false } = {}) {
  const targetDir = join(homedir(), '.gemini', 'config', 'plugins', 'libtv')
  mkdirSync(dirname(targetDir), { recursive: true })
  const skipNames = new Set(['.git', 'node_modules', '_state'])
  cpSync(REPO_ROOT, targetDir, {
    recursive: true,
    force: true,
    filter: src => !skipNames.has(src.split(/[\\/]/).pop()),
  })
  if (withRemoteMcp) {
    const mcpPath = join(targetDir, 'mcp_config.json')
    if (existsSync(mcpPath)) {
      const parsed = JSON.parse(readFileSync(mcpPath, 'utf8'))
      parsed.mcpServers = parsed.mcpServers || {}
      parsed.mcpServers.libtv_remote = {
        serverUrl: LIBTV_REMOTE_MCP_URL,
        timeoutSeconds: 600,
      }
      writeFileSync(mcpPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
    }
  }
  return targetDir
}

async function runSetup(flags) {
  const existing = loadConfig()
  const interactive = !flags.yes && process.stdin.isTTY && process.stdout.isTTY
  let rl = null
  const ask = async (q, fallback = '') => {
    if (!interactive) return fallback
    if (!rl) rl = createInterface({ input: process.stdin, output: process.stdout })
    const ans = (await rl.question(`${q}${fallback ? ` [${fallback}]` : ''}: `)).trim()
    return ans || fallback
  }
  try {
    console.log(`\n📺 pocketagents-plugin-libtv (LibTV Studio) v${readPkgVersion()} — Setup\n`)
    const defaultProjectUuid = flags.project || (await ask('1) Default LibTV canvas UUID (leave blank to auto-pick)', existing.defaultProjectUuid))
    const preferredVideoModel = flags.videoModel || (await ask('2) Default video model', existing.preferredVideoModel))
    const preferredImageModel = flags.imageModel || (await ask('3) Default image model', existing.preferredImageModel))
    const { configPath, config } = saveConfig({
      ...existing,
      defaultProjectUuid,
      preferredVideoModel,
      preferredImageModel,
    })
    console.log(`\n✅ Saved configuration: ${configPath}`)
    console.log(`   libtv binary   : ${findLibtvBinary({ cfg: config })}`)
    console.log(`   Default canvas : ${config.defaultProjectUuid || '(auto)'}`)
    console.log(`   Video model    : ${config.preferredVideoModel}`)
    console.log(`   Image model    : ${config.preferredImageModel}`)

    if (flags.installAntigravity) {
      const dir = installIntoAntigravityPlugins({ withRemoteMcp: flags.withRemoteMcp })
      console.log(`   Antigravity    : Installed plugin at ${dir}`)
    }
  } finally {
    if (rl) rl.close()
  }
}

async function runLogin() {
  const bin = findLibtvBinary({ cfg: loadConfig() })
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, ['login', 'web', '--open'], { stdio: 'inherit' })
    child.on('error', rejectPromise)
    child.on('exit', code => {
      if (code && code !== 0) process.exitCode = code
      resolvePromise()
    })
  })
}

async function runStatus() {
  const cfg = loadConfig()
  const bin = findLibtvBinary({ cfg })
  const credsPath = getCredentialsPath()
  console.log(`pocketagents-plugin-libtv v${readPkgVersion()}`)
  console.log(`  Config file      : ${getConfigPath()} (${existsSync(getConfigPath()) ? 'saved' : 'defaults'})`)
  console.log(`  libtv binary     : ${bin} (${existsSync(bin) ? 'exists' : 'via PATH / missing'})`)
  console.log(`  Credentials file : ${credsPath} (${existsSync(credsPath) ? 'present' : 'not logged in'})`)
  console.log(`  Default canvas   : ${cfg.defaultProjectUuid || '(auto)'}`)
  console.log(`  Video model      : ${cfg.preferredVideoModel}`)
  console.log(`  Image model      : ${cfg.preferredImageModel}`)
  console.log(`  Panel default    : http://127.0.0.1:${cfg.panelPort}`)
}

async function runDoctor() {
  const cfg = loadConfig()
  const bin = findLibtvBinary({ cfg })
  const checks = []
  const nodeMajor = Number(process.versions.node.split('.')[0])
  checks.push({ name: 'Node.js >= 20', ok: nodeMajor >= 20, detail: `v${process.versions.node}` })

  const verRes = await runLibtvCli(['--version'], { bin, parseJson: false, timeoutMs: 8000 })
  checks.push({
    name: 'LibTV CLI executable',
    ok: verRes.ok,
    detail: verRes.ok ? `v${String(verRes.data || '').trim()} (${bin})` : `Not found (${verRes.error})`,
  })

  const stRes = verRes.ok ? await runLibtvCli(['status'], { bin, timeoutMs: 10_000 }) : null
  const loggedIn = Boolean(stRes?.ok && stRes.data?.auth?.loggedIn)
  checks.push({
    name: 'LibTV CLI authenticated',
    ok: loggedIn,
    detail: loggedIn ? `Logged in (${stRes.data.auth.token || 'token present'})` : 'Not logged in — run "libtv login web --open"',
  })

  if (loggedIn) {
    const accRes = await runLibtvCli(['account', 'info'], { bin, timeoutMs: 15_000 })
    const nick = accRes?.data?.user?.nickname || ''
    const vip = accRes?.data?.activeAccount?.memberAccount?.memberName || ''
    checks.push({
      name: 'LibTV API reachable',
      ok: Boolean(accRes?.ok && accRes?.data?.user),
      detail: accRes?.ok ? `${nick}${vip ? ` · ${vip}` : ''}` : (accRes?.error || 'API failed'),
    })
  }

  console.log('\n🩺 pocketagents-plugin-libtv doctor\n')
  let failed = 0
  for (const c of checks) {
    if (!c.ok) failed += 1
    console.log(`${c.ok ? '✅' : '⚠️ '} ${c.name}: ${c.detail}`)
  }
  console.log('')
  if (failed > 0) process.exitCode = 1
}

async function main() {
  const { command, flags } = parseFlags(process.argv.slice(2))
  if (flags.version) {
    console.log(readPkgVersion())
    return
  }
  if (flags.help || command === 'help') {
    printHelp()
    return
  }
  if (command === 'setup') await runSetup(flags)
  else if (command === 'login') await runLogin()
  else if (command === 'status') await runStatus()
  else if (command === 'doctor') await runDoctor()
  else if (command === 'panel') {
    const cfg = loadConfig()
    await startPanelServer({
      host: flags.host || process.env.LIBTV_PANEL_HOST || '127.0.0.1',
      port: flags.port || Number(process.env.LIBTV_PANEL_PORT) || cfg.panelPort,
      token: flags.token || process.env.LIBTV_PANEL_TOKEN || '',
    })
  } else {
    console.error(`Unknown command: ${command}\n`)
    printHelp()
    process.exitCode = 1
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  main().catch(err => {
    console.error(`❌ ${err?.message || err}`)
    process.exit(1)
  })
}
