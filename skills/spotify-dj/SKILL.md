---
name: spotify-dj
description: >-
  Use this skill whenever the user wants to mix Spotify tracks like a real DJ,
  design seamless beatmatched transitions, build a continuous Mixed Playlist / DJ set,
  create cliff-edge bass swaps, Wordplay or same-instrument switches, visually inspect
  3-band DJ waveforms, perform live cue-point transitions, or deliver AI DJ voiceover
  commentary across song switches and instrumental interludes using the spicetify-mcp tools.
---

# Spotify AI DJ Workflow (`spicetify-mcp`)

Design, visually verify, and execute club-grade dual-deck transitions directly inside Spotify Desktop's native C++ mixing engine (`PlaylistMixingAPI` / Tuna) via `spicetify-mcp`.

For full 7-channel custom curve recipes, Spotify curve value semantics, Camelot rules, and style catalogs, read [references/mixing-cookbook.md](./references/mixing-cookbook.md).

---

## Pre-Flight Checks (Always Run First)

1. **Verify Spotify audio settings** with `dj_audio_console(action="get")`.
   - Before playing a Mixed Playlist, ensure **global `automix: false`** and **`crossfade: false`** (`dj_audio_console(action="set", automix=false, crossfade=false)`). Global Automix / Crossfade can race with Mixed Playlist transitions and drop Track A prematurely.
   - Optional: enable **`privateSession: true`** during multi-track transition auditions so test plays don't pollute the user's listening stats/Wrapped, and restore `privateSession: false` afterward.
   - Ensure **`shuffle: false`** via `playback_control(action="set_shuffle", value=false)` so tracks play in exact mixed order.
2. **Confirm `spicetify-mcp` DJ tools are loaded** (`get_track_dj_brief`, `analyze_dj_transition`, `render_dj_waveform`, `preview_dj_transition`, `set_playlist_mix`, `batch_analyze_playlist_dj`, `dj_live_switch`, `dj_voiceover`, `dj_audio_console`, plus v0.3 crate-digging & sorting tools `get_recommendations`, `get_music_info`, `get_user_taste`, `edit_playlist`).

---

## Core 6-Step Visual AI DJ Workflow

### Step 1: Curate & Order the Setlist Arc
- Use `batch_analyze_playlist_dj` (supports `"liked"` or any `spotify:playlist:...`), `get_recommendations` (`playlist`, `track_radio`, `similar_tracks`, `artist_related`), `get_music_info` (producer credits for "same-producer" sets), `get_user_taste`, and/or `search` to collect BPM, Camelot key, and `mixable` status.
- To sort an **existing** playlist in place by BPM/Camelot without recreating it, call `edit_playlist(action="reorder", playlistUri=..., orderedUids=[...])`.
- **Tempo Law (Strict)**: Keep adjacent track BPM delta within **`±3%`** (`speedB ∈ [0.97, 1.03]`) — or exact half-time / double-time — to avoid metallic time-stretch artifacts.
- **Harmonic Law**: Prefer exact Camelot (`7A → 7A`), ±1 fifth/fourth (`7A → 8A / 6A`), or relative major/minor (`7A → 7B`). If keys clash (`score < 0.55`), plan a **drum-break switch** or **clean cut + echo** instead of a long melodic blend.
- **Energy Arc**: Build a coherent BPM/energy trajectory (e.g., Warm-up → Groove → Peak → After-hours) and verify every track has `mixable: true`.

### Step 2: Analyze Track Structure & Inspect 3-Band Waveforms
- For each pair `(Track A, Track B)`:
  1. Call `analyze_dj_transition(trackAUri, trackBUri)` to inspect harmonic/BPM score, Spotify native candidates, Top timbre/groove switch anchors, vocal-free zones, and shared-word **Wordplay** hooks.
  2. Call `render_dj_waveform(mode="track", trackAUri=...)` (zoomed to the outro/target zone via `startMs`/`endMs` if needed) and inspect the PNG visually:
     - **Blue** = lows / kick transients (`lows`)
     - **Orange** = mids / synths / vocals (`mids`)
     - **White** = highs / hi-hats (`highs`)
     - **Green top strip** = synced lyric vocal presence (**Teal strip** = Spotify acoustic `218` vocal activity fallback on un-lyriced electronic/club tracks!)
  - Also check `cuePoints.spotifyCommonTransitionPoints` (from `MetadataExtensions 247`) alongside the visual waveform to pinpoint Track A's **drum cliff** and Track B's **kick drop**.

