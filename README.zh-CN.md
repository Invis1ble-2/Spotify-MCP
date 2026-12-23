<p align="center">
  <img src="./assets/icon.svg" width="64" height="64" alt="Spotify MCP icon" />
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

# Spotify MCP

轻量级**完全独立**的 Spotify 桌面端 MCP 服务器，将 AI Agent（Antigravity、Codex、Claude Code、DeepSeek Harness、Cursor、Claude Desktop 等）直接连接到官方 **Spotify Desktop** —— **零 Spicetify 依赖、无需 Spotify 开发者应用、无需 OAuth、不受公开 Web API 限流限制**（如果本机已经装了 Spicetify 用主题，也会自动检测并零冲突共存）。

## 让 Agent 帮你安装

如果你正在使用 AI Agent（**Antigravity、Codex、Claude Code、DeepSeek Harness、Cursor** 等），直接把下面这句话发给你的 Agent 即可。Agent 会自动读取 [AGENT_INSTALL.md](./AGENT_INSTALL.md)，先向你确认固定存放目录、检查并补齐 Node/Git 等依赖、注入 Spotify Desktop 并跑 `doctor --deep` 验证，再把 **MCP 服务 + 3 个配套 Skill** 一起接入你选用的 Agent 框架中：

```text
请按照 https://github.com/Invis1ble-2/Spotify-MCP 仓库中 AGENT_INSTALL.md 的安装步骤，帮我完整安装 Spotify MCP，并把 MCP 服务和配套的 Agent Skills 一起接入我使用的 Agent 框架里。
```

---

## 手动快速开始

```bash
git clone https://github.com/Invis1ble-2/Spotify-MCP.git
cd Spotify-MCP
npm install
node cli.mjs install         # 直接向 xpui/index.html 注入 1 行脚本（自动识别独立 / 共存模式）
# 重启 Spotify Desktop 后运行深度契约体检：
node cli.mjs doctor --deep
```

### MCP 客户端配置示例（Antigravity / Cursor / Claude Desktop）

```json
{
  "mcpServers": {
    "spotify": {
      "command": "node",
      "args": ["/你的固定路径/Spotify-MCP/server/index.mjs"]
    }
  }
}
```

### Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.spotify]
command = "node"
args = ["/你的固定路径/Spotify-MCP/server/index.mjs"]
```

## 系统架构

```text
AI Agent（Antigravity / Codex / Claude Code / DeepSeek Harness / Cursor / Claude Desktop）
  ↕ MCP (stdio)
本地桥接服务（Node.js ESM，仅 2 个依赖：@modelcontextprotocol/sdk + ws）
  ↕ ws://127.0.0.1:29487（本机随机 Token + Origin 白名单）
独立桌面桥接脚本（extension/spotify-mcp-bridge.js，单文件零依赖）
  ↕ Apps/xpui/index.html 末尾 1 行 <script> 标签（不改 Spotify JS 包一个字节）
Spotify Desktop 内部 API（原生 React Fiber PlatformContext + Rspack 运行时自省：
  PlayerAPI、PlaybackAPI、PlaylistAPI、RootlistAPI、PlaylistMixingAPI、EqualizerAPI、
  SingAlongAPI、SettingsAPI、MetadataExtensions、Platform.GraphQLLoader）
