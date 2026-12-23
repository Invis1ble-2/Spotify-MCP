<p align="center">
  <img src="./assets/icon.svg" width="64" height="64" alt="Spotify MCP icon" />
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

# Spotify MCP

Lightweight **standalone** MCP server bridging AI agents (Antigravity, Codex, Claude Code, DeepSeek Harness, Cursor, Claude Desktop) directly to official **Spotify Desktop** — **zero Spicetify dependency, no Spotify Developer App, no OAuth, and no public Web API rate-limit walls** (and coexists seamlessly if you already use Spicetify for themes).

## Let an AI Agent Install It for You

If you use an AI coding agent (**Antigravity, Codex, Claude Code, DeepSeek Harness, Cursor**, etc.), just paste this prompt to your agent:

```text
Please install and set up https://github.com/Invis1ble-2/Spotify-MCP for me following the "Let an AI Agent Install It for You" guide in its README — including both the MCP server and the Agent Skills.
```

### Instructions for the AI Agent

When helping a user install **Spotify MCP**, follow these 5 steps in order:

1. **Ask for a permanent install directory first (CRITICAL)**
   - **NEVER** clone or install into a temporary or ephemeral working folder (such as `scratch/`, `/tmp`, `%TEMP%`, `.gemini/brain/...`, or a throwaway agent sandbox). The MCP server config points directly to `<install-dir>/server/index.mjs`, so temporary directories will break after the session ends.
   - Ask the user where they want to keep `Spotify-MCP` permanently (e.g., `D:\Spotify-MCP`, `~/tools/Spotify-MCP`, or `~/.local/share/Spotify-MCP`) before cloning.

2. **Check & install machine prerequisites**
   - Verify that `git`, **Node.js `>= 20.0.0`**, `npm`, and official **Spotify Desktop** are installed on the machine.
   - If `Node.js >= 20` or `git` is missing or outdated, proactively install it for the user (using `winget` on Windows, `brew` on macOS, or `apt`/`dnf`/`nvm` on Linux) before continuing.

3. **Clone, install dependencies, patch Spotify Desktop & verify**
   - Clone into the user's chosen permanent directory and run the zero-Spicetify patcher:
     ```bash
     git clone https://github.com/Invis1ble-2/Spotify-MCP.git "<permanent-install-dir>"
     cd "<permanent-install-dir>"
     npm install
     node cli.mjs install
     ```
   - `node cli.mjs install` works out of the box on vanilla Spotify Desktop (**standalone mode**, zero Spicetify) and automatically detects & preserves existing Spicetify themes (**coexist mode**, zero Spicetify CLI calls).
   - Restart Spotify Desktop (or ask the user to restart it), then run:
     ```bash
     node cli.mjs doctor --deep
     ```
     Confirm that `Platform Discovery`, `Cosmos & Auth`, `GraphQL Coverage (17/17)`, `MetadataExtensions`, and `Spotify Services` all report `[PASS]`.

4. **Ask which agent harness(es) to wire into — and wire BOTH MCP + Skills**
   - Ask the user which AI agent frameworks/harnesses they want to connect (they can pick multiple): **Antigravity**, **Codex**, **Claude Code**, **DeepSeek Harness**, **Cursor**, **Claude Desktop**, or another custom harness.
   - For **every** harness the user chooses, deploy **both**:
     1. **MCP Server entry** pointing to `node "<permanent-install-dir>/server/index.mjs"`;
     2. **All 3 Agent Skills** (`skills/spotify-mcp-skill`, `skills/spotify-discovery`, `skills/spotify-dj`) copied into that harness's global skills directory — treat Skills as a first-class install step alongside MCP so the agent actually knows how to use all 31 tools.

   | Agent Harness | MCP Server Config Location / Command | Global Skills Directory (copy all 3 folders under `skills/`) |
   | :--- | :--- | :--- |
   | **Antigravity** | Antigravity MCP config (`mcp_config.json` → `mcpServers.spotify`) | `~/.agents/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` |
   | **Codex** | `~/.codex/config.toml` (`[mcp_servers.spotify]`) | `~/.codex/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` |
   | **Claude Code** | `claude mcp add spotify -- node "<dir>/server/index.mjs"` (or `~/.claude.json`) | `~/.claude/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` |
   | **Cursor** | `~/.cursor/mcp.json` (`mcpServers.spotify`) | `~/.cursor/skills/` (or workspace `.cursor/skills/`) |
   | **Claude Desktop** | `claude_desktop_config.json` (`mcpServers.spotify`) | N/A (MCP-only) |
   | **DeepSeek Harness / Other** | Check or ask the user for that harness's MCP config file and add `spotify` | Check or ask the user for that harness's global skills directory and copy all 3 folders there |