### Step 3: Lock Beat-Aligned, Pre-Roll-Safe Cue Points
- **Cliff-Edge Collision (Preferred Club Technique)**:
  - Align Track A's **last 2–8 full kick bars right before its drum cliff** with Track B's **intro/build bars right before its main drop**, placing the swap downbeat (`swapAt`) at the exact bar where Track A's kick drops out and Track B's kick drops in.
  - Keep the entire overlap **vocal-clash-free** (finish Track A's vocals before Track B's vocals enter).
- **HARD STABILITY RULE — `startBMs >= 500ms`**:
  - Whenever `beatmatch` is enabled (`speedB != 1`), **NEVER set `startBMs < 500ms`** (especially `0–50ms` at Bar 1).
  - Always enter Track B at **Bar 2–4 (`startBMs >= 1500ms` preferred)** so Spotify's C++ decoder & time-stretcher have safe pre-roll buffer. Starting at `~10ms` causes Spotify Desktop to intermittently drop Track A while leaving Track B's incoming EQ/filter curve running solo.
  - Shift `startAMs` forward by the same number of bars to preserve exact cliff-to-drop alignment.

### Step 4: Sculpt Zero-Hole 7-Channel Automation Curves
Choose the matching mixing archetype (full JSON recipes in [references/mixing-cookbook.md](./references/mixing-cookbook.md)):

| Musical Situation | Recommended Approach |
| :--- | :--- |
| **Club / Electronic Cliff-Edge Drop** (compatible key, full kick A → drop B) | Custom 7-channel Cliff Swap (`preset="SimpleFade"`, `filterFxStyle="None"`, `tailFxStyle="EchoHalfOutEnd"` if adding echo). Hold Volume A at `1.0` until `swapAt - 0.02`, execute EQ-low step swap at `swapAt`, gently duck mids before swap and clear Track A mids after swap. |
| **Fast Club Bass Switch** (standard template) | `curveTemplate="hard_drum_swap"` (or `"hard_drum_swap_end"`), `swapAt=<0.05..0.98>`, `preset="SimpleFade"`, `filterFxStyle="None"`. |
| **Drumless Outro A → Full Kick B** | `curveTemplate="instant_low_takeover"` so Track B's kick is **100% intact from beat 1** (zero hollow fade-in). |
| **Key Clash / Genre Jump / Wordplay Cut** | `curveTemplate="clean_cut_echo"` (`tailFxStyle="EchoHalfCutEnd"`) or custom clean cut on the shared-word downbeat; optionally add `loopingStyle="HalvingEnd"` (4→2→1→½ beat roll) or CDJ **`jogwheelStyle`** (`"Spinback1Beat"`, `"Spinback2Beat"`, `"VinylStop1BeatEnd"`, `"VinylStop4Beat"`) for dramatic backspin / vinyl-brake switches. |

**Mandatory Curve Hygiene Rules**:
- Always pass **`preset="SimpleFade"`** and **`filterFxStyle="None"`** when using custom Volume/EQ curves without a filter sweep — otherwise Spotify's auto-selected preset (e.g. `FilterFadeIn`) leaks a high-pass/low-pass sweep on top of your mix.
- Always pair `fxOut.echoDryWet` / `reverbDryWet` / `delayDryWet` with the matching **`tailFxStyle`** (`EchoHalfOutEnd`, `EchoHalfCutEnd`, `ReverbOutEnd`, `Delay3QCutEnd`) so Spotify's native FX processor actually mounts.
- Remember Spotify's EQ unity is **`0.5`** (`0` = `-48 dB` kill, `0.5` = `0 dB` flat, `1.0` = `+6 dB` boost) and Filter neutral is **`0.5`** (`0..0.5` = LPF, `0.5` = bypass, `0.5..1` = HPF).

