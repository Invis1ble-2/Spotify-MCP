---
name: spotify-dj
description: >-
  Living Radio, adaptive mixing, autonomous endless DJ sets, and substantive AI DJ voiceover
  commentary skill for Spotify MCP. Use whenever programming listening sessions, mixing Spotify
  tracks (from natural full-track fades to beatmatched club blends), setting up continuous
  timer-driven radio loops, or delivering radio-host voiceover commentary across switches and
  instrumental interludes. Pair with spotify-discovery when digging for tracks.
---

# Spotify AI DJ & Living Radio Workflow (`spotify-mcp`)

Program expressive, human-feeling listening sessions, autonomous radio streams, and — when the music calls for it — club-grade dual-deck blends inside Spotify Desktop.

- Need to **dig fresh releases, obscure classics, producer lineages, or profile long-term taste**? Load **`spotify-discovery`** first.
- Need **7-channel Tuna custom curve recipes, Camelot tables, or style IDs** for seamless club blends? Read [references/mixing-cookbook.md](./references/mixing-cookbook.md).

---

## 1. Core Philosophy: Music & Emotion First (Drop Seamless-Only Dogma)

A great DJ is **not** someone who forces a 16-bar beatmatched overlap on every single pair of songs. Technique serves emotion, pacing, and listening comfort:

### Choose the Right Transition Tier Per Seam

| Tier | Style | When to Use | How to Execute |
| :--- | :--- | :--- | :--- |
| **Tier 1: Natural Finish & Gentle Fade** | Full-track playthrough + clean breathing room or simple gentle fade | Lyrical, emotional, acoustic, jazz, hip-hop, indie, tracks with iconic outros, or big tempo/mood shifts. **Never butcher a great ending just to force overlap.** | Standard queue playback, simple `SimpleFade`, or gentle `dj_live_switch(mode="smooth_fade")` near the true outro. |
| **Tier 2: Radio Voiceover Mood Bridge** | Spoken radio-host transition bridging two distinct vibes or genres | Pivoting chapters (e.g., nocturnal R&B → synth-funk → trip-hop / UKG / city pop), cooling down after a peak, or introducing a standout web/crate-digging pick. | `dj_voiceover` (interlude or track entry) or `dj_live_switch(voiceover={ audioPath, timing: "during_switch"\|"before_switch" })`. |
| **Tier 3: Seamless Club Blend / Cliff Swap** | Beatmatched dual-deck overlap with sculpted EQ/Volume/FX curves | Cohesive groove/dance/electronic/club runs (e.g., 3–5 tracks within `±3%` BPM & compatible energy) where uninterrupted kick/bass momentum elevates the floor. | `analyze_dj_transition` → `render_dj_waveform` PNG QA → `preview_dj_transition` / `set_playlist_mix` (follow Section 5 rules strictly). |

---

## 2. Session Architecture: Context, Waves, Length & Pivots

1. **Tailor to What the User Is Actually Doing (+ Time of Day)**:
   - *Coding / Deep Focus*: Steady rhythmic flow, lower vocal clash, generous length (15–25 tracks), gentle fades & subtle blends, sparse non-distracting commentary.
   - *Late-Night Unwind / Chill*: Full track outros, warm nocturnal energy, natural breathing room, thoughtful radio-host commentary between chapters.
   - *Workout / Driving / Pre-Game*: Higher momentum arcs, tighter transitions, punchy Tier 3 club swaps during peaks.
   - *Active Discovery / Listening Session*: Wider genre range, fresh/obscure web digs (via `spotify-discovery`), richer storytelling in voiceovers.
2. **Don't Serve Tiny 4–5 Track Snacks**:
   - Unless the user specifically asks for a quick test or short transition demo, build a **substantial session (10–20+ tracks, ~35–75 min)** — or run **Autonomous Endless Radio Mode** (Section 3).
3. **Design Emotional Waves — Not Nonstop Peak Energy**:
   - Alternate lift, groove, release/breather, mood pivot, and warm landing. Let energy dip and breathe so highs actually feel earned.
4. **Welcome Deliberate Style Pivots & Wildcards**:
   - Do **not** lock an entire set into one narrow homogenized sub-genre. Intentionally schedule 1–2 tasteful genre/mood pivots or wildcard tracks that share texture/feeling (drum pocket, synth warmth, melancholy, nocturnal sheen) even when genre changes — and bridge big turns with a natural fade or a crisp radio voiceover!
