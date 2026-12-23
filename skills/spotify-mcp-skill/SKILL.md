---
name: spotify-mcp-skill
description: >-
  Master hub skill for Spotify MCP (31 tools bridging AI agents to Spotify Desktop).
  Load this whenever starting a Spotify task to see the full 31-tool map, pick the right
  discovery/history/metadata/audio tools instead of stopping at basic playback, and route
  into the specialist skills (spotify-discovery for crate-digging & web research,
  spotify-dj for living radio sets, adaptive mixing & AI DJ voiceovers).
---

# Spotify MCP — Master Skill Hub

**Spotify MCP** gives AI agents direct, zero-rate-limit control over official Spotify Desktop via a **standalone zero-Spicetify bridge** (native React Fiber + Rspack runtime discovery, startup update self-healing, `node cli.mjs doctor --deep` contract probe, and client-agnostic local listening & mix history backups under `~/.spicetify-mcp/`).

Most agents underuse this plugin by stopping at `play_uri`, `search`, and `set_playlist_mix`. Use this hub to unlock the **entire 31-tool surface** and load the right specialist skill for the job.

---

## 1. Specialist Skill Routing

| User Intent | Specialist Skill to Load |
| :--- | :--- |
| Digging for new music, breaking out of Spotify's echo chamber, profiling user taste from 24h–30d history, tracing producers/samples/labels, or browsing RYM / AOTY / Pitchfork / RA / NTS / WhoSampled | **`spotify-discovery`** (`skills/spotify-discovery/SKILL.md`) |
| Building a listening session or Mixed Playlist, choosing natural fades vs club blends, running an endless timer-driven autonomous radio loop, or delivering substantive AI DJ voiceovers | **`spotify-dj`** (`skills/spotify-dj/SKILL.md`) |
| Authoring custom 7-channel Tuna Volume/EQ/Filter/FX curves for club-style blends | **`spotify-dj/references/mixing-cookbook.md`** |

> For full "be my radio DJ / make me a great session" requests, combine **both**: use **`spotify-discovery`** to profile taste + dig fresh & deep cuts with real music backstories, then use **`spotify-dj`** to sequence the wave, pace transitions naturally, host voiceovers, and keep cooking on a timer.

---

## 2. Complete 31-Tool Atlas (Don't Ignore the High-Leverage Tools!)

### A. Long-Term Local History, Mix Memory & Taste Intelligence (3)
- **`get_listening_history`** *(High-value — call early!)*: Zero-invasion 24/7 local recorder persisted in Spotify IndexedDB and mirrored to `~/.spicetify-mcp/listening-history.json` (even readable offline). Returns deduplicated track/artist play counts + early-skip signals across `24h / 3d / 7d / 14d / 30d / all` (`view="summary"`), per-day totals/styles/tracks (`view="daily"`), or `"both"`.
- **`manage_mix_history`** *(Cross-session DJ show memory!)*: Lightweight local log of curated DJ/radio mixes (`~/.spicetify-mcp/mix-history.json`, works offline). Automatically extracts tracks, artists, and native genres from `playlistUri`/`trackUris`/listening history; protects active `in_progress` mixes via `sessionToken`, permanently locks `completed` mixes, and **auto-seals after 3 hours of no new tracks added** with zero maintenance.
- **`get_user_taste`**: Spotify's own feeds — `top_content` (`short_term` / `medium_term` / `long_term`), `recent_history` (~50 recent), `whats_new` (Release Radar), `friend_activity`, plus **light-reference** `daylist` (live time-of-day title + mood tags) and `discover_weekly` (obscure weekly spice).

### B. Zero-Rate-Limit Discovery & Deep Music Knowledge (4)
- **`get_recommendations`**: 5 internal recommendation engines (`track_radio`, `similar_tracks`, `similar_albums`, `playlist`, `artist_related`).
- **`get_music_info`**: Deep GraphQL metadata — `track` (**songwriter / producer / mixer credits** + playcount), `artist` (stats, top tracks, albums, singles, related artists, optional full discography), `album` (complete tracklist, label, release date).
- **`prompted_playlist`**: Spotify's native AI Prompted Playlists (`suggestions`, `create`, `edit`, `refresh`).
- **`search`**: Fast GraphQL search for `track`, `artist`, `album`, `playlist` (use this to resolve web/RYM/Pitchfork finds into playable Spotify URIs).

