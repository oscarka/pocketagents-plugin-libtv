# pocketagents-plugin-libtv (LibTV Studio)

**Official-grade [PocketAgents](https://github.com/oscarka/pocketagents) Creative & Media plugin for LibTV (`liblib.tv`)** — also compatible with **Antigravity, Claude Code, and OpenAI Codex**, with zero coupling to the PocketAgents core repository and zero third-party npm dependencies.

> **Category**: 🎨 Creative & Media · **Plugin ID**: `libtv` · **Mobile Display Name**: `LibTV Studio`  
> [中文文档](./README.zh-CN.md)

---

## Why This Exists

- **Native image / MP4 / audio upload (no Chrome required)**: Wraps the official `~/.libtv/libtv` CLI (`v1.2.2+`), uploading local images, MP4/MOV reference videos, and audio straight into LibTV canvases as reusable resource nodes.
- **Zero-change PocketAgents Studio telemetry**: Normalizes LibTV CLI JSON into PocketAgents' native `pluginToolEvents` schema (`items[].media_url`, `thumbnail_url`, `asset_id`, `node_id`, `project_url`, `plan.name`), immediately lighting up the mobile 2-column reference asset picker, 16:9 inline video player, and 1-tap `1080p` / `4K` / `Topaz HD` actions.
- **14 crisp MCP tools (low token overhead)**: Includes `libtv_login` for one-tap browser authorization plus install-time read-only prerequisite checks in PocketAgents (`prerequisites`), reusing `~/.libtv/credentials.json` across machines without loading 86 heavy remote schemas into context.
- **Real flagship model presets**: Pre-configured for `Seedance 2.6 Flash`, `Seedance 2.6 (4K)`, `Seedance 2.5 Draft`, `Seedance 2.5`, `Kling 4.5 Preview`, `Lib Image 2.6 Pro`, and `Seedream 5.5`.

---

## Quick Start

### 1. Install Official LibTV CLI & Log In Once

```bash
curl -fsSL https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.sh | bash
libtv login web --open
```

### 2. Install Directly from Your Phone in PocketAgents

1. Open **PocketAgents → Settings → Extensions → ➕ Install from GitHub**.
2. Paste `https://github.com/oscarka/pocketagents-plugin-libtv`, run the zero-trust security preview, and confirm.
3. PocketAgents installs both the **LibTV Studio mobile drawer** and the **computer-side companion Antigravity plugin + zero-dependency CLI MCP bridge**.
4. Tap **⚡ Sync** to roll it out to all other online Macs.

### 3. Optional: Start the External HTTP v1.1 Quick-Action Panel

```bash
node scripts/cli.mjs panel --port 8792
```

In PocketAgents **Settings → Extensions → External HTTP Plugins**, add `http://127.0.0.1:8792`.

---

## CLI Reference

```bash
pocketagents-plugin-libtv setup    # Configure default canvas/models and optionally install into Antigravity
pocketagents-plugin-libtv login    # Launch `libtv login web --open`
pocketagents-plugin-libtv status   # Inspect config, resolved `libtv` binary, and credentials
pocketagents-plugin-libtv doctor   # Run read-only environment and LibTV API checks
pocketagents-plugin-libtv panel    # Start optional PocketAgents External Plugin v1.1 server
```

## Verification

```bash
npm test
agy plugin validate .
```

## License

MIT