5. **Soft Repeat-Awareness & Cross-Session Mix Memory (`manage_mix_history`)**:
   - Before starting a new session, quickly check `get_listening_history(window="14d", view="summary")` **and** `manage_mix_history(action="list", limit=8)` so you avoid repeating the exact same theme/tracks across recent sessions — and can naturally reference past shows in radio commentary!
   - **Record & Lifecycle Rules (Zero-Maintenance Default)**:
     - When starting a curated set or radio session, call `manage_mix_history(action="start", theme=..., activity=..., playlistUri=... | trackUris=...)` — the plugin automatically resolves all track names, artists, and native Spotify genres (no manual listing needed) and returns a `sessionToken`.
     - Whenever you add more songs or cook Act 2 / Act 3, call `manage_mix_history(action="update", mixId=..., sessionToken=..., addTrackUris=..., chapterNote=...)` — adding new tracks automatically refreshes the 3-hour idle timer.
     - **Default to 3-Hour Auto-Seal (No Manual Maintenance Needed)**: Unless the user **explicitly states they are finished / won't be adding more tracks**, leave the mix `in_progress` and do **not** run background maintenance to close it — if no new tracks are added for **3 hours**, the plugin automatically seals & locks it as `completed (idle_timeout)` and sweeps any played tracks from local listening history.
     - Call `manage_mix_history(action="complete", mixId=..., sessionToken=..., notes=...)` immediately **only** when the user explicitly confirms the mix is wrapped up (once `completed`, it is permanently immutable and cannot be reopened or tampered with). Never overwrite another session's active `in_progress` mix without explicit user intent (`takeover=true` or `autoCompletePrevious=true`).

---

## 3. Autonomous Endless Radio Mode (Timer-Driven Self-Pacing Loop)

When the user wants a continuous, hands-free personal radio ("当我的实时电台 / 边干活边一直放"):

1. **Program & Launch Act 1**: Curate 8–12 tracks (~30–40 min) with a clear opening mood, queue/play them, and optionally schedule 1–2 well-placed voiceover moments.
2. **Calculate Runtime & Set a Wakeup Timer**: Sum track durations and schedule a one-shot timer (`schedule` tool) ~4–6 minutes before Act 1 finishes, then pause cleanly (zero busy polling).
3. **Read Live Implicit Feedback on Wakeup**:
   - Call `get_now_playing` + `get_listening_history(window="24h", view="both")`.
   - Check what the user actually did during Act 1: Did they early-skip (`skipCount`) a certain vibe? Repeat a track? Is it later at night now?
4. **Cook Act 2 Dynamically**:
   - Adjust direction based on real feedback (steer away from skipped vibes, lean into what stuck, or introduce a fresh chapter pivot using `spotify-discovery`), append Act 2 cleanly to the queue (`add_to_queue` / `manage_queue`), optionally bridge the chapter with a verified voiceover, and set the next timer!

---

## 4. Substantive Radio-Host Voiceover (`dj_voiceover` + `dj_live_switch`)

Turn AI DJ voiceovers from generic song announcements into a **real music radio show** (warm, insightful, *Silence! Radio* depth):

1. **Pre-Flight Check**: Call `dj_voiceover(action="status")` to check the user's pluggable OpenAI-compatible TTS endpoint, `isLocalDevice`, and `exclusiveModeEnabled` (WASAPI Exclusive Mode blocks CEF Web Audio; disable via `manage_devices_and_jam(action="set_exclusive_mode", exclusiveMode=false)` if needed).
2. **Bring Real Musical Substance**:
   - Pull real details from `get_music_info` (producer/songwriter/mixer credits, label, release year) and web crate-digging (`spotify-discovery`: sample origins, album backstory, scene context, why RYM/AOTY/Pitchfork/NTS highlighted it).
   - Keep lines natural, concise, and conversational (~40–65 Chinese chars or ~18–30 English words ≈ 7–11s). Speak at **normal natural pace** — never artificially slow speech down to stretch a musical window, and avoid awkward symbols (`@`, dense multi-language collisions) in local TTS scripts.
3. **Mandatory Synthesize → Verify → Play (`audioPath`) Safety Gate**:
   - **Never** feed unverified stochastic/local TTS directly into live Spotify speakers:
     1. Call `dj_voiceover(action="synthesize", text=...)` first — saves audio to disk without touching Spotify.
     2. Inspect/listen to `audioPath` (verify clean pronunciation, zero repetition loops, natural speed).
     3. Pass that exact verified `audioPath` into `dj_voiceover(action="speak"|"schedule", audioPath=...)` or `dj_live_switch(voiceover={ audioPath, ... })` for deterministic playback.
   - Live emergency kill: click the floating red **Stop** pill in Spotify or call `dj_voiceover(action="stop")`.
