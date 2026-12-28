---
name: libtv-studio
description: End-to-end LibTV Creative OS workflow across Antigravity, Claude Code, Codex, and PocketAgents. Use when checking LibTV account/VIP status and canvases, syncing reference assets and finished media into the PocketAgents mobile Studio drawer, natively uploading local images/MP4/audio files to LibTV, inspecting live model schemas (Seedance 2.6, Seedance 2.5, Kling 4.5, Lib Image 2.6, Seedream 5.5), generating images/videos, upgrading drafts to 1080p/4K finals, or running Topaz HD upscaling.
---

# LibTV Studio Workflow

Operate LibTV end-to-end with **native image/MP4/audio upload (zero Chrome needed)**, **explicit pre-generation parameter verification**, and **full PocketAgents mobile Studio synchronization**.

---

## 1. Tool Routing (Always Follow This Priority)

1. **LibTV CLI MCP Bridge (`libtv_cli`) — Primary for all standard production & PocketAgents Studio sync:**
   - Status & canvases: `libtv_status`, `libtv_list_projects`, `libtv_create_project`.
   - Studio asset & output sync:
     - `libtv_list_assets`: populates the **2-column selectable Reference Asset Picker** in PocketAgents Studio (with thumbnails & dimensions).
     - `libtv_read_project`: populates the **16:9 inline video/image Generated Media Gallery** in PocketAgents Studio.
   - Model discovery: `libtv_search_models`, `libtv_get_model` (always inspect live schema before generating).
   - Native media upload (images, MP4/MOV, MP3/WAV/M4A): ALWAYS use `libtv_upload_media(local_file=...)` — uploads directly to the target LibTV canvas as a reusable resource node (no browser or third-party host needed).
   - Creation & post-processing: `libtv_create_image`, `libtv_create_video`, `libtv_video_final` (draft → 1080p/4K), `libtv_video_hd` (Topazlabs / HuoShan super-resolution), `libtv_download_media`.
2. **Direct `libtv` CLI (`~/.libtv/libtv`) — Fallback for advanced canvas/group/script/storyboard operations** (see the bundled `libtv-cli` skill).

---

## 2. Pre-Flight Checks & Mandatory Confirmation Guardrail

1. Call `libtv_status` first if login or active canvas is unknown:
   - If `status === "cli_missing"`, report the official install command (`curl -fsSL https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.sh | bash` on macOS/Linux) and offer to run it after user confirmation.
   - If `status === "login_required"`, call `libtv_login(open_browser=true)` to automatically open the LibTV browser sign-in page on the host computer and persist credentials into `~/.libtv/credentials.json` permanently.
2. Before calling `libtv_create_image` or `libtv_create_video` with `run: true`:
   - Call `libtv_get_model(model=...)` to verify exact supported `resolution`, `ratio`, `duration`, `enableSound`, and `modeType`.
   - Note that LibTV CLI/MCP does not expose a live point-balance or pre-submit credit estimator; instead, clearly report the **target canvas, VIP plan, model, resolution, aspect ratio, duration, audio toggle, and bound reference nodes**.
   - **NEVER pass `run: true` on a paid image/video generation until the user explicitly confirms** (unless the user's current turn explicitly commands immediate execution, such as clicking "✅ 确认参数并生成" in PocketAgents Studio).
   - If the user wants to stage a node on the canvas without spending credits yet, call `libtv_create_video` / `libtv_create_image` with `run: false`.

---

## 3. Recommended Live Models (Verify via `libtv_search_models`)

- **Video**:
  - `Seedance 2.6 Flash` (`star-video2.6-flash`, 480p / 720p / 1080p, 4–30s, audio on/off) — fast iteration & 480p preview.
  - `Seedance 2.6` (`star-video2.6`, 720p / 1080p / 4k, 4–30s, audio on/off) — flagship cinematic 4K motion.
  - `Seedance 2.5（样片模式）` (`star-video2.5-draft`, 480p, 4–30s) — low-cost draft; upgrade approved drafts to `1080p` or `4k` via `libtv_video_final` using saved draft params.
  - `Seedance 2.5` (`star-video2.5`, 4–30s) — all-around multimodal reference + audio-video sync.
  - `Kling 4.5 Preview` (`kling-v4-5`) — anime / stylized SOTA (supports `draftToFinal` upgrade on 480p drafts).
- **Image**:
  - `Lib Image 2.6 Pro` (`lib-image-2.6-s`, 1K / 2K / 4K, quality `low`/`medium`/`high`/`xhigh`/`max`) — flagship image model.
  - `Lib Image 2.6 Fast` (`lib-image-2.6-a`) — rapid iteration.
  - `Seedream 5.5` (`doubao-seedream-5-5`), `Kling Image 4.0` (`kling-image-4.0`), `General Image 3` (`nebula-3`).

---

## 4. Reference Node Prompting & Compliance Rules

- When referencing uploaded or existing canvas nodes in `prompt`, pass their node keys/names in `reference_nodes` (wired via `--left`) and cite them explicitly in the prompt using `{{Node "<节点名或ID>"}}`.
- For Seedance family models, LibTV automatically runs compliance pre-checks on referenced images/videos/audio before submitting (image requirements: jpeg/png/webp/bmp/tiff/gif/heic, 300–6000px per side, aspect ratio 0.4–2.5, < 30MB).

---

## 5. Delivery, Upgrade & Download

1. `libtv_create_video(run=true)` and `libtv_video_final` block until terminal state and return direct media URLs + `project_url` (`https://www.liblib.tv/canvas?projectId=<uuid>`). Never abort early or resubmit a duplicate paid job while running.
2. Always share `project_url` and the returned media URLs so the user can inspect the canvas and play the 16:9 preview inside PocketAgents Studio.
3. Offer next steps cleanly:
   - Draft video → `libtv_video_final(node=..., resolution="1080p" | "4k")`
   - Upscale/sharpen → `libtv_video_hd(node=..., model="Topazlabs")`
   - Save locally → `libtv_download_media(node=..., watermark=false)` for VIP accounts (`watermark=true` for non-VIP).
