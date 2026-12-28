# pocketagents-plugin-libtv（LibTV Studio）

面向 **[PocketAgents](https://github.com/oscarka/pocketagents)** 的 **LibTV（哩布TV / liblib.tv）创作与媒体插件** —— 同时兼容 **Antigravity、Claude Code 与 OpenAI Codex**，零第三方依赖、与 PocketAgents 主仓彻底解耦。

> **分类**：🎨 创作与媒体 · **插件 ID**：`libtv` · **手机端名称**：`LibTV Studio`  
> [English README](./README.md)

---

## 核心特性

- **手机图片 / MP4 / 音频原生直传画布（告别隔离 Chrome）**：基于官方 `~/.libtv/libtv` CLI，一行直传参考图、MP4 参考视频与音频到目标画布生成可连线资源节点。
- **零改 PocketAgents 主仓，开箱点亮手机 Studio**：14 个精炼 MCP 工具 + 安装时只读环境体检（自动检测是否已装 `libtv` CLI 与是否已登录，支持一键在电脑弹出浏览器完成一次性授权并永久保存），手机端自动呈现 **2 列参考素材卡片、16:9 成片内联视频播放器、一键样片升 1080p/4K、Topaz 超分与无水印下载**。
- **一次登录多机共享，低上下文开销**：直接复用 `~/.libtv/credentials.json`，免 86 个远端工具塞爆上下文。
- **同步最新线上旗舰模型**：内置 `Seedance 2.6 Flash`、`Seedance 2.6 (4K)`、`Seedance 2.5 样片/正式版`、`Kling 4.5 Preview`、`Lib Image 2.6 Pro`、`Seedream 5.5` 等参数选型。

---

## 快速上手

1. **电脑端安装并登录一次官方 `libtv` CLI**：
   ```bash
   curl -fsSL https://liblibai-web-static.liblib.cloud/cli/latest/install-libtv-cli.sh | bash
   libtv login web --open
   ```
2. **手机端 PocketAgents 一键安装**：
   - 打开 **设置 → 扩展插件 → ➕ 从 GitHub 安装**，填入仓库地址，完成零信任安全预检后一键安装并同步到其他在线电脑。
3. **本地自测与校验**：
   ```bash
   npm test
   node scripts/cli.mjs doctor
   agy plugin validate .
   ```

## License

MIT