### C. Playback, Queue & Navigation (7)
- `get_now_playing`, `playback_control`, `play_uri`, `get_queue`, `add_to_queue`, `manage_queue` (`play_next`, `insert`, `remove`, `reorder`, `clear`), `navigate_to`.

### D. Playlists & Library (7)
- `list_playlists_tree`, `get_playlist_tracks` (supports `"liked"`), `create_playlist`, `add_tracks_to_playlist`, `remove_tracks_from_playlist`, `edit_playlist` (rename, description, cover, in-place `reorder`), `manage_library` (saved albums/artists/playlists + imported `local_files`, save/follow checks).

### E. Multi-Device, Audio Hardware & Jam (2)
- **`manage_devices_and_jam`**: Connect device switching (`list_devices`, `transfer_playback`, `pull_to_local`), Windows audio output routing + **WASAPI Exclusive Mode** (`list_audio_outputs`, `set_audio_output`, `set_exclusive_mode`), and Spotify Jam.
- **`dj_audio_console`**: Global Crossfade, Automix, Gapless, **SingAlong real-time vocal stem attenuation**, **Private Session** (keep test plays out of Wrapped), codec/loudness telemetry, and live 6-band EQ (`60Hz–15kHz`).

### F. AI DJ Engine & Voiceover (8)
- `get_track_dj_brief` (BPM, Camelot key, 3-band energy sections, vocal-free zones, crowd transition points, synced lyrics), `analyze_dj_transition`, `render_dj_waveform` (3-band PNG visual QA), `preview_dj_transition`, `set_playlist_mix`, `batch_analyze_playlist_dj`, `dj_live_switch` (with optional synchronized voiceover), `dj_voiceover` (`synthesize` → verify → `speak` / `schedule` / `stop` / `cancel` / `status` / `duck`).

---

## 3. Concrete Multi-Tool Scenarios (How Great Agents Combine Tools)

### Scenario 1: Instant User Onboarding ("Understand my taste & queue something right for tonight")
1. Call `get_listening_history(window="14d", view="both")` → immediately learn real recent obsessions, daily genre shifts, early-skip dislikes, and which songs have already been hammered too much recently.
2. Optionally peek at `get_user_taste(mode="daylist", limit=5)` strictly for its live `title` + `moodTags` vibe check (do not dump its repetitive tracklist).
3. Load **`spotify-discovery`** to dig fresh/deep tracks (combining web research + `get_recommendations(similar_albums)` + `get_music_info` credits), then load **`spotify-dj`** to queue a 12–18 track wave with natural pacing.

### Scenario 2: Producer & Sample Lineage Deep Dive ("I love the drums/production on this track — dig deeper")
1. Call `get_now_playing` → `get_music_info(type="track", uri=...)` to extract exact **producer / writer / mixer credits** and **album / label**.
2. Pair with web search (WhoSampled, RYM, Discogs, Pitchfork) to trace samples, labelmates, and side projects.
3. Cross-check via `get_recommendations(mode="similar_albums", ...)` and `search` to assemble a cohesive producer-lineage set — and feed those real production stories directly into `dj_voiceover` commentary!

### Scenario 3: Endless Autonomous Radio While Working / Gaming / Unwinding
1. Load **`spotify-dj`** + **`spotify-discovery`**.
2. Cook **Act 1** (10–14 tracks, ~35–45 min) tailored to the user's current activity, using natural full-track fades for emotional/lyrical songs and seamless blends only where groove runs shine.
3. Set a timer (`schedule`) to wake up ~5 minutes before Act 1 ends; on wakeup, read `get_listening_history(window="24h")` to see what the user skipped or loved, pivot vibe organically, cook **Act 2**, and keep the station alive.