4. **Always Duck (`duck=true`), Adapt `duckVolume` Dynamically**:
   - Never skip music ducking while speaking. Do **not** hardcode one fixed duck level for every song — check the current section's `loudnessDb` and 3-band energy from `get_track_dj_brief` and adapt `duckVolume`:
     - Quiet ambient / minimal acoustic / sparse drumless intros (`loudnessDb < -11` or low mids): **`0.58–0.68`**
     - Standard groove / R&B / funk / beat-only interludes: **`0.45–0.55`** (default `0.5`)
     - Loud drops / dense rock / EDM / busy arrangements (`loudnessDb > -6` or high mids): **`0.35–0.45`**
   - Keep smooth 50Hz S-curve fades (`duckFadeInMs=900`, `duckFadeOutMs=1400`) and **`radioFx="none"`** by default so high-quality TTS voices play natively without stacked EQ/compression (`"warm"` / `"broadcast"` are opt-in for thin voices).
   - Over sung sections, optionally enable `duckSingAlong=true, singAlongVocalVolume=0.15` (and/or `duckMidEq=true`) so Spotify dips the song's vocal stem via C++ DSP underneath the beat.
5. **Placement Modes**:
   - *Instrumental Interlude*: Read vocal-free zones from `get_track_dj_brief` (`lyrics` + acoustic `218`), schedule with `dj_voiceover(action="schedule", audioPath=..., triggerAtProgressMs=..., windowMs=..., duck=true, duckVolume=<adaptive>)`.
   - *Upcoming Track / Chapter Entry*: `dj_voiceover(action="schedule", audioPath=..., triggerOnTrackUri=<nextUri>, offsetMs=400)`.
   - *Live Voiceover Switch*: `dj_live_switch(targetUri=..., startAtMs=<cleanIntroMs>, voiceover={ audioPath, timing: "during_switch"|"before_switch"|"after_switch", switchDelayMs: 2200, duckVolume: <adaptive>, radioFx: "none" })`.

---

## 5. Technical Rules for Tier 3 Seamless Club Blends (`set_playlist_mix` / `preview_dj_transition`)

Apply these rules **specifically when authoring beatmatched dual-deck transitions** in Spotify's native C++ Tuna engine (full 7-channel JSON recipes in [references/mixing-cookbook.md](./references/mixing-cookbook.md)):

1. **Pre-Flight Audio Hygiene**: Call `dj_audio_console(action="get")` and ensure global `automix: false`, `crossfade: false`, and `shuffle: false` before playing a Mixed Playlist (optional: `privateSession: true` during auditions).
2. **Tempo & Key Hygiene**: Keep beatmatched `speedB` within **`±3%`** (`0.97–1.03`, or exact half/double-time) to prevent metallic time-stretch artifacts. If keys clash (`score < 0.55`), use Tier 1 natural finish, Tier 2 voiceover bridge, or `clean_cut_echo` / CDJ `jogwheelStyle` (`Spinback1Beat/2Beat`, `VinylStop1BeatEnd/4Beat`) instead of a long harmonic blend.
3. **HARD TUNA STABILITY RULE (`startBMs >= 500ms`)**: Whenever `beatmatch=true` (`speedB != 1`), **never set `startBMs < 500ms`** (prefer Bar 2–4, `startBMs >= 1500ms`) so Spotify's C++ decoder has safe pre-roll buffer and doesn't drop Track A prematurely.
4. **Curve Hygiene**: Always pass `preset="SimpleFade"` and `filterFxStyle="None"` when driving custom Volume/EQ curves without a filter sweep, and pair `fxOut.*` dry/wet curves with the matching `tailFxStyle`.
5. **Visual Microscope QA Gate**: Before saving custom Tier 3 blends with `set_playlist_mix`, inspect `render_dj_waveform(mode="transition", ...)` PNG + diagnostics (`vocalClashPercent === 0`, no multi-beat red drum hole, zero `warnings`).

---

## Quick Troubleshooting

| Symptom | Root Cause & Fix |
| :--- | :--- |
| **Track A cuts off early; Track B starts solo sounding filtered** | `startBMs < 500ms` pre-roll race or global `automix=true` fighting the Mixed Playlist. Move `startBMs >= 1500ms` and set `dj_audio_console(automix=false)`. |
| **Hollow / missing drums during a Tier 3 blend** | Track A's kick ended while Track B's `eqIn.low` stayed at `0` (or `FilterIn` leaked). Use Cliff-Edge swap aligned to the drop, or `instant_low_takeover` with `filterFxStyle="None"`. |
| **Mechanical / robotic vocals on beatmatched blend** | `speedB` stretched past `±3%`. Switch to Tier 1 natural fade, Tier 2 voiceover bridge, or `beatmatch=false` + `clean_cut_echo`. |
| **Voiceover silent, muffled, or stuck in TTS loop** | Silent: check `exclusiveModeEnabled` (WASAPI Exclusive Mode blocks CEF Web Audio) and `isLocalDevice`. Glitch/loop: always use `action="synthesize"` to verify `audioPath` first; click the floating **Stop** pill in Spotify or call `dj_voiceover(action="stop")`. |
