---
name: spotify-discovery
description: >-
  Deep music discovery, crate-digging, and taste-profiling specialist skill for Spotify MCP.
  Use whenever curating tracks, finding fresh post-cutoff releases or obscure classics outside
  Spotify's recommendation bubble, exploring producer/sample/label lineages, using web search
  or browser across music rating/review sites (RYM, AOTY, Pitchfork, RA, Bandcamp, NTS, WhoSampled),
  or reading long-term local listening history (get_listening_history) and light-reference
  daylist/Discover Weekly feeds.
---

# Spotify Discovery & Crate-Digging (`spotify-mcp`)

Break out of Spotify's recommendation echo chamber and LLM "safe classic" repetition. Combine **Spotify MCP's deep internal tools** with **active web/browser crate-digging** so every set brings genuine freshness, hidden gems, and real musical stories.

---

## 1. Fast Taste & Context Profiling (Start Here)

1. **Read Real Recent Listening First (`get_listening_history`)**:
   - Call `get_listening_history(window="14d", view="both")` (or `"7d"` / `"30d"`).
   - Inspect:
     - `summary.tracks` & `summary.artists` (deduplicated play counts + `skipCount`): tells you both what the user truly gravitates toward *and* what they early-skipped (`skipCount`).
     - `daily`: reveals day-by-day volume, genre mood swings, and weekday vs late-night habits.
   - **Soft Repeat-Reduction (Never Rigid)**: Avoid picking tracks or artists the user has already played *excessively* in the last few days/weeks — use taste and judgment rather than a hard robotic ban.
2. **Supplement With Spotify's Native Feeds (`get_user_taste`)**:
   - `mode="top_content"` (`short_term` / `medium_term` / `long_term`): macro taste anchor.
   - `mode="whats_new"`: brand-new releases from artists the user already follows.
   - **Light-Reference Only — `daylist` & `discover_weekly` (Do NOT Overuse!)**:
     - `mode="daylist"`: Read its live `title` and `moodTags` as a quick time-of-day mood check (e.g., *"lyricism, jazz rap, wednesday evening"*). Avoid pulling many tracks directly from `daylist` — it tends to recycle familiar/repetitive songs.
     - `mode="discover_weekly"`: Skewed heavily toward obscure/niche cuts. Treat it strictly as an optional spice rack — cherry-pick **at most 1–2 standout tracks or artist leads**, never dump the list into a set.

---

## 2. Underused Spotify MCP Discovery Tools (Use Them!)

| Tool & Mode | What It Unlocks | Example Use |
| :--- | :--- | :--- |
| **`get_music_info(type="track")`** | Exact **producer, songwriter, mixer credits** + playcount | Love the beat on a track? Pull the producer's name, search their other productions, and build a producer-lineage run. |
| **`get_music_info(type="album")`** | Full tracklist, **record label**, release date | Explore the label's catalog or pick deeper album cuts instead of only #1 streaming singles. |
| **`get_music_info(type="artist", includeDiscography=true)`** | Full albums/singles + related artists | Dig into early EPs, deluxe cuts, or adjacent peers. |
| **`get_recommendations`** (`similar_albums`, `track_radio`, `similar_tracks`, `artist_related`, `playlist`) | Zero-rate-limit internal similarity graph | `similar_albums` is especially strong for finding cohesive album-level textures instead of generic radio hits. |
| **`manage_library`** (`albums`, `artists`, `local_files`) | Rediscover saved albums & imported local files | Pull forgotten gems already sitting in the user's library. |
| **`prompted_playlist`** | Spotify's native natural-language playlist generator | Quick inspiration pool when exploring an unfamiliar mood. |

---

## 3. External Web & Browser Crate-Digging (Leave the Filter Bubble!)

Never rely solely on Spotify's algorithm or your own pre-training memory (which misses recent releases and over-indexes on famous canonical hits). Proactively use **web search** and/or **browser browsing** across trusted music communities:

### A. Fresh Releases (New Music Beyond Model Cutoff)
- **Album of the Year (AOTY)**: Recent high-critic / high-user-score singles & albums (`Must Hear`, current month/year genre charts).
- **Pitchfork**: *Best New Tracks*, *Best New Music*, genre-specific weekly reviews.
- **Resident Advisor (RA)**: *RA Recommends* for fresh club, house, UKG, techno, ambient, leftfield electronic.
- **Bandcamp Daily**: Best Electronic / Beat Tapes / Soul / Jazz / Experimental monthly roundups.
- **NTS Radio / Rinse FM**: Recent themed show tracklists (incredible for human-curated cross-genre flow!).

### B. Obscure Classics & Deep Cuts
- **RateYourMusic (RYM)**: Filter by sub-genre + decade + descriptors (e.g., *nocturnal*, *warm*, *jazzy*, *hypnotic*, *psychedelic*) — skip the obvious top-5 canon and mine ranks #15–#150!
- **WhoSampled**: Trace what a favorite track sampled — or who sampled it — to connect classic soul/jazz/funk/library records directly to modern hip-hop/electronic cuts.
- **Iconic Label Catalogs**: Stones Throw, Brainfeeder, Warp, Ninja Tune, Ed Banger, Hyperdub, Numero Group, Light in the Attic, Jazz Is Dead, etc.
- **豆瓣音乐 (Douban Music)**: High-rated niche Chinese / Japanese / indie / jazz / city-pop deep cuts with rich listener commentary.

### C. Resolving External Finds Into Spotify
1. For every promising web/browser pick, call `search(query="<track> <artist>", type="track", limit=3)` to verify availability and grab its exact `spotify:track:...` URI.
2. Cross-check against `get_listening_history` to make sure you aren't recycling tracks the user already overplayed recently.

---

## 4. Curatorial Balance & Story Handoff (To `spotify-dj`)

- **Avoid Over-Homogenization**: A memorable 12–20 track session mixes **familiar anchors** (resonant with the user's real taste), **fresh/unheard digs** (from web/credits/similar albums), and **1–3 genre-pivoting wildcards** that share emotional DNA even if the genre/BPM shifts.
- **Attach Real Music Notes for DJ Voiceovers**: Whenever you pick a standout track for a session, carry forward **1–2 concrete facts** (producer/mixer credit from `get_music_info`, sample origin, record label, album story, or why RYM/AOTY/Pitchfork/NTS singled it out). Hand those notes to **`spotify-dj`** so voiceover commentary sounds like a genuine music radio host (like *Silence! Radio*), never a generic song announcer.