5. **Finish & remind**
   - Remind the user to reload MCP servers (or start a fresh session) in each configured harness so all **31 tools + 3 skills** activate cleanly.
   - Optionally let the user know they can plug in any OpenAI-compatible TTS endpoint later via `node cli.mjs set-tts --url ...` to unlock AI DJ voiceovers.

---

## Manual Quick Start

```bash
git clone https://github.com/Invis1ble-2/Spotify-MCP.git
cd Spotify-MCP
npm install
node cli.mjs install         # Direct 1-line xpui/index.html injection (standalone or coexist)
# Restart Spotify Desktop, then verify all 15 contracts live:
node cli.mjs doctor --deep
```

### MCP Client Config (Antigravity / Cursor / Claude Desktop)

```json
{
  "mcpServers": {
    "spotify": {
      "command": "node",
      "args": ["/absolute/path/to/Spotify-MCP/server/index.mjs"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.spotify]
command = "node"
args = ["/absolute/path/to/Spotify-MCP/server/index.mjs"]
```

## Architecture

```text
AI Agent (Antigravity / Codex / Claude Code / DeepSeek Harness / Cursor / Claude Desktop)
  ↕ MCP (stdio)
Local Bridge Server (Node.js ESM, 2 deps: @modelcontextprotocol/sdk + ws)
  ↕ ws://127.0.0.1:29487 (local random token + Origin allowlist)
Standalone Desktop Bridge (extension/spotify-mcp-bridge.js, single file, zero deps)
  ↕ 1-line <script> tag in Apps/xpui/index.html (0 bytes modified in Spotify JS bundles)
Spotify Desktop Internal APIs (React Fiber PlatformContext + Rspack runtime discovery:
  PlayerAPI, PlaybackAPI, PlaylistAPI, RootlistAPI, PlaylistMixingAPI, EqualizerAPI,
  SingAlongAPI, SettingsAPI, MetadataExtensions, Platform.GraphQLLoader)
```

- **Zero-Spicetify & zero-regex patching (v0.6)**: Pure-Node ZIP extractor backs up `Apps/xpui.spa`, unpacks `Apps/xpui/`, and inserts **one single marked `<script>` line** into `index.html` — touching zero bytes of Spotify's JS bundles or V8 snapshot. Discovers Spotify's `Platform` (100+ internal services), `Cosmos`, `GraphQLLoader`, and `MetadataExtensions` enums natively via React Fiber + Rspack introspection. If Spicetify is already installed for themes, `install` automatically runs in **coexist mode** without invoking `spicetify`.
- **Self-healing across Spotify updates**:
  1. **Startup auto-heal**: detects when a Spotify auto-update overwrites `xpui.spa` / `index.html` and re-injects automatically (`node cli.mjs repair` for manual recovery).
  2. **Dynamic `bundle-scanner` + compat cache**: scans `Apps/xpui/*.js` for all 17 persisted GraphQL hashes (with V2 alias fallback) and merges live V8-snapshot-discovered hashes + `MetadataExtensions` enum IDs into `~/.spicetify-mcp/compat-cache.json`.
  3. **Thin runtime adapter fallback ladders**: `react_fiber` → `rspack_context`, `Platform.GraphQLLoader` → direct Pathfinder v2 `fetch`, `PlaybackService.duck` → 50Hz S-curve ducking.
  4. **Live contract audit (`node cli.mjs doctor --deep`)**: 2-second read-only probe verifying Platform discovery, Cosmos/Auth, 17/17 GraphQL queries, 9/9 `MetadataExtensions` enums, 15 core/DJ services, and live smoke fetches.
