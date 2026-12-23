<p align="center">
  <img src="./assets/icon.svg" width="64" height="64" alt="Spotify MCP icon" />
</p>

# Spotify MCP

Lightweight MCP server bridging AI agents (Antigravity, Codex, Cursor, Claude Desktop) directly to Spotify Desktop (currently powered by Spicetify internal APIs) — **no Spotify Developer App, no OAuth, and no public Web API rate-limit walls**.

## Architecture

```text
AI Agent (Antigravity / Codex / Cursor / Claude Desktop)
  ↕ MCP (stdio)
Local Bridge Server (Node.js ESM, 2 deps: @modelcontextprotocol/sdk + ws)
  ↕ ws://127.0.0.1:29487 (local random token + Origin allowlist)
Desktop Bridge Extension (extension/spicetify-mcp.js, single file, zero deps; Spicetify-backed)
  ↕
Spotify Desktop Internal APIs (Player, Queue, RootlistAPI, PlaylistAPI, PlaylistMixingAPI, EqualizerAPI, SettingsAPI, MetadataExtensions, GraphQL)
```

- **Zero-build & ultra-lightweight**: Plain Node.js ESM server + single-file zero-dependency desktop extension.
- **Zero-Invasion 24/7 Local Listening History (`get_listening_history`)**: Silently logs qualified plays & early skips inside Spotify Desktop (IndexedDB) even when no AI agent is open, lazily caches per-track genres & descriptors via internal `MetadataExtensions (TRACK_DESCRIPTOR)`, and mirrors into a client-agnostic JSON backup (`~/.spicetify-mcp/listening-history.json`, readable even offline) — returning compact deduplicated play counts (`24h / 3d / 7d / 14d / 30d / all`) and per-day genre/track profiles.
- **Living Radio & Native AI DJ Engine (v0.5)**: Combines Spotify's internal 50Hz 3-band waveforms (`lows`/`mids`/`highs`), downbeat grids, Camelot keys, `audio-analysis` pitch/timbre vectors, millisecond-synced lyrics, **acoustic vocal activity (`MetadataExtensions 218`)**, and **crowd-mined golden transition points (`247`)** with Spotify's native C++ dual-deck `PlaylistMixingAPI`, pluggable **AI DJ voiceover (`dj_voiceover`)** with smooth 50Hz S-curve ducking + in-Spotify **Stop** pill, **zero-dependency PNG 3-band waveform rendering** (`render_dj_waveform`), **Spinback & Vinyl Stop CDJ jogwheel FX**, **SingAlong vocal stems**, Private Session auditions, and a live 6-band EQ console.
- **Full Desktop Control & Zero-Rate-Limit Discovery**: Native internal recommendations (`track_radio`, `playlist`, `similar_tracks`, `similar_albums`, `artist_related`), GraphQL track credits / artist discography / album tracklists, user top content & listening history (plus light-reference `daylist` & `discover_weekly`), native AI `PromptedPlaylists`, full queue & in-place playlist reordering, local files, Spotify Connect multi-device switching, WASAPI Exclusive Mode audio outputs, and Spotify Jam.
- **Multi-agent ready**: Multiple MCP clients can run simultaneously; the first process owns `ws://127.0.0.1:<port>` and additional instances automatically relay over local `http://127.0.0.1:<port>/rpc`.
- **In-app status & port UI**: Click **Spotify MCP** in the Spotify profile menu to inspect live connection status, view `Connect IP` / `Port`, copy the WebSocket endpoint, or customize the port.
- **Self-healing GraphQL**: Automatically extracts all 17 current persisted query `sha256Hash` values directly from local Spotify `xpui/*.js` bundles at startup and syncs them across relay clients.

## Quick Start

### Option 1: One-command CLI install (recommended)

```bash
git clone https://github.com/Invis1ble-2/Spicetify-MCP.git
cd Spicetify-MCP
npm install
node cli.mjs install   # Installs spicetify-mcp.js (with local token) & runs spicetify apply
node cli.mjs doctor    # Checks setup & live Spotify Desktop connection
```

### Option 2: Spicetify Marketplace install

1. Install **Spicetify MCP** directly from the **Extensions** tab in Spicetify Marketplace.
2. Clone this repo and run `npm install` (no need to copy tokens — Marketplace connections are authenticated via Spotify Desktop's browser-enforced `Origin`).
3. Add the MCP server entry below to your AI client.

### MCP Client Config (Antigravity / Cursor / Claude Desktop)

```json
{
  "mcpServers": {
    "spicetify-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/Spicetify-MCP/server/index.mjs"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.spicetify-mcp]
command = "node"
args = ["/absolute/path/to/Spicetify-MCP/server/index.mjs"]
```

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

Three modular Agent Skills are included so any AI agent uses all 30 tools effectively instead of stopping at basic playback:

- **[`skills/spotify-mcp-skill/`](./skills/spotify-mcp-skill/SKILL.md)** *(Master Hub)* — Complete 30-tool map, concrete multi-tool scenarios, and routing guide into the specialist skills.
- **[`skills/spotify-discovery/`](./skills/spotify-discovery/SKILL.md)** — Deep crate-digging, producer/sample/label lineage research, web/browser digging across RYM / AOTY / Pitchfork / RA / Bandcamp / NTS / WhoSampled, long-term listening history profiling, and light-reference `daylist` / `Discover Weekly` discipline.
- **[`skills/spotify-dj/`](./skills/spotify-dj/SKILL.md)** — Living Radio programming, 3-tier adaptive transitions (natural fades, radio voiceover mood bridges, and Tuna club blends), energy waves, deliberate genre pivots, autonomous timer-driven endless radio loops, and substantive radio-host voiceover commentary.

Copy the folders under `skills/` into your agent's global skills directory to activate them across all conversations:
- **Antigravity**: `~/.agents/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}`
- **Codex**: `~/.codex/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}`

## CLI Commands

```bash
node cli.mjs install [--no-apply]   # Install extension & apply Spicetify
node cli.mjs uninstall [--no-apply] # Remove extension & apply Spicetify
node cli.mjs set-port <1024-65535>  # Change local bridge port
node cli.mjs set-tts --url <url> --voice <v> --model <m> [--key <k>]  # Configure pluggable OpenAI-compatible TTS endpoint
node cli.mjs doctor                 # Diagnose setup, TTS config & live Spotify connection
node cli.mjs config                 # Print MCP client JSON snippet
```

## Security

- Binds strictly to `127.0.0.1`.
- Enforces `Origin` allowlisting (`https://xpui.app.spotify.com` / `spotify:`) on WebSocket upgrades to block cross-site WebSocket hijacking (CSWSH) from any browser tab.
- Generates a per-machine random token in `~/.spicetify-mcp/config.json` (`0600`) that protects local `/rpc` and `/health` endpoints automatically across multi-agent instances.
- Installing via `node cli.mjs install` also injects the local token into the extension automatically; direct Marketplace installs connect seamlessly via Spotify's enforced `Origin`. Set `SPICETIFY_MCP_REQUIRE_TOKEN=1` to strictly require a token on WebSocket upgrades as well.