### Step 5: Visual Microscope QA Gate (Mandatory Before Saving)
- Call `render_dj_waveform(mode="transition", ...)` with the exact cue points, `durationBars`, `preset`, `filterFxStyle`, and `curveTemplate`/`customCurves`.
- Visually inspect the rendered dual-deck PNG **and** the returned `diagnostics` JSON:
  1. **Beat ticks aligned 1:1**: Yellow downbeats & white beats align vertically between Deck A and Deck B.
  2. **Cliff-to-Drop precision**: The gold EQ-low step line sits directly on Track A's blue kick cliff and Track B's incoming blue kick drop.
  3. **`vocalClashPercent === 0`**: Green vocal strips on Deck A and Deck B do not collide.
  4. **No real Drum Hole**: No multi-beat red gap where both decks lack low-end (brief isolated red ticks between individual sidechained kicks are normal).
  5. **Zero `warnings`**: Confirm no `startBMs < 500ms` pre-roll warning is reported.
- If anything looks misaligned, adjust `startAMs` / `startBMs` / `durationBars` / `swapAt` and re-render before applying.

### Step 6: Audition, Save & Verify Live
- **Single Transition Audition**:
  - Call `preview_dj_transition(action="play", ...)` to audition live without touching any playlist.
  - Call `preview_dj_transition(action="stop")` when done to restore prior playback cleanly.
- **Full Mixed Playlist (DJ Set)**:
  1. `create_playlist` → `add_tracks_to_playlist`.
  2. `set_playlist_mix(playlistUri, action="enable")`.
  3. For each adjacent pair `0..N-2`, call `set_playlist_mix(playlistUri, action="set_transition", itemUid=..., ...)`.
  4. Verify saved recipes with `set_playlist_mix(playlistUri, action="get_transition", itemUid=...)` and confirm `warnings` is empty.
  5. Audition specific seams with `set_playlist_mix(playlistUri, action="play_transition", itemUid=...)`, or open & start from Track 1 with `navigate_to` + `play_uri` (with `shuffle=false`, `automix=false`, `crossfade=false`).
- **One-Off Immediate Live Switch** (outside Mixed Playlists):
  - Use `dj_live_switch(targetUri, mode="smooth_fade", startAtMs=..., fadeOutMs=..., fadeInMs=..., curve="scurve", eqSweep="high_pass"|"bass_cut"|"low_pass")` for instant cue-point drops, optionally with a synchronized **`voiceover`** (`timing="during_switch"|"before_switch"|"after_switch"`).