- **Zero-Invasion 24/7 Local Listening History (`get_listening_history`)**: Silently logs qualified plays & early skips inside Spotify Desktop (IndexedDB) even when no AI agent is open, lazily caches per-track genres & descriptors via internal `MetadataExtensions (TRACK_DESCRIPTOR)`, and mirrors into a client-agnostic JSON backup (`~/.spicetify-mcp/listening-history.json`, readable even offline) — returning compact deduplicated play counts (`24h / 3d / 7d / 14d / 30d / all`) and per-day genre/track profiles.
- **Living Radio & Native AI DJ Engine**: Combines Spotify's internal 50Hz 3-band waveforms (`lows`/`mids`/`highs`), downbeat grids, Camelot keys, `audio-analysis` pitch/timbre vectors, millisecond-synced lyrics, **acoustic vocal activity (`VOCAL_ACTIVITY`)**, and **crowd-mined golden transition points (`COMMON_TRANSITION_POINT`)** with Spotify's native C++ dual-deck `PlaylistMixingAPI`, pluggable **AI DJ voiceover (`dj_voiceover`)** with smooth 50Hz S-curve ducking + in-Spotify **Stop** pill, **zero-dependency PNG 3-band waveform rendering** (`render_dj_waveform`), **Spinback & Vinyl Stop CDJ jogwheel FX**, **SingAlong vocal stems**, Private Session auditions, and a live 6-band EQ console.
- **Full Desktop Control & Zero-Rate-Limit Discovery**: Native internal recommendations (`track_radio`, `playlist`, `similar_tracks`, `similar_albums`, `artist_related`), GraphQL track credits / artist discography / album tracklists, user top content & listening history (plus light-reference `daylist` & `discover_weekly`), native AI `PromptedPlaylists`, full queue & in-place playlist reordering, local files, Spotify Connect multi-device switching, WASAPI Exclusive Mode audio outputs, and Spotify Jam.
- **Multi-agent ready**: Multiple MCP clients can run simultaneously; the first process owns `ws://127.0.0.1:<port>` and additional instances automatically relay over local `http://127.0.0.1:<port>/rpc`.
- **Zero-dependency in-app UI**: Pure-DOM status modal (showing Standalone/Coexist runtime strategy, `Connect IP` / `Port`, copy endpoint, reconnect) accessible via the unobtrusive topbar status button (standalone), Spotify profile menu (coexist), or `Ctrl+Shift+M` anywhere.

## Available Tools (31) + Resource (1)

- **Read (5)**: `get_now_playing`, `get_queue`, `list_playlists_tree` (preserves folders), `get_playlist_tracks` (supports `"liked"`), `search` (`track` / `artist` / `album` / `playlist` / `all`), Resource `spotify://now-playing`
- **Playback & UI Control (4)**: `playback_control` (`play`, `pause`, `toggle_play`, `next`, `previous`, `seek`, `set_volume`, `set_mute`, `set_shuffle`, `set_repeat`, `toggle_like`, `set_sleep_timer`, `set_speed`), `play_uri`, `add_to_queue`, `navigate_to`
- **Playlist, Queue & Library Management (6)**:
  - `create_playlist`, `add_tracks_to_playlist`, `remove_tracks_from_playlist` (supports `dryRun` preview and exact `uid` or URI lookup)
  - `manage_queue` — `play_next` (insert right after current track), `insert`, `remove`, `reorder`, `clear`.
  - `edit_playlist` — In-place `reorder` (partial move or full `orderedUids` BPM/Camelot sort without recreating the playlist), `update_details` (rename/description), `pin`/`unpin`, and `create_folder`/`rename_folder`/`move_to_folder`.
  - `manage_library` — `list` saved albums/artists/playlists or imported `local_files`, `save`/`remove`/`contains`, and `follow`/`unfollow`/`is_following`.