```

- **零 Spicetify、零正则补丁（v0.6）**：纯 Node 零依赖 ZIP 解包器备份 `Apps/xpui.spa`、解包 `Apps/xpui/`，仅在 `index.html` 末尾插入 1 行带标记的 `<script>`，完全不改 Spotify JS 包与 V8 快照。通过 React Fiber 与 Rspack 自省原生抓取 Spotify `Platform`（100+ 内部服务）、`Cosmos`、`GraphQLLoader` 与 `MetadataExtensions` 枚举。如果本机已安装 Spicetify 主题，则自动以**共存模式**接入且零冲突。
- **抗 Spotify 客户端更新的四道自愈防线**：
  1. **启动自动自愈**：每次 MCP 启动自动检测 Spotify 自动更新是否覆盖了 `xpui.spa` / `index.html`，发现变动立即重注（也可手动 `node cli.mjs repair`）。
  2. **动态 `bundle-scanner` + 兼容缓存**：自动扫描 `Apps/xpui/*.js` 提取全部 17 个 GraphQL 持久化哈希（含 `V2` 别名回退），并把浏览器端从 V8 快照自省拿到的哈希与 `MetadataExtensions` 枚举持久化至 `~/.spicetify-mcp/compat-cache.json`。
  3. **薄适配层降级梯队**：`react_fiber` → `rspack_context`、`Platform.GraphQLLoader` → 直连 Pathfinder v2 `fetch`、`PlaybackService.duck` → 50Hz S 曲线音量避让。
  4. **实时契约体检（`node cli.mjs doctor --deep`）**：2 秒只读探针，逐项实测 Platform 发现策略、Cosmos/Auth、17/17 GraphQL、9/9 `MetadataExtensions` 枚举、15 项核心/DJ 服务及真实拉取烟测。
- **零侵入 24/7 本地听歌历史（`get_listening_history`）**：哪怕没开任何 Agent，也会在 Spotify 本地静默记录有效播放与早跳信号（IndexedDB），通过内部 `MetadataExtensions (TRACK_DESCRIPTOR)` 补全每首歌的曲风与氛围标签，并双写到解耦的本地 JSON 备份（`~/.spicetify-mcp/listening-history.json`，离线可读），支持 `24h / 3d / 7d / 14d / 30d / all` 去重汇总与按天曲风/歌单画像。
- **活电台与原生 AI DJ 引擎**：融合 Spotify 内部 50Hz 三频波形（`lows`/`mids`/`highs`）、节拍网格、Camelot 调性、`audio-analysis` 音色/和声向量、毫秒级同步歌词、**声学人声活跃区间（`VOCAL_ACTIVITY`）**、**全网黄金切歌点（`COMMON_TRANSITION_POINT`）**、Spotify 原生 C++ 双碟 `PlaylistMixingAPI`、可插拔 **AI DJ 语音播报（`dj_voiceover`）**（50Hz S 曲线音乐避让 + Spotify 内一键红色 **Stop** 胶囊）、**零依赖 PNG 三频波形渲染（`render_dj_waveform`）**、**CDJ 搓碟/黑胶急停特效**、**SingAlong 人声消音**、私密试听与实时 6 段 EQ 控制台。
- **多 Agent 并发就绪**：同时开多个 Agent 客户端时，首个进程持有 `ws://127.0.0.1:<port>`，其余实例自动以本地 `/rpc` 中继共享同一条 Spotify 连接。
- **零依赖客户端内状态 UI**：纯 DOM 状态设置弹窗（实时显示 Standalone/Coexist 模式、发现策略、端口设置与一键重连），支持独立模式顶栏状态小图标、共存模式头像菜单以及全局快捷键 `Ctrl+Shift+M`。

## 全部工具一览（31 个工具 + 1 个 Resource）

- **基础读取（5）**：`get_now_playing`、`get_queue`、`list_playlists_tree`（完整保留歌单文件夹树）、`get_playlist_tracks`（支持 `"liked"`）、`search`（`track` / `artist` / `album` / `playlist` / `all`），以及资源 `spotify://now-playing`。
- **播放与界面控制（4）**：`playback_control`（播放/暂停/切歌/跳转/音量/静音/随机/循环/红心/定时关闭/倍速）、`play_uri`、`add_to_queue`、`navigate_to`。
- **歌单、队列与曲库管理（6）**：`create_playlist`、`add_tracks_to_playlist`、`remove_tracks_from_playlist`（支持 `dryRun` 预览）、`manage_queue`（下一首插队/定点插入/删除/重排/清空）、`edit_playlist`（原地重排歌单、改名/简介、置顶、文件夹管理）、`manage_library`（收藏专辑/艺人/歌单及本地导入文件管理）。
- **零限流深度发现、听歌画像与 Mix 档案（6）**：
  - `get_listening_history` — 24/7 本地听歌历史（去重次数 + 早跳信号 + 按天曲风与曲目明细，离线可读）。
  - `manage_mix_history` — 跨会话轻量化 AI DJ Mix 历史（`~/.spicetify-mcp/mix-history.json`，自动抓取曲目/艺人/曲风、`sessionToken` 防并发篡改、完成后永久锁定、空闲 3 小时无新加歌自动封存）。
  - `get_recommendations` — 5 种内部零限流推荐引擎（`track_radio`、`similar_tracks`、`similar_albums`、`playlist`、`artist_related`）。
  - `get_music_info` — 深度 GraphQL 元数据：单曲播放量与词曲/制作人/混音师名单、艺人完整作品集、专辑完整曲目与厂牌信息。
  - `get_user_taste` — `top_content`、`recent_history`、`whats_new`（每周新歌雷达）、`friend_activity`，以及轻参考用的 `daylist` 与 `discover_weekly`。
  - `prompted_playlist` — Spotify 原生 AI 提示词歌单。
- **多设备、音频硬件与 Jam（1）**：`manage_devices_and_jam`（Spotify Connect 切设备、Windows 音频输出设备与 WASAPI 独占模式切换、Spotify Jam 房控）。
- **AI DJ 混音与电台播报引擎（9）**：`get_track_dj_brief`、`analyze_dj_transition`、`render_dj_waveform`、`preview_dj_transition`、`set_playlist_mix`、`dj_live_switch`、`dj_voiceover`、`dj_audio_console`、`batch_analyze_playlist_dj`。

## 配套 Agent Skill 套件（`skills/`）

仓库自带 3 个模块化 Skill，让 Agent 真正用好全部 31 个工具，而不仅停留在基础切歌：

- **[`skills/spotify-mcp-skill/`](./skills/spotify-mcp-skill/SKILL.md)**（总控入口）—— 31 个工具全景地图、典型多工具协作场景与专家 Skill 路由指南。
- **[`skills/spotify-discovery/`](./skills/spotify-discovery/SKILL.md)** —— 深度挖歌与品味画像：打破 Spotify 推荐茧房、结合 RYM / AOTY / Pitchfork / RA / Bandcamp / NTS / WhoSampled / 豆瓣联网掘金、追踪制作人/采样/厂牌脉络、基于长期听歌历史做软去重与 `daylist`/`Discover Weekly` 轻参考规范。
- **[`skills/spotify-dj/`](./skills/spotify-dj/SKILL.md)** —— 活电台与自适应混音：3 级过渡策略（自然淡入淡出 / 电台语音情绪桥接 / Tuna 无缝混音）、能量起伏与跨风格转折、基于定时器的无限续航电台循环、有信息量的 DJ 主持口播与零维护 Mix 历史记录。

## 常用 CLI 命令

```bash
node cli.mjs install [--force]      # 直接注入 Spotify Desktop（无需 Spicetify，自动识别独立/共存模式）
node cli.mjs uninstall              # 还原原版 xpui.spa（独立模式）或精准移除注入标记（共存模式）
node cli.mjs repair [--force]       # Spotify 客户端自动更新后一键重注修复
node cli.mjs doctor [--deep]        # 检查注入状态、Bundle 哈希、TTS 配置与 15 项实时契约体检
node cli.mjs set-port <1024-65535>  # 修改本地桥接端口
node cli.mjs set-tts --url <url> --voice <v> --model <m> [--key <k>]  # 配置可插拔 OpenAI 兼容 TTS 接口
node cli.mjs config                 # 输出 MCP 客户端配置 JSON 片段
```

## 安全设计

- 严格只监听本机回环地址 `127.0.0.1`。
- WebSocket 握手强制校验 `Origin` 白名单（`https://xpui.app.spotify.com` / `spotify:`），防止任意网页跨站劫持本地 WebSocket（CSWSH）。
- 自动在 `~/.spicetify-mcp/config.json`（权限 `0600`）生成每台机器独立的随机 Token，保护本地 `/rpc` 与 `/health` 并发中继，并在 `node cli.mjs install` 时自动写入桥接脚本（设置 `SPICETIFY_MCP_REQUIRE_TOKEN=1` 可强制校验 WS Token）。