- **AI DJ Voiceover & Interlude Commentary (`dj_voiceover` + `dj_live_switch`)**:
  - **Pre-Flight Check**: Call `dj_voiceover(action="status")` first to verify the user's pluggable OpenAI-compatible TTS endpoint, `duckingStrategy`, `isLocalDevice`, and `exclusiveModeEnabled` (WASAPI Exclusive Mode blocks CEF Web Audio; disable via `manage_devices_and_jam(action="set_exclusive_mode", exclusiveMode=false)` if needed).
  - **Mandatory Synthesize → Verify → Play Workflow**: Never feed unverified stochastic/local TTS straight into live Spotify speakers:
    1. Call `dj_voiceover(action="synthesize", text=...)` first — saves the rendered audio to disk without touching Spotify.
    2. Inspect/audition `audioPath` (check duration sanity and listen when audio inspection is available, or share the preview clip with the user) to verify clean pronunciation, zero repetition loops, and natural pacing.
    3. Pass that exact verified `audioPath` into `dj_voiceover(action="speak"|"schedule", audioPath=...)` or `dj_live_switch(voiceover={ audioPath, ... })` so live playback is 100% deterministic.
    4. If anything still needs to be cut short live, click the floating red **Stop** pill in Spotify or call `dj_voiceover(action="stop")`.
  - **Always Duck (`duck=true`), Adapt `duckVolume` Dynamically**: Never skip ducking when talking over music, and do **not** hardcode one fixed duck level for every song — inspect the current section's `loudnessDb` and 3-band energy from `get_track_dj_brief` and choose `duckVolume` dynamically:
    - Quiet ambient / minimal acoustic / sparse drumless intros (`loudnessDb < -11` or low mid-band energy): lighter dip **`0.58–0.68`** so the musical bed stays present.
    - Standard groove / R&B / funk / beat-only interludes: balanced bed **`0.45–0.55`** (default `0.5`).
    - Loud drops / dense rock / EDM / busy arrangements (`loudnessDb > -6` or high mid energy): deeper dip **`0.35–0.45`** so speech stays effortless to hear.
    - Pair with smooth 50Hz S-curve fades (`duckFadeInMs=900`, `duckFadeOutMs=1400`, voice enters smoothly during the fade-down tail) and keep **`radioFx="none"`** by default so high-quality TTS voices play cleanly without stacked EQ/compression (`"warm"` / `"broadcast"` remain opt-in for thin voices).
    - When speaking over sung vocals, also enable `duckSingAlong=true, singAlongVocalVolume=0.15` (and optionally `duckMidEq=true`) so Spotify dips the song's vocal stem via C++ DSP underneath the beat.
  - **Script & Pacing Hygiene**: Speak at normal, natural radio-host speed — never artificially stretch or slow down pacing just to fill a musical window. Avoid awkward punctuation/symbols (`@`, abbreviations) or dense multi-language collisions in local TTS scripts; keep interlude lines concise (~40–65 Chinese chars or ~18–30 English words ≈ 7–11s) so `fitsWindow: true`.
  - **Trigger Recipes**:
    - *Interlude Talk-Over*: Read vocal-free zones from `get_track_dj_brief` (synced lyrics + acoustic `218` vocal activity), then pre-buffer with `dj_voiceover(action="schedule", audioPath=<verifiedPath>, triggerAtProgressMs=<interludeStartMs>, windowMs=<interludeLengthMs>, duck=true, duckVolume=<adaptive>, radioFx="none")`.
    - *Upcoming Track / Set Switch Handoff*: Pre-buffer commentary for the next track in a Mixed Playlist with `dj_voiceover(action="schedule", audioPath=<verifiedPath>, triggerOnTrackUri=<nextTrackUri>, offsetMs=400)`.
    - *Live Voiceover Song Switch*: Pass `voiceover: { audioPath: <verifiedPath>, timing: "during_switch"|"before_switch"|"after_switch", switchDelayMs: 2200, duckVolume: <adaptive>, radioFx: "none" }` into `dj_live_switch(...)`, targeting a Track B cue point with a clean instrumental intro.

---

## Quick Troubleshooting

| Symptom | Root Cause & Fix |
| :--- | :--- |
| **Track A cuts off early; Track B starts solo sounding filtered** | Usually `startBMs < 500ms` pre-roll race or global `automix=true` fighting the Mixed Playlist, exposing Track B's `eqIn.low=0` curve solo (or falling back to `FilterFadeIn`). Move `startBMs >= 1500ms` (Bar 2–4), shift `startAMs` by the same bars, and set `dj_audio_console(automix=false)`. |
| **Hollow / missing drums during transition ("fade-in feel")** | Track A's kick ended while Track B's `eqIn.low` was still at `0` (or default `FilterIn` was active). Use Cliff-Edge swap aligned to the exact drop, or `instant_low_takeover` on drumless outros, with `filterFxStyle="None"`. |
| **Mechanical / robotic vocals or pitch artifacts** | `speedB` stretched beyond `±3%` (e.g. `> 1.04` or `< 0.96`). Reorder setlist for tighter BPM steps or use `beatmatch=false` + `clean_cut_echo`. |
| **Muddy clash in the middle of the blend** | Overlapping vocals or dense mids/keys clashing. Check green vocal strips in `render_dj_waveform`, shorten overlap to 4–6 bars, and duck `eqOut.mid` (`0.45 → 0.22 → 0`) while easing `eqIn.mid` (`0.36 → 0.5`). |
| **Voiceover silent, muffled, or stuck in TTS loop** | If silent: check `exclusiveModeEnabled` (WASAPI Exclusive Mode blocks CEF Web Audio) and `isLocalDevice` (remote Connect devices don't receive local Web Audio). If TTS glitches or loops: always use `action="synthesize"` to verify `audioPath` first; click the floating **Stop** pill in Spotify or call `dj_voiceover(action="stop")` to abort immediately and restore music volume. |