- **Discovery, Knowledge Graph & Long-Term Taste (6)**:
  - `get_listening_history` — Zero-invasion 24/7 local listening history (Spotify IndexedDB + client-agnostic backup at `~/.spicetify-mcp/listening-history.json`, works offline): deduplicated track & artist play counts + early-skip signals over `24h / 3d / 7d / 14d / 30d / all`, plus per-day genre/style and track breakdowns.
  - `manage_mix_history` — Lightweight cross-session AI DJ mix history (`~/.spicetify-mcp/mix-history.json`, works offline): tracks mix themes, `in_progress` → permanently locked `completed` status with `sessionToken` multi-agent protection, automatic track/artist/genre extraction from `playlistUri`/`trackUris`/listening history, and zero-maintenance **3-hour idle auto-completion** when no new tracks are added.
  - `get_recommendations` — Zero-rate-limit `track_radio`, `similar_tracks`, `similar_albums`, `playlist` recommendations, and `artist_related`.
  - `get_music_info` — Deep GraphQL metadata for `track` (playcount + songwriter/producer/mixer credits), `artist` (stats, top tracks, albums/singles, related artists, optional full discography), and `album` (complete tracklist, label, release date).
  - `get_user_taste` — `top_content` (short/medium/long-term Top Artists & Tracks), `recent_history`, `whats_new` (Release Radar), `friend_activity`, plus light-reference `daylist` (live time-of-day title + mood tags) and `discover_weekly`.
  - `prompted_playlist` — Spotify's native AI `PromptedPlaylistsAPI` (`suggestions`, `create`, `edit`, `refresh`).
- **Multi-Device, Audio Hardware & Jam (1)**:
  - `manage_devices_and_jam` — Spotify Connect (`list_devices`, `transfer_playback`, `pull_to_local`), Windows/local audio outputs & WASAPI Exclusive Mode (`list_audio_outputs`, `set_audio_output`, `set_exclusive_mode`), and Spotify Jam (`jam_status`, `jam_create`, `jam_invite_link`, `jam_leave`, `jam_end`).
- **AI DJ Engine (9)**:
  - `get_track_dj_brief` — Compact (<2 KB) DJ brief: BPM, Camelot key, compatible keys, 3-band waveform energy per section, acoustic vocal activity (`218`), crowd-mined golden transition points (`247`), golden cue points, and bar-aligned synced lyrics.
  - `analyze_dj_transition` — Deep dual-track transition planner: Camelot & BPM/half-double-time compatibility, Spotify native beatmatch candidates, local DSP Top-N same-instrument/same-chord anchors (`pitches` + `timbre`), same-groove/drum-break switches, vocal-free mix zones, shared-word Wordplay hooks, and synced lyrics.
  - `render_dj_waveform` — Zero-dependency PNG renderer for Spotify's 50Hz 3-band RGB waveform (blue=lows/kick, orange=mids/vocals, white=highs), beat/downbeat grids, green synced-lyric / teal acoustic vocal (`218`) strips, overlaid Cyan Volume / Gold EQ-Low / Pink Filter curves, and Drum-Hole / Vocal-Clash / `<500ms` pre-roll diagnostics returned natively as MCP `image/png`.
  - `preview_dj_transition` — Live dual-deck audition through Spotify's native C++ mixing engine (`play` / `stop` / `status`), supporting local beatgrid-accurate duration & `speedB`, custom beat-snapped cue points, 22 presets, real `HalvingEnd` loops, **CDJ `jogwheelStyle` (`Spinback1Beat/2Beat/4Beat`, `VinylStop1BeatEarly/Mid/End`, `VinylStop4Beat`)**, zero-hole curve templates, and point-by-point `customCurves` overrides.
  - `set_playlist_mix` — Enable/disable Mixed Playlist mode (`enable` / `disable`) and write, inspect, or jump-play custom per-pair DJ transitions (`set_transition` / `get_transition` / `play_transition`) with full `jogwheelStyle`, `curveTemplate`, and `customCurves` support.
  - `dj_live_switch` — Immediate cue-point drop & switch right now via high-FPS volume curve (`scurve`/`linear`/`exp`) + optional real-time 6-band EQ sweep (`bass_cut` / `low_pass` / `high_pass`), native `crossfade` mode, or synchronized **AI DJ voiceover handoff** (`before_switch` / `during_switch` / `after_switch`).
  - `dj_voiceover` — Pluggable AI DJ voiceover engine with **smooth 50Hz S-curve music ducking** (probing `PlaybackService.duck` when available and automatically falling back on Desktop builds where it is stubbed to `NOT_AVAILABLE`), optional **SingAlong vocal-stem attenuation** & mid-EQ vocal pocket, raw native Web Audio playback (with optional `warm` / `broadcast` FX), an automatic runaway-loop duration gate, an in-Spotify 1-click **Stop** pill, and a millisecond **interlude / upcoming-track scheduler** (`synthesize` / `speak` / `schedule` / `stop` / `cancel` / `status` / `duck`). Bring Your Own TTS via any OpenAI-compatible `POST /v1/audio/speech` endpoint (OpenAI, ElevenLabs, MiniMax, Fish Audio, local Qwen3-TTS / Pocket TTS, etc.), pre-rendered `audioPath`/`audioBase64`, or zero-config browser `speechSynthesis`.
  - `dj_audio_console` — Read/write global Crossfade (`0–12000ms`), Automix, Gapless, **SingAlong real-time vocal stem attenuation** (`singAlongEnabled`, `vocalVolume`), **Private Session** (`privateSession`), audio quality / normalization / autoplay, live codec/bitrate/loudness telemetry, and real-time 6-band Equalizer (`60Hz–15kHz`) with timed smooth EQ sweeps.
  - `batch_analyze_playlist_dj` — Fast BPM, Camelot key, mixability, and adjacent flow-score scan across an entire playlist (or `"liked"`).

## Agent Skill Suite (`skills/`)

Three modular Agent Skills are included so any AI agent uses all 31 tools effectively instead of stopping at basic playback:

- **[`skills/spotify-mcp-skill/`](./skills/spotify-mcp-skill/SKILL.md)** *(Master Hub)* — Complete 31-tool map, concrete multi-tool scenarios, and routing guide into the specialist skills.
- **[`skills/spotify-discovery/`](./skills/spotify-discovery/SKILL.md)** — Deep crate-digging, producer/sample/label lineage research, web/browser digging across RYM / AOTY / Pitchfork / RA / Bandcamp / NTS / WhoSampled, long-term listening history profiling, and light-reference `daylist` / `Discover Weekly` discipline.
- **[`skills/spotify-dj/`](./skills/spotify-dj/SKILL.md)** — Living Radio programming, 3-tier adaptive transitions (natural fades, radio voiceover mood bridges, and Tuna club blends), energy waves, deliberate genre pivots, autonomous timer-driven endless radio loops, substantive radio-host voiceover commentary, and zero-maintenance mix history logging.

Copy the folders under `skills/` into your agent's global skills directory to activate them across all conversations:
- **Antigravity**: `~/.agents/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}`
- **Codex**: `~/.codex/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}`
- **Claude Code**: `~/.claude/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}`
- **DeepSeek Harness / Other**: copy all 3 folders into that harness's skills directory.

## CLI Commands

```bash
node cli.mjs install [--force]      # Patch Spotify Desktop xpui/index.html directly (zero Spicetify required)
node cli.mjs uninstall              # Restore factory xpui.spa (standalone) or cleanly remove injection (coexist)
node cli.mjs repair [--force]       # Re-apply injection after a Spotify Desktop auto-update
node cli.mjs doctor [--deep]        # Check patch status, bundle hashes, TTS config & live 15-point contract audit
node cli.mjs set-port <1024-65535>  # Change local bridge port
node cli.mjs set-tts --url <url> --voice <v> --model <m> [--key <k>]  # Configure pluggable OpenAI-compatible TTS endpoint
node cli.mjs config                 # Print MCP client JSON snippet
```

## Security

- Binds strictly to `127.0.0.1`.
- Enforces `Origin` allowlisting (`https://xpui.app.spotify.com` / `spotify:`) on WebSocket upgrades to block cross-site WebSocket hijacking (CSWSH) from any browser tab.
- Generates a per-machine random token in `~/.spicetify-mcp/config.json` (`0600`) that protects local `/rpc` and `/health` endpoints automatically across multi-agent instances.
- Installing via `node cli.mjs install` injects the local token directly into `Apps/xpui/spotify-mcp-bridge.js`. Set `SPICETIFY_MCP_REQUIRE_TOKEN=1` to strictly require a token on WebSocket upgrades as well.
