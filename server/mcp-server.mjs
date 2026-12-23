import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  analyzeDjTransition,
  analyzePlaylistDjArc,
  buildCurveTemplateOverrides,
  buildTrackDjBrief,
  compileCustomCurves,
  DJ_EQ_STYLES,
  DJ_FILTER_FX_STYLES,
  DJ_JOGWHEEL_STYLES,
  DJ_LOOPING_STYLES,
  DJ_PRESETS,
  DJ_TAIL_FX_STYLES,
  DJ_VOLUME_STYLES,
  extractBeatGrid,
  formatNativeTransitionSummary,
  resolveStyleId,
  snapMsToBeatGrid,
} from './dj-analyzer.mjs';
import {
  aggregateListeningHistory,
  clearHistoryStore,
  HISTORY_FILE,
  loadHistoryStore,
  mergeHistoryEvents,
  saveHistoryStore,
} from './history-store.mjs';
import {
  completeMix,
  deleteMix,
  loadMixHistoryStore,
  MIX_HISTORY_FILE,
  reconcileExpiredMixes,
  sanitizeMixForOutput,
  saveMixHistoryStore,
  startMix,
  updateMix,
} from './mix-history-store.mjs';
import { maskTtsConfigForDisplay, resolveTtsConfig, resolveVoiceoverAudio, saveVoiceoverToFile } from './tts-client.mjs';
import { renderTrackWaveformPng, renderTransitionWaveformPng } from './waveform-renderer.mjs';

function okResult(data) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

export function createSpicetifyMcpServer(bridge, options = {}) {
  const historyFilePath = options.historyFile || HISTORY_FILE;
  const mixHistoryFilePath = options.mixHistoryFile || MIX_HISTORY_FILE;
  const server = new McpServer({
    name: 'spotify-mcp',
    version: '0.5.0',
  });

  const invoke = async (method, params = {}, timeoutMs) => {
    try {
      const payload =
        params && typeof params === 'object' && Object.keys(bridge.graphqlHashes || {}).length > 0
          ? { ...params, _graphqlHashes: bridge.graphqlHashes }
          : params;
      const result = await bridge.call(method, payload, timeoutMs);
      return okResult(result);
    } catch (err) {
      return errResult(err);
    }
  };

  // --- Resource: current playback state ---
  server.resource(
    'now-playing',
    'spotify://now-playing',
    {
      description: 'Current Spotify playback state, active track, volume, repeat/shuffle, device, and active UI route.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const data = await bridge.call('get_now_playing', {});
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    }
  );

  // =========================================================
  // 1. Read-Only Tools (5)
  // =========================================================

  server.tool(
    'get_now_playing',
    'Get current Spotify playback state: track info, progress/duration, context URI, volume, mute, shuffle, repeat, liked status, active device, and current Spotify UI route.',
    {},
    async () => invoke('get_now_playing')
  );

  server.tool(
    'get_queue',
    'Get the current Spotify playback queue, distinguishing manually queued tracks from context tracks, plus recently played previous tracks.',
    {
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(30)
        .describe('Maximum number of upcoming tracks to return (default 30, max 100).'),
      includePrevious: z
        .boolean()
        .default(false)
        .describe('Whether to include recently played previous tracks in the queue snapshot.'),
    },
    async ({ limit, includePrevious }) => invoke('get_queue', { limit, includePrevious })
  );

  server.tool(
    'list_playlists_tree',
    'List the user’s Spotify library playlists preserving full folder hierarchy (folders + playlists via RootlistAPI).',
    {
      includeLikedCount: z
        .boolean()
        .default(true)
        .describe('Whether to also include the total count of Liked Songs.'),
      maxDepth: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(10)
        .describe('Maximum folder nesting depth to traverse.'),
    },
    async ({ includeLikedCount, maxDepth }) =>
      invoke('list_playlists_tree', { includeLikedCount, maxDepth })
  );

  server.tool(
    'get_playlist_tracks',
    'Get tracks inside a Spotify playlist (paginated) or Liked Songs (pass playlistUri="liked"). Returns each track’s uri and uid (row ID needed for exact removal).',
    {
      playlistUri: z
        .string()
        .min(1)
        .describe('Playlist URI (e.g. "spotify:playlist:...") or "liked" for Liked Songs.'),
      offset: z.number().int().min(0).default(0).describe('Starting track index (default 0).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .default(50)
        .describe('Number of tracks to return per page (default 50, max 200).'),
    },
    async ({ playlistUri, offset, limit }) =>
      invoke('get_playlist_tracks', { playlistUri, offset, limit })
  );

  server.tool(
    'search',
    'Search Spotify catalog via desktop client internal GraphQL API for tracks, artists, albums, playlists, or all categories at once.',
    {
      query: z.string().min(1).describe('Search query string.'),
      type: z
        .enum(['track', 'artist', 'album', 'playlist', 'all'])
        .default('track')
        .describe('Entity type to search for (default "track"). Use "all" for combined desktop search.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe('Maximum results per category (default 10, max 50).'),
      offset: z.number().int().min(0).default(0).describe('Pagination offset (default 0).'),
    },
    async ({ query, type, limit, offset }) => invoke('search', { query, type, limit, offset })
  );

  // =========================================================
  // 2. Playback & Client Control Tools (4)
  // =========================================================

  server.tool(
    'playback_control',
    'Control Spotify desktop playback: play, pause, toggle_play, next, previous, seek, set_volume, set_mute, set_shuffle, set_repeat, toggle_like, set_sleep_timer, or set_speed.',
    {
      action: z
        .enum([
          'play',
          'pause',
          'toggle_play',
          'next',
          'previous',
          'seek',
          'set_volume',
          'set_mute',
          'set_shuffle',
          'set_repeat',
          'toggle_like',
          'set_sleep_timer',
          'set_speed',
        ])
        .describe('Playback action to perform.'),
      positionMs: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('Target position in milliseconds (required when action="seek").'),
      volume: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Volume level from 0.0 to 1.0 (required when action="set_volume").'),
      mute: z
        .boolean()
        .optional()
        .describe('Mute state true/false (required when action="set_mute").'),
      shuffle: z
        .boolean()
        .optional()
        .describe('Shuffle state true/false (required when action="set_shuffle").'),
      repeat: z
        .enum(['off', 'context', 'track'])
        .optional()
        .describe('Repeat mode (required when action="set_repeat").'),
      sleepTimer: z
        .union([z.enum(['off', 'end_of_track']), z.number().int()])
        .optional()
        .describe('Sleep timer target for action="set_sleep_timer": "off", "end_of_track", or minutes (5, 10, 15, 30, 45, 60).'),
      speed: z
        .number()
        .min(0.5)
        .max(3.5)
        .optional()
        .describe('Playback speed multiplier 0.5..3.5 in 0.05 increments (required when action="set_speed").'),
    },
    async (params) => invoke('playback_control', params)
  );

  server.tool(
    'play_uri',
    'Immediately start playing a Spotify track, album, playlist, artist, or episode URI on the desktop client.',
    {
      uri: z.string().min(1).describe('Spotify URI to play (e.g. "spotify:track:...", "spotify:playlist:...").'),
      contextUri: z
        .string()
        .optional()
        .describe('Optional parent context URI (e.g. playlist/album URI) when playing a specific track inside it.'),
    },
    async ({ uri, contextUri }) => invoke('play_uri', { uri, contextUri })
  );

  server.tool(
    'add_to_queue',
    'Add one or more Spotify track/episode URIs to the prioritized "Next in Queue" list.',
    {
      uris: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .describe('Array of Spotify track or episode URIs to enqueue.'),
    },
    async ({ uris }) => invoke('add_to_queue', { uris })
  );

  server.tool(
    'navigate_to',
    'Navigate the Spotify Desktop window UI to any Spotify URI (track, album, artist, playlist, search) or internal route path (e.g. "/queue", "/collection/tracks").',
    {
      target: z
        .string()
        .min(1)
        .describe('Spotify URI (e.g. "spotify:artist:...", "spotify:search:lofi") or route path starting with "/".'),
    },
    async ({ target }) => invoke('navigate_to', { target })
  );

  // =========================================================
  // 3. Playlist Management Tools (3)
  // =========================================================

  server.tool(
    'create_playlist',
    'Create a new Spotify playlist via local RootlistAPI (fast local sync). Optionally place it inside a folder and pre-populate tracks in one call.',
    {
      name: z.string().min(1).max(200).describe('Name of the new playlist.'),
      folderUri: z
        .string()
        .optional()
        .describe('Optional parent folder URI from list_playlists_tree to place the playlist inside.'),
      trackUris: z
        .array(z.string().min(1))
        .max(500)
        .optional()
        .describe('Optional initial list of track URIs to add immediately after creation.'),
    },
    async ({ name, folderUri, trackUris }) =>
      invoke('create_playlist', { name, folderUri, trackUris }, 30000)
  );

  server.tool(
    'add_tracks_to_playlist',
    'Add one or more track URIs to a Spotify playlist using local PlaylistAPI (automatically chunked in batches of 100).',
    {
      playlistUri: z.string().min(1).describe('Target playlist URI (e.g. "spotify:playlist:...").'),
      trackUris: z
        .array(z.string().min(1))
        .min(1)
        .max(1000)
        .describe('Track/episode URIs to add.'),
      position: z
        .enum(['end', 'start'])
        .default('end')
        .describe('Insert position: "end" (default) or "start".'),
    },
    async ({ playlistUri, trackUris, position }) =>
      invoke('add_tracks_to_playlist', { playlistUri, trackUris, position }, 30000)
  );

  server.tool(
    'remove_tracks_from_playlist',
    'Remove tracks from a Spotify playlist via local PlaylistAPI. Accepts exact {uri, uid} items (from get_playlist_tracks) OR plain trackUris (auto-resolves uids). Supports dryRun preview.',
    {
      playlistUri: z.string().min(1).describe('Target playlist URI (e.g. "spotify:playlist:...").'),
      items: z
        .array(
          z.object({
            uri: z.string().min(1),
            uid: z.string().min(1),
          })
        )
        .optional()
        .describe('Exact track items with uri + uid (preferred for playlists with duplicate tracks).'),
      trackUris: z
        .array(z.string().min(1))
        .optional()
        .describe('Plain track URIs to remove if uids are not known.'),
      removeAllDuplicates: z
        .boolean()
        .default(false)
        .describe('When using trackUris, remove all occurrences of each URI (true) or only the first match (false).'),
      dryRun: z
        .boolean()
        .default(false)
        .describe('If true, return the exact tracks that would be removed without modifying the playlist.'),
    },
    async ({ playlistUri, items, trackUris, removeAllDuplicates, dryRun }) => {
      if ((!items || items.length === 0) && (!trackUris || trackUris.length === 0)) {
        return errResult('Must provide either "items" ([{ uri, uid }]) or "trackUris" ([uri, ...]).');
      }
      return invoke(
        'remove_tracks_from_playlist',
        { playlistUri, items, trackUris, removeAllDuplicates, dryRun },
        30000
      );
    }
  );

  // =========================================================
  // 4. AI DJ Analysis, Native Dual-Deck Mixing, Visual Waveform & Live Console (8)
  // =========================================================

  const styleValueSchema = z.union([z.string().min(1), z.number().int()]).optional();

  const curveWaypointSchema = z.object({
    position: z.number().min(0).max(1).describe('Normalized timeline position 0..1 across the overlap.'),
    value: z.number().min(0).max(1).describe('Normalized value 0..1 (Volume: 0=mute, 1=full; EQ: 0=kill, 0.5=unity/0dB, 1=boost; Filter: 0=LPF, 0.5=neutral, 1=HPF).'),
    smooth: z.boolean().optional().describe('Use smooth S-curve Bezier interpolation to the next point.'),
  });

  const curveArraySchema = z.array(curveWaypointSchema).min(2).optional();

  const customCurvesSchema = z
    .object({
      volumeOut: curveArraySchema,
      volumeIn: curveArraySchema,
      eqOut: z.object({ low: curveArraySchema, mid: curveArraySchema, high: curveArraySchema }).optional(),
      eqIn: z.object({ low: curveArraySchema, mid: curveArraySchema, high: curveArraySchema }).optional(),
      filterOut: z.object({ cutoff: curveArraySchema, resonance: curveArraySchema, noiseColor: curveArraySchema }).optional(),
      filterIn: z.object({ cutoff: curveArraySchema, resonance: curveArraySchema, noiseColor: curveArraySchema }).optional(),
      fxOut: z.object({ echoDryWet: curveArraySchema, reverbDryWet: curveArraySchema, delayDryWet: curveArraySchema }).optional(),
      fxIn: z.object({ echoDryWet: curveArraySchema, reverbDryWet: curveArraySchema, delayDryWet: curveArraySchema }).optional(),
    })
    .optional();

  const curveTemplateSchema = z
    .enum(['hard_drum_swap', 'hard_drum_swap_end', 'instant_low_takeover', 'clean_cut_echo'])
    .optional();

  async function resolveRecipeRpcParams(params) {
    const resolved = { ...params };
    if (params.preset !== undefined) {
      resolved.presetId = resolveStyleId(DJ_PRESETS, params.preset);
    }
    if (params.volumeStyle !== undefined) {
      resolved.volumeStyleId = resolveStyleId(DJ_VOLUME_STYLES, params.volumeStyle);
    }
    if (params.eqStyle !== undefined) {
      resolved.eqStyleId = resolveStyleId(DJ_EQ_STYLES, params.eqStyle);
    }
    if (params.filterFxStyle !== undefined) {
      resolved.filterFxStyleId = resolveStyleId(DJ_FILTER_FX_STYLES, params.filterFxStyle);
    }
    if (params.tailFxStyle !== undefined) {
      resolved.fxStyleId = resolveStyleId(DJ_TAIL_FX_STYLES, params.tailFxStyle);
    }
    if (params.loopingStyle !== undefined) {
      resolved.loopingStyleId = resolveStyleId(DJ_LOOPING_STYLES, params.loopingStyle);
    }
    if (params.jogwheelStyle !== undefined) {
      resolved.jogwheelStyleId = resolveStyleId(DJ_JOGWHEEL_STYLES, params.jogwheelStyle);
    }

    // Compile built-in zero-hole curve templates + user customCurves overrides
    const templateOverrides = params.curveTemplate
      ? buildCurveTemplateOverrides(params.curveTemplate, { swapAt: params.swapAt ?? 0.5 })
      : null;
    const explicitOverrides = params.customCurves ? compileCustomCurves(params.customCurves) : null;
    if (templateOverrides || explicitOverrides) {
      const merged = {
        ...(templateOverrides || {}),
        ...(explicitOverrides || {}),
        ...(templateOverrides?.eqOutCurveOverrides || explicitOverrides?.eqOutCurveOverrides
          ? { eqOutCurveOverrides: { ...(templateOverrides?.eqOutCurveOverrides || {}), ...(explicitOverrides?.eqOutCurveOverrides || {}) } }
          : {}),
        ...(templateOverrides?.eqInCurveOverrides || explicitOverrides?.eqInCurveOverrides
          ? { eqInCurveOverrides: { ...(templateOverrides?.eqInCurveOverrides || {}), ...(explicitOverrides?.eqInCurveOverrides || {}) } }
          : {}),
      };
      if (resolved.filterFxStyleId === undefined && merged.filterFxStyleOverride?.id !== undefined && !explicitOverrides?.filterOutCurveOverrides && !explicitOverrides?.filterInCurveOverrides) {
        resolved.filterFxStyleId = merged.filterFxStyleOverride.id;
      }
      if (resolved.fxStyleId === undefined && merged.fxStyleOverride?.id !== undefined) {
        resolved.fxStyleId = merged.fxStyleOverride.id;
      }
      if (resolved.fxStyleId === undefined && (merged.fxOutCurveOverrides || merged.fxInCurveOverrides)) {
        const fxGroup = merged.fxOutCurveOverrides || merged.fxInCurveOverrides;
        if (fxGroup.echoDryWet) resolved.fxStyleId = DJ_TAIL_FX_STYLES.EchoHalfOutEnd;
        else if (fxGroup.reverbDryWet) resolved.fxStyleId = DJ_TAIL_FX_STYLES.ReverbOutEnd;
        else if (fxGroup.delayDryWet) resolved.fxStyleId = DJ_TAIL_FX_STYLES.Delay3QCutEnd;
      }
      delete merged.filterFxStyleOverride;
      delete merged.fxStyleOverride;
      resolved.curveOverrides = merged;
    }

    const snapInfo = {};
    if (params.snapToBeat !== false && (params.startAMs !== undefined || params.startBMs !== undefined)) {
      const fetches = [];
      if (params.startAMs !== undefined && params.trackAUri) {
        fetches.push(
          bridge
            .call(
              'dj_fetch_track_raw',
              { uri: params.trackAUri, includeAudioAnalysis: false, includeLyrics: false, includeWaveform: false },
              15000
            )
            .then((raw) => {
              const snap = snapMsToBeatGrid(params.startAMs, extractBeatGrid(raw), {
                preferDownbeat: Boolean(params.preferDownbeat),
              });
              resolved.startAMs = snap.snappedMs;
              snapInfo.trackA = snap;
            })
            .catch(() => {})
        );
      }
      if (params.startBMs !== undefined && params.trackBUri) {
        fetches.push(
          bridge
            .call(
              'dj_fetch_track_raw',
              { uri: params.trackBUri, includeAudioAnalysis: false, includeLyrics: false, includeWaveform: false },
              15000
            )
            .then((raw) => {
              const snap = snapMsToBeatGrid(params.startBMs, extractBeatGrid(raw), {
                preferDownbeat: Boolean(params.preferDownbeat),
              });
              resolved.startBMs = snap.snappedMs;
              snapInfo.trackB = snap;
            })
            .catch(() => {})
        );
      }
      await Promise.all(fetches);
    }

    return { resolved, snapInfo };
  }

  server.tool(
    'get_track_dj_brief',
    'Get a compact (<2KB) AI DJ intelligence brief for a Spotify track (defaults to currently playing track): BPM, Camelot harmonic key, compatible keys, mixability, section map aggregated with 3-band waveform energy (low/mid/high), auto-labeled cue points (intro, vocal, drum_break, drop_peak, breakdown, outro), and bar-aligned synced lyrics for Wordplay planning.',
    {
      uri: z
        .string()
        .optional()
        .describe('Spotify track URI (e.g. "spotify:track:..."). Omit to analyze the currently playing track.'),
      includeLyrics: z
        .boolean()
        .default(true)
        .describe('Include millisecond-synced lyrics aligned with bar numbers for Wordplay and vocal-clash detection.'),
      maxLyricLines: z
        .number()
        .int()
        .min(10)
        .max(300)
        .default(120)
        .describe('Maximum number of synced lyric lines to include (default 120).'),
    },
    async ({ uri, includeLyrics, maxLyricLines }) => {
      try {
        const raw = await bridge.call(
          'dj_fetch_track_raw',
          { uri, includeAudioAnalysis: true, includeLyrics, includeWaveform: true },
          25000
        );
        return okResult(buildTrackDjBrief(raw, { includeLyrics, maxLyricLines }));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'analyze_dj_transition',
    'Deeply analyze how to mix Track A into Track B like a real DJ. Combines Spotify native beatmatch candidates (with exact speed shift ratio) and local DSP feature matching across 4-bar windows: harmonic Camelot & BPM/double-time score, Top same-instrument/same-chord timbre+pitch anchors, Top same-groove/drum-break switch windows, vocal-free clean mix zones, shared-word Wordplay hooks, synced lyrics, and the full native DJ style catalog.',
    {
      trackAUri: z.string().min(1).describe('Outgoing track URI (Track A, "spotify:track:...").'),
      trackBUri: z.string().min(1).describe('Incoming track URI (Track B, "spotify:track:...").'),
      includeLyrics: z
        .boolean()
        .default(true)
        .describe('Include bar-aligned synced lyrics for both tracks to design Wordplay transitions.'),
      topMatches: z
        .number()
        .int()
        .min(1)
        .max(10)
        .default(5)
        .describe('Number of top DSP switch anchors per category to return (default 5).'),
    },
    async ({ trackAUri, trackBUri, includeLyrics, topMatches }) => {
      try {
        const [rawA, rawB, nativeCandidates] = await Promise.all([
          bridge.call(
            'dj_fetch_track_raw',
            { uri: trackAUri, includeAudioAnalysis: true, includeLyrics, includeWaveform: true },
            25000
          ),
          bridge.call(
            'dj_fetch_track_raw',
            { uri: trackBUri, includeAudioAnalysis: true, includeLyrics, includeWaveform: true },
            25000
          ),
          bridge.call('dj_get_native_transition_candidates', { trackAUri, trackBUri }, 20000).catch(() => null),
        ]);
        return okResult(analyzeDjTransition(rawA, rawB, nativeCandidates, { includeLyrics, topMatches }));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'preview_dj_transition',
    'Audition a true dual-deck beatmatched transition live through Spotify’s native C++ mixing engine (without modifying any playlist). Supports Spotify auto/long transitions OR fully custom cue points (startAMs/startBMs, beat-snapped), durationBars/durationMs, beatmatch toggle, and native presets/EQ/Filter FX/Echo/Reverb/Looping (including HalvingEnd 4->2->1->1/2 beat build-up). Use action="stop" to restore prior playback.',
    {
      action: z
        .enum(['play', 'stop', 'status'])
        .default('play')
        .describe('Action: "play" to start preview, "stop" to stop and restore playback, "status" to inspect progress.'),
      trackAUri: z.string().optional().describe('Outgoing track URI (required when action="play").'),
      trackBUri: z.string().optional().describe('Incoming track URI (required when action="play").'),
      contextUri: z.string().optional().describe('Optional playlist/context URI for preview context.'),
      mode: z
        .enum(['auto', 'long'])
        .default('auto')
        .describe('Baseline Spotify transition: "auto" (standard) or "long" (extended beatmatched blend).'),
      startAMs: z.number().int().min(0).optional().describe('Custom overlap start in Track A (ms).'),
      startBMs: z.number().int().min(0).optional().describe('Custom overlap entry in Track B (ms).'),
      snapToBeat: z
        .boolean()
        .default(true)
        .describe('Automatically snap custom startAMs/startBMs to the nearest beat grid point (default true).'),
      preferDownbeat: z
        .boolean()
        .default(false)
        .describe('When snapping, prefer bar downbeats (beat 1) instead of any beat.'),
      durationBars: z
        .number()
        .int()
        .min(1)
        .max(32)
        .optional()
        .describe('Custom overlap length in bars (e.g. 2, 4, 8, 16).'),
      durationMs: z
        .number()
        .int()
        .min(500)
        .max(35000)
        .optional()
        .describe('Custom overlap length in milliseconds (500..35000).'),
      beatmatch: z
        .boolean()
        .optional()
        .describe('Force beatmatch tempo sync on (true) or off (false). Omit for Spotify auto.'),
      preset: styleValueSchema.describe(
        'Native DJ preset name (e.g. "BassSwap", "EqSwap", "EchoCut", "ReverbRiserCut", "BassSwapFilterIn", "SimpleCut", "Dissolve", "Surge", "Afterglow").'
      ),
      volumeStyle: styleValueSchema.describe(
        'Optional volume curve override (e.g. "CrossShape", "Crossfade", "FullOverlap", "Cut", "SlowInSlowOut", "FastInAtStartSlowOut").'
      ),
      eqStyle: styleValueSchema.describe(
        'Optional 3-band EQ override (e.g. "BassSwap", "BassSwapAtEnd", "BassCuts", "EqSwap", "MidSwap", "HiSwap", "NoBass").'
      ),
      filterFxStyle: styleValueSchema.describe(
        'Optional Filter/FX override (e.g. "Echo", "Reverb", "Riser", "FilterIn", "FilterOut", "LowPassFilterIn", "LowPassFilterOut", "FilterInLowPassFilterOut", "NoiseOutEnd").'
      ),
      tailFxStyle: styleValueSchema.describe(
        'Optional Echo/Reverb tail override (e.g. "ReverbOutEnd", "EchoHalfOutEnd", "Echo1CutEnd", "Delay3QOutEnd").'
      ),
      loopingStyle: styleValueSchema.describe(
        'Optional outgoing loop style (e.g. "OneBeat", "TwoBeat", "FourBeat", "EightBeat", "SixteenBeat", "HalvingEnd").'
      ),
      jogwheelStyle: styleValueSchema.describe(
        'Optional CDJ jogwheel turntable FX on outgoing Track A: "Spinback1Beat", "Spinback2Beat", "Spinback4Beat", "VinylStop1BeatEarly", "VinylStop1BeatMid", "VinylStop1BeatEnd", "VinylStop4Beat" (aliases: "spinback", "vinyl_brake").'
      ),
      curveTemplate: curveTemplateSchema.describe(
        'Zero-hole club automation curve template: "hard_drum_swap" (instant 0ms low-end switch at swapAt), "hard_drum_swap_end" (full-overlap swap right on final beat drop), "instant_low_takeover" (keep Track B drums 100% intact from beat 1), "clean_cut_echo" (echo tail + clean cut).'
      ),
      swapAt: z
        .number()
        .min(0.05)
        .max(0.98)
        .optional()
        .describe('Normalized position 0.05..0.98 for curveTemplate switch point (default 0.5).'),
      customCurves: customCurvesSchema.describe(
        'Optional point-by-point custom automation curves for Volume, 3-band EQ (low/mid/high), Filter, and FX.'
      ),
    },
    async (params) => {
      try {
        if (params.action !== 'play') {
          return okResult(await bridge.call('dj_preview_transition', { action: params.action }, 15000));
        }
        const { resolved, snapInfo } = await resolveRecipeRpcParams(params);
        const res = await bridge.call('dj_preview_transition', resolved, 25000);
        return okResult({
          ...res,
          beatSnap: Object.keys(snapInfo).length ? snapInfo : undefined,
          summary: formatNativeTransitionSummary(res.recipe),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'set_playlist_mix',
    'Control Spotify native Mixed Playlist mode and program custom dual-deck DJ transitions between adjacent tracks in a playlist (great for building full AI Mixtapes or a continuous Live AI DJ Session playlist). Actions: "enable", "disable", "set_transition", "get_transition", "play_transition".',
    {
      playlistUri: z.string().min(1).describe('Target playlist URI (e.g. "spotify:playlist:...").'),
      action: z
        .enum(['enable', 'disable', 'set_transition', 'get_transition', 'play_transition'])
        .describe('Mix action to perform on the playlist.'),
      itemUid: z
        .string()
        .optional()
        .describe('Row UID of Track A inside the playlist (from get_playlist_tracks / batch_analyze_playlist_dj).'),
      trackAUri: z.string().optional().describe('URI of Track A (used to auto-resolve itemUid if omitted).'),
      trackBUri: z.string().optional().describe('URI of Track B (adjacent next track).'),
      mode: z
        .enum(['auto', 'long', 'reset_auto'])
        .default('auto')
        .describe('For set_transition: "auto", "long", or "reset_auto" to clear custom transition back to Spotify auto.'),
      startAMs: z.number().int().min(0).optional().describe('Custom overlap start in Track A (ms).'),
      startBMs: z.number().int().min(0).optional().describe('Custom overlap entry in Track B (ms).'),
      snapToBeat: z.boolean().default(true).describe('Snap custom startAMs/startBMs to nearest beat (default true).'),
      preferDownbeat: z.boolean().default(false).describe('Prefer bar downbeats when snapping.'),
      durationBars: z.number().int().min(1).max(32).optional().describe('Custom overlap length in bars.'),
      durationMs: z.number().int().min(500).max(35000).optional().describe('Custom overlap length in ms (500..35000).'),
      beatmatch: z.boolean().optional().describe('Force beatmatch on (true) or off (false).'),
      preset: styleValueSchema.describe('Native DJ preset name (e.g. "BassSwap", "EchoCut", "ReverbRiserCut", "Dissolve").'),
      volumeStyle: styleValueSchema.describe('Optional volume curve override.'),
      eqStyle: styleValueSchema.describe('Optional 3-band EQ override.'),
      filterFxStyle: styleValueSchema.describe('Optional Filter/FX override.'),
      tailFxStyle: styleValueSchema.describe('Optional Echo/Reverb tail override.'),
      loopingStyle: styleValueSchema.describe('Optional looping style (e.g. "FourBeat", "HalvingEnd").'),
      jogwheelStyle: styleValueSchema.describe(
        'Optional CDJ jogwheel turntable FX on outgoing Track A: "Spinback1Beat", "Spinback2Beat", "Spinback4Beat", "VinylStop1BeatEarly", "VinylStop1BeatMid", "VinylStop1BeatEnd", "VinylStop4Beat".'
      ),
      curveTemplate: curveTemplateSchema.describe(
        'Zero-hole club automation curve template ("hard_drum_swap", "hard_drum_swap_end", "instant_low_takeover", "clean_cut_echo").'
      ),
      swapAt: z
        .number()
        .min(0.05)
        .max(0.98)
        .optional()
        .describe('Normalized switch point 0.05..0.98 for curveTemplate (default 0.5).'),
      customCurves: customCurvesSchema.describe(
        'Optional point-by-point custom automation curves for Volume, 3-band EQ, Filter, and FX.'
      ),
    },
    async (params) => {
      try {
        if (params.action === 'enable' || params.action === 'disable' || params.action === 'get_transition' || params.action === 'play_transition') {
          const res = await bridge.call('dj_set_playlist_mix', params, 25000);
          if (res.transition) {
            return okResult({ ...res, summary: formatNativeTransitionSummary(res.transition) });
          }
          return okResult(res);
        }
        const { resolved, snapInfo } = await resolveRecipeRpcParams(params);
        const res = await bridge.call('dj_set_playlist_mix', resolved, 25000);
        return okResult({
          ...res,
          beatSnap: Object.keys(snapInfo).length ? snapInfo : undefined,
          summary: res.recipe ? formatNativeTransitionSummary(res.recipe) : undefined,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'dj_live_switch',
    'Immediately switch playback right now with DJ-style smoothing, optional cue-point drop (e.g. drop straight into a chorus/Wordplay hook), and optional AI DJ voiceover handoff (pre-synthesized via the configured OpenAI-compatible TTS endpoint, local audioPath, or audioBase64 so there is zero dead air). Mode "smooth_fade" executes a millisecond-precision volume ramp + optional real-time 6-band EQ sweep, jumps to startAtMs, and smoothly fades back in while safely restoring original volume & EQ. Mode "crossfade" triggers Spotify native crossfade.',
    {
      targetUri: z.string().min(1).describe('Spotify track URI to switch to.'),
      contextUri: z.string().optional().describe('Optional playlist/album context URI to play within.'),
      mode: z
        .enum(['smooth_fade', 'crossfade'])
        .default('smooth_fade')
        .describe('"smooth_fade" (exact cue drop + curve + EQ sweep) or "crossfade" (native Spotify crossfade).'),
      startAtMs: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe('Exact millisecond cue point to drop into inside targetUri (default 0).'),
      fadeOutMs: z
        .number()
        .int()
        .min(0)
        .max(10000)
        .default(1800)
        .describe('Fade-out duration in ms (default 1800, max 10000).'),
      fadeInMs: z
        .number()
        .int()
        .min(0)
        .max(10000)
        .default(1500)
        .describe('Fade-in duration in ms (default 1500, max 10000).'),
      curve: z
        .enum(['scurve', 'linear', 'exp'])
        .default('scurve')
        .describe('Volume fade curve shape (default "scurve").'),
      eqSweep: z
        .enum(['none', 'bass_cut', 'low_pass', 'high_pass'])
        .default('none')
        .describe('Optional real-time 6-band EQ sweep during fade-out and release during fade-in.'),
      crossfadeMs: z
        .number()
        .int()
        .min(1000)
        .max(12000)
        .default(5000)
        .describe('Native crossfade duration when mode="crossfade" (1000..12000ms).'),
      voiceover: z
        .object({
          text: z.string().min(1).max(2000).optional().describe('DJ handoff script synthesized via configured TTS endpoint before switching.'),
          audioPath: z.string().min(1).optional().describe('Pre-rendered local audio file path (.mp3/.wav/.ogg/.m4a).'),
          audioBase64: z.string().min(1).optional().describe('Inline base64 audio payload.'),
          useSpeechSynthesis: z.boolean().optional().describe('Use Chromium window.speechSynthesis fallback instead of TTS endpoint.'),
          timing: z
            .enum(['before_switch', 'during_switch', 'after_switch'])
            .default('during_switch')
            .describe('"before_switch" (speak then switch), "during_switch" (talk across the switch over Track B intro, default), or "after_switch" (switch then speak).'),
          switchDelayMs: z
            .number()
            .int()
            .min(0)
            .max(15000)
            .optional()
            .describe('When timing="during_switch", delay in ms after voiceover begins before switching tracks (default min(1800ms, 45% of voiceover)).'),
          duckVolume: z.number().min(0).max(1).default(0.5).describe('Music volume multiplier while ducked (0..1; always duck, adapt per track density/loudness — e.g. 0.58–0.68 quiet/sparse intros, 0.45–0.55 standard grooves, 0.35–0.45 dense/loud drops; default 0.5).'),
          duckFadeInMs: z.number().int().min(0).max(5000).default(900).describe('Smooth S-curve duck fade-down duration in ms (default 900).'),
          duckFadeOutMs: z.number().int().min(0).max(5000).default(1400).describe('Smooth S-curve duck fade-up restore duration in ms (default 1400).'),
          duckSingAlong: z.boolean().default(false).describe('Also temporarily dip Track vocals via SingAlongAPI while speaking.'),
          duckMidEq: z.boolean().default(false).describe('Also carve 1kHz/2.4kHz mid pocket while speaking.'),
          radioFx: z.enum(['none', 'warm', 'broadcast']).default('none').describe('Optional Web Audio voice EQ/compressor chain: "none" (raw native voice, default), "warm", or "broadcast".'),
          voiceVolume: z.number().min(0.05).max(2.0).default(1.0).describe('Voiceover output gain (0.05..2.0, default 1.0).'),
          maxDurationMs: z.number().int().min(2000).max(120000).default(35000).describe('Safety cap in ms to auto-abort runaway/looping TTS audio before playback (default 35000).'),
          skipSanityCheck: z.boolean().default(false).describe('Disable text-length vs audio-duration runaway loop check (default false).'),
          ttsBaseUrl: z.string().optional().describe('Optional per-call OpenAI-compatible TTS base URL override.'),
          ttsApiKey: z.string().optional().describe('Optional per-call TTS Bearer API key override.'),
          ttsModel: z.string().optional().describe('Optional per-call TTS model override.'),
          ttsVoice: z.string().optional().describe('Optional per-call TTS voice override.'),
          ttsFormat: z.enum(['mp3', 'wav', 'opus', 'aac', 'flac']).optional().describe('Optional per-call audio format override.'),
          ttsSpeed: z.number().min(0.25).max(4.0).optional().describe('Optional per-call TTS speech rate override.'),
          ttsInstructions: z.string().max(1000).optional().describe('Optional style instructions (e.g. gpt-4o-mini-tts).'),
        })
        .optional()
        .describe('Optional AI DJ transition voiceover synchronized with the live switch.'),
    },
    async (params) => {
      try {
        let forwardParams = { ...params };
        let ttsMeta = null;

        if (params.voiceover) {
          const resolved = await resolveVoiceoverAudio(params.voiceover);
          const {
            audioPath: _ap,
            ttsBaseUrl: _u,
            ttsApiKey: _k,
            ttsModel: _m,
            ttsVoice: _v,
            ttsFormat: _f,
            ttsSpeed: _s,
            ttsInstructions: _i,
            ...voClientParams
          } = params.voiceover;
          forwardParams = {
            ...params,
            voiceover: {
              ...voClientParams,
              ...(resolved.audioBase64 ? { audioBase64: resolved.audioBase64 } : {}),
            },
          };
          ttsMeta = {
            source: resolved.source,
            bytes: resolved.bytes,
            ...(resolved.latencyMs !== undefined ? { synthLatencyMs: resolved.latencyMs } : {}),
            ...(resolved.endpoint ? { endpoint: resolved.endpoint } : {}),
            ...(resolved.voice ? { voice: resolved.voice } : {}),
          };
        }

        const extraVoMs = params.voiceover?.timing === 'before_switch' ? 45000 : 8000;
        const timeoutMs = Math.max(20000, (params.fadeOutMs || 0) + (params.fadeInMs || 0) + 12000 + extraVoMs);
        const res = await bridge.call('dj_live_switch', forwardParams, timeoutMs);
        return okResult(ttsMeta ? { ...res, tts: ttsMeta } : res);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'dj_voiceover',
    'Synthesize, preview, speak, or schedule AI DJ voiceovers directly over Spotify Desktop playback using smooth 50Hz S-curve music ducking (probing PlaybackService.duck where supported and automatically falling back on Desktop builds where it is stubbed to NOT_AVAILABLE), optional SingAlong vocal-stem attenuation + mid-EQ vocal pocket, raw native Web Audio playback (with optional warm/broadcast FX), an automatic runaway-loop duration gate, and an in-Spotify 1-click Stop pill. Works with ANY OpenAI-compatible POST /v1/audio/speech TTS endpoint, pre-rendered audioPath, inline audioBase64, or browser speechSynthesis. Recommended safe workflow: call action="synthesize" first to save & audition/verify the audio clip, then pass the exact verified audioPath to action="speak"|"schedule" or dj_live_switch(voiceover={ audioPath }).',
    {
      action: z
        .enum(['speak', 'schedule', 'synthesize', 'stop', 'cancel', 'status', 'duck'])
        .default('speak')
        .describe('"synthesize" (generate & save TTS clip to disk for preview/verification WITHOUT playing in Spotify), "speak" (play now), "schedule" (pre-buffer & trigger at interlude ms / track entry / delay), "stop" (stop active voiceover & restore ducking), "cancel" (cancel scheduled jobs), "status" (inspect TTS config, active/scheduled voiceovers, ducking & WASAPI state), or "duck" (manual music ducking start/stop).'),
      savePath: z
        .string()
        .min(1)
        .optional()
        .describe('For action="synthesize": optional output file path (defaults to ~/.spicetify-mcp/voiceover-cache/vo-<ts>.<ext>).'),
      text: z
        .string()
        .min(1)
        .max(2000)
        .optional()
        .describe('Voiceover script to synthesize via configured OpenAI-compatible TTS endpoint (or browser speechSynthesis when useSpeechSynthesis=true).'),
      audioPath: z
        .string()
        .min(1)
        .optional()
        .describe('Local audio file path (.mp3/.wav/.ogg/.m4a/.flac, <=5 MB) to play directly without calling a TTS server.'),
      audioBase64: z.string().min(1).optional().describe('Inline base64-encoded audio payload (<=5 MB raw).'),
      useSpeechSynthesis: z
        .boolean()
        .default(false)
        .describe('Zero-setup fallback using Chromium window.speechSynthesis when no TTS server or audio file is provided.'),
      speechVoice: z.string().optional().describe('Voice name/lang substring when useSpeechSynthesis=true.'),
      speechLang: z.string().optional().describe('BCP-47 language tag (e.g. "en-US", "zh-CN") when useSpeechSynthesis=true.'),
      speechRate: z.number().min(0.5).max(2.0).optional().describe('Speech rate when useSpeechSynthesis=true.'),
      speechPitch: z.number().min(0.5).max(2.0).optional().describe('Speech pitch when useSpeechSynthesis=true.'),
      // Smooth music ducking & mixing controls
      duck: z.boolean().default(true).describe('Smoothly duck Spotify music while speaking (default true).'),
      duckAction: z.enum(['start', 'stop']).optional().describe('For action="duck": "start" or "stop" music ducking.'),
      duckVolume: z.number().min(0).max(1).default(0.5).describe('Music volume multiplier while ducked (0.0..1.0; always keep duck=true and adapt depth to track loudness/density — e.g. 0.58–0.68 quiet/ambient intros, 0.45–0.55 normal grooves/interludes, 0.35–0.45 loud/dense drops; default 0.5).'),
      duckFadeInMs: z.number().int().min(0).max(5000).default(900).describe('Smooth S-curve fade-down duration into ducking (ms, default 900).'),
      duckFadeOutMs: z.number().int().min(0).max(5000).default(1400).describe('Smooth S-curve fade-up duration restoring music after voiceover ends (ms, default 1400).'),
      fadeMs: z.number().int().min(0).max(5000).optional().describe('Alias fade duration in ms for action="duck".'),
      duckSingAlong: z
        .boolean()
        .default(false)
        .describe('Temporarily attenuate the track’s vocal stem via Spotify SingAlongAPI while speaking (great for talking over sung sections).'),
      singAlongVocalVolume: z
        .number()
        .min(0)
        .max(1)
        .default(0.15)
        .describe('Target SingAlong vocal stem level when duckSingAlong=true (default 0.15).'),
      duckMidEq: z
        .boolean()
        .default(false)
        .describe('Temporarily carve 1kHz/2.4kHz mids on EqualizerAPI while speaking so voice cuts cleanly through dense mixes.'),
      radioFx: z
        .enum(['none', 'warm', 'broadcast'])
        .default('none')
        .describe('Optional Web Audio voice FX chain: "none" (raw native voice playback, default), "warm" (85Hz HPF + low warmth), or "broadcast" (HPF + warmth + 3.2kHz clarity + compressor).'),
      voiceVolume: z.number().min(0.05).max(2.0).default(1.0).describe('Voiceover output gain multiplier (0.05..2.0, default 1.0).'),
      maxDurationMs: z
        .number()
        .int()
        .min(2000)
        .max(120000)
        .default(35000)
        .describe('Safety cap in ms to auto-abort runaway/looping TTS audio before playback (default 35000).'),
      skipSanityCheck: z
        .boolean()
        .default(false)
        .describe('Disable text-length vs audio-duration runaway loop check (default false).'),
      awaitCompletion: z
        .boolean()
        .default(false)
        .describe('For action="speak": if true, wait until voiceover finishes and music restores before returning (default false).'),
      // Interlude / upcoming-track scheduler params (action="schedule")
      triggerAtProgressMs: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('For action="schedule": fire when current track (or targetTrackUri) reaches this millisecond timestamp (e.g. start of instrumental interlude).'),
      targetTrackUri: z
        .string()
        .optional()
        .describe('For action="schedule" with triggerAtProgressMs: track URI to watch (defaults to currently playing track).'),
      triggerOnTrackUri: z
        .string()
        .optional()
        .describe('For action="schedule": fire when Spotify transitions to this upcoming track URI (great for Mixed Playlist / Set Switch intros).'),
      offsetMs: z
        .number()
        .int()
        .min(0)
        .max(60000)
        .default(300)
        .describe('For action="schedule" with triggerOnTrackUri: delay into the incoming track before speaking (ms, default 300).'),
      delayMs: z
        .number()
        .int()
        .min(0)
        .max(600000)
        .optional()
        .describe('For action="schedule": fire after a fixed wall-clock delay in ms.'),
      windowMs: z
        .number()
        .int()
        .min(500)
        .max(120000)
        .optional()
        .describe('Optional target interlude/intro window length in ms to report fitsWindow / overflowMs diagnostics.'),
      ttlMs: z
        .number()
        .int()
        .min(5000)
        .max(3600000)
        .optional()
        .describe('For action="schedule": expiration TTL in ms (default 900000 = 15 min).'),
      jobId: z.string().optional().describe('Scheduled job ID to cancel when action="cancel" (omit to cancel all).'),
      cancelScheduled: z.boolean().default(false).describe('For action="stop": also cancel all pending scheduled voiceovers.'),
      label: z.string().max(120).optional().describe('Optional human-readable label for status tracking.'),
      // Pluggable OpenAI-compatible TTS overrides (optional; defaults come from SPICETIFY_MCP_TTS_* env or ~/.spicetify-mcp/config.json)
      ttsBaseUrl: z
        .string()
        .optional()
        .describe('OpenAI-compatible TTS base URL override (e.g. "http://127.0.0.1:8880", "https://api.openai.com/v1").'),
      ttsApiKey: z.string().optional().describe('Bearer API key override for the TTS endpoint.'),
      ttsModel: z.string().optional().describe('TTS model name override (e.g. "tts-1", "gpt-4o-mini-tts", "qwen3-tts").'),
      ttsVoice: z.string().optional().describe('TTS voice identifier override.'),
      ttsFormat: z.enum(['mp3', 'wav', 'opus', 'aac', 'flac']).optional().describe('Requested TTS response format override.'),
      ttsSpeed: z.number().min(0.25).max(4.0).optional().describe('TTS speech speed override (0.25..4.0).'),
      ttsInstructions: z.string().max(1000).optional().describe('Optional style prompt for endpoints supporting instructions (e.g. gpt-4o-mini-tts).'),
      ttsTimeoutMs: z.number().int().min(3000).max(180000).optional().describe('HTTP timeout for TTS synthesis in ms (default 60000).'),
    },
    async (params) => {
      try {
        const { action } = params;

        if (action === 'status') {
          const ttsConfig = maskTtsConfigForDisplay(resolveTtsConfig(params));
          const res = await bridge.call('dj_voiceover', { action: 'status' }, 10000);
          return okResult({ ...res, ttsConfig });
        }

        if (action === 'stop' || action === 'cancel' || action === 'duck') {
          const res = await bridge.call('dj_voiceover', params, 15000);
          return okResult(res);
        }

        if (action === 'synthesize') {
          if (!params.text && !params.audioBase64 && !params.audioPath) {
            throw new Error('action="synthesize" requires text (or audioBase64/audioPath).');
          }
          const resolved = await resolveVoiceoverAudio(params);
          const saved = await saveVoiceoverToFile(resolved, params.savePath);
          return okResult({
            ok: true,
            action: 'synthesize',
            audioPath: saved.audioPath,
            bytes: saved.bytes,
            mimeType: resolved.mimeType || null,
            ...(resolved.reportedDurationMs ? { durationMs: resolved.reportedDurationMs } : {}),
            tts: {
              source: resolved.source,
              ...(resolved.latencyMs !== undefined ? { synthLatencyMs: resolved.latencyMs } : {}),
              ...(resolved.endpoint ? { endpoint: resolved.endpoint } : {}),
              ...(resolved.model ? { model: resolved.model } : {}),
              ...(resolved.voice ? { voice: resolved.voice } : {}),
              ...(resolved.speed !== undefined ? { speed: resolved.speed } : {}),
            },
            tip: 'Preview/verify audioPath first, then pass audioPath directly to dj_voiceover(action="speak"|"schedule") or dj_live_switch(voiceover={ audioPath }) for deterministic playback.',
          });
        }

        // action === 'speak' or 'schedule': resolve/synthesize audio on Node server first
        const resolved = await resolveVoiceoverAudio(params);
        const {
          audioPath: _ap,
          savePath: _sp,
          ttsBaseUrl: _u,
          ttsApiKey: _k,
          ttsModel: _m,
          ttsVoice: _v,
          ttsFormat: _f,
          ttsSpeed: _s,
          ttsInstructions: _i,
          ttsTimeoutMs: _t,
          ...clientParams
        } = params;

        const timeoutMs = action === 'speak' && params.awaitCompletion ? 90000 : 25000;
        const res = await bridge.call(
          'dj_voiceover',
          {
            ...clientParams,
            ...(resolved.audioBase64 ? { audioBase64: resolved.audioBase64 } : {}),
          },
          timeoutMs
        );

        return okResult({
          ...res,
          tts: {
            source: resolved.source,
            bytes: resolved.bytes,
            ...(resolved.latencyMs !== undefined ? { synthLatencyMs: resolved.latencyMs } : {}),
            ...(resolved.endpoint ? { endpoint: resolved.endpoint } : {}),
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(resolved.voice ? { voice: resolved.voice } : {}),
            ...(resolved.audioPath ? { audioPath: resolved.audioPath } : {}),
          },
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'dj_audio_console',
    'Inspect or control Spotify’s live audio console: global Crossfade (0-12000ms), Automix, Gapless, real-time 6-band Equalizer (60Hz-15kHz) with smooth sweeps, SingAlong real-time vocal stem removal (enable/disable + vocalVolume 0..1), Private Session (avoid polluting listening history during DJ auditions), audio quality / volume normalization / autoplay, and live codec/bitrate/loudness telemetry.',
    {
      action: z
        .enum(['get', 'set'])
        .default('get')
        .describe('"get" to inspect current audio, vocal stem, private session, quality & EQ settings, "set" to modify them.'),
      crossfade: z.boolean().optional().describe('Enable or disable global Spotify crossfade.'),
      crossfadeMs: z.number().int().min(0).max(12000).optional().describe('Global crossfade duration in ms (0..12000).'),
      automix: z.boolean().optional().describe('Enable or disable global Spotify Automix (keep false when playing Mixed Playlists).'),
      gapless: z.boolean().optional().describe('Enable or disable gapless playback.'),
      singAlongEnabled: z
        .boolean()
        .optional()
        .describe('Enable or disable Spotify SingAlong real-time vocal attenuation (Karaoke stem mode).'),
      vocalVolume: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe('Real-time vocal stem volume 0.0..1.0 when SingAlong is enabled (0.1=deep vocal cut, 0.25=reduced, 1.0=full vocals).'),
      privateSession: z
        .boolean()
        .optional()
        .describe('Enable or disable Private Session (Incognito) so DJ test plays do not pollute listening stats/recommendations.'),
      streamingQuality: z
        .number()
        .int()
        .min(0)
        .max(5)
        .optional()
        .describe('Streaming quality tier (0=auto, 1=low, 2=normal, 3=high, 4=very high, 5=lossless if eligible).'),
      normalizeVolume: z.boolean().optional().describe('Enable or disable volume normalization.'),
      autoPlay: z.boolean().optional().describe('Enable or disable autoplay similar songs when music ends.'),
      eqEnabled: z.boolean().optional().describe('Enable or disable the 6-band Equalizer.'),
      eqPreset: z
        .string()
        .optional()
        .describe('Equalizer preset key (e.g. "flat", "bassBooster", "bassReducer", "electronic", "hipHop", "vocalBooster").'),
      eqBands: z
        .object({
          hz60: z.number().min(-12).max(12).optional(),
          hz150: z.number().min(-12).max(12).optional(),
          hz400: z.number().min(-12).max(12).optional(),
          hz1000: z.number().min(-12).max(12).optional(),
          hz2400: z.number().min(-12).max(12).optional(),
          hz15000: z.number().min(-12).max(12).optional(),
        })
        .optional()
        .describe('Individual 6-band EQ gains in dB (-12 to +12).'),
      eqSweepMs: z
        .number()
        .int()
        .min(0)
        .max(10000)
        .default(0)
        .describe('Optional duration in ms to smoothly sweep EQ bands to their target values (default 0 = instant).'),
    },
    async (params) => {
      const timeoutMs = Math.max(15000, (params.eqSweepMs || 0) + 10000);
      return invoke('dj_audio_console', params, timeoutMs);
    }
  );

  server.tool(
    'batch_analyze_playlist_dj',
    'Rapidly scan an entire playlist (or "liked" for Liked Songs) to inspect every track’s BPM, musical key, Camelot code, mixability, and adjacent pair flow scores — enabling the AI DJ to plan harmonic setlists and pinpoint rough transitions.',
    {
      playlistUri: z.string().min(1).describe('Playlist URI (e.g. "spotify:playlist:...") or "liked".'),
      offset: z.number().int().min(0).default(0).describe('Starting track index (default 0).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(50)
        .describe('Number of tracks to scan (default 50, max 100).'),
    },
    async ({ playlistUri, offset, limit }) => {
      try {
        const res = await bridge.call('dj_batch_playlist_features', { playlistUri, offset, limit }, 30000);
        return okResult(analyzePlaylistDjArc(res.playlist, res.tracks));
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'render_dj_waveform',
    'Render Spotify’s 50Hz 3-band RGB DJ waveform (blue=lows/kick, orange=mids/vocals, white=highs) as a crisp PNG image returned natively via MCP so multimodal LLMs can VISUALLY inspect kick transients, drum breaks, vocal strips, and Volume/EQ/Filter automation curves before firing a transition. Mode "track" renders a single track overview (or zoomed window); mode "transition" renders a beat-aligned dual-deck transition microscope with automatic Drum-Hole & Vocal-Clash diagnostics.',
    {
      mode: z
        .enum(['track', 'transition'])
        .optional()
        .describe('"track" (single track overview) or "transition" (dual-deck aligned overlap). Defaults to "transition" if trackBUri is provided, else "track".'),
      trackAUri: z
        .string()
        .optional()
        .describe('Track URI (or outgoing Track A in transition mode). Omit in "track" mode to render the currently playing track.'),
      trackBUri: z
        .string()
        .optional()
        .describe('Incoming Track B URI (required in "transition" mode).'),
      startMs: z.number().int().min(0).optional().describe('Optional start ms when mode="track" to zoom into a region.'),
      endMs: z.number().int().min(0).optional().describe('Optional end ms when mode="track" to zoom into a region.'),
      startAMs: z.number().int().min(0).optional().describe('Custom overlap start in Track A (ms) for mode="transition".'),
      startBMs: z.number().int().min(0).optional().describe('Custom overlap entry in Track B (ms) for mode="transition".'),
      durationBars: z.number().int().min(1).max(32).optional().describe('Overlap length in bars for mode="transition".'),
      durationMs: z.number().int().min(500).max(35000).optional().describe('Overlap length in ms for mode="transition".'),
      beatmatch: z.boolean().optional().describe('Force beatmatch on/off for mode="transition".'),
      preset: styleValueSchema.describe('Preset name for mode="transition" curve preview.'),
      volumeStyle: styleValueSchema.describe('Volume style override for curve preview.'),
      eqStyle: styleValueSchema.describe('EQ style override for curve preview.'),
      filterFxStyle: styleValueSchema.describe('Filter FX style override for curve preview.'),
      curveTemplate: curveTemplateSchema.describe('Zero-hole curve template to preview on top of the 3-band waveforms.'),
      swapAt: z.number().min(0.05).max(0.98).optional().describe('Normalized switch point 0.05..0.98 for curveTemplate.'),
      customCurves: customCurvesSchema.describe('Custom point-by-point automation curves to preview on the waveform.'),
      leadBars: z.number().int().min(0).max(8).default(2).describe('Bars of lead-in and lead-out context around the overlap (default 2).'),
      savePath: z.string().optional().describe('Optional absolute file path to also save the rendered PNG image.'),
    },
    async (params) => {
      try {
        const effectiveMode = params.mode || (params.trackBUri ? 'transition' : 'track');

        if (effectiveMode === 'track') {
          const raw = await bridge.call(
            'dj_fetch_track_raw',
            { uri: params.trackAUri, includeAudioAnalysis: true, includeLyrics: true, includeWaveform: true },
            25000
          );
          const brief = buildTrackDjBrief(raw, { includeLyrics: false });
          const pngBuffer = renderTrackWaveformPng(raw, brief, {
            startMs: params.startMs ?? 0,
            endMs: params.endMs ?? null,
          });
          if (params.savePath) {
            fs.mkdirSync(path.dirname(params.savePath), { recursive: true });
            fs.writeFileSync(params.savePath, pngBuffer);
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    ok: true,
                    mode: 'track',
                    track: brief.track,
                    dj: brief.dj,
                    cuePoints: brief.cuePoints,
                    savedPath: params.savePath || null,
                    pngBytes: pngBuffer.length,
                  },
                  null,
                  2
                ),
              },
              {
                type: 'image',
                data: pngBuffer.toString('base64'),
                mimeType: 'image/png',
              },
            ],
          };
        }

        if (!params.trackAUri || !params.trackBUri) {
          return errResult('trackAUri and trackBUri are required when mode="transition".');
        }

        const [{ resolved }, rawA, rawB, nativeCandidates] = await Promise.all([
          resolveRecipeRpcParams(params),
          bridge.call(
            'dj_fetch_track_raw',
            { uri: params.trackAUri, includeAudioAnalysis: false, includeLyrics: true, includeWaveform: true },
            25000
          ),
          bridge.call(
            'dj_fetch_track_raw',
            { uri: params.trackBUri, includeAudioAnalysis: false, includeLyrics: true, includeWaveform: true },
            25000
          ),
          bridge.call('dj_get_native_transition_candidates', { trackAUri: params.trackAUri, trackBUri: params.trackBUri }, 20000).catch(() => null),
        ]);

        const briefA = buildTrackDjBrief(rawA, { includeLyrics: false });
        const briefB = buildTrackDjBrief(rawB, { includeLyrics: false });

        // Construct preview recipe matching local beatgrid math
        const base = nativeCandidates?.autoTransition || nativeCandidates?.beatmatchedCandidate || { overlap: {}, preset: { id: 1, type: 3 } };
        const gridA = extractBeatGrid(rawA).downbeatsMs;
        const gridB = extractBeatGrid(rawB).downbeatsMs;
        const startAMs = resolved.startAMs ?? base.overlap?.startAMs ?? 0;
        const startBMs = resolved.startBMs ?? base.overlap?.startBMs ?? 0;
        const durationBars = resolved.durationBars ?? base.overlap?.durationBars ?? 4;

        const measureLocal = (grid, sMs, bars) => {
          if (!grid.length || !bars) return null;
          let idx = 0, best = Infinity;
          for (let i = 0; i < grid.length; i++) {
            const d = Math.abs(grid[i] - sMs);
            if (d < best) { best = d; idx = i; }
          }
          if (idx + bars < grid.length) return grid[idx + bars] - grid[idx];
          return null;
        };

        const localDurA = measureLocal(gridA, startAMs, durationBars);
        const localDurB = measureLocal(gridB, startBMs, durationBars);
        const durationMs =
          resolved.durationMs ??
          localDurA ??
          (base.overlap?.durationBars > 0 ? Math.round((base.overlap.durationMs / base.overlap.durationBars) * durationBars) : 8000);

        let speedB = base.overlap?.speedB || 1;
        if (resolved.beatmatch === false) {
          speedB = 1;
        } else if (localDurA && localDurB) {
          const bestRatio = [localDurB / localDurA, (localDurB * 0.5) / localDurA, (localDurB * 2) / localDurA].sort(
            (a, b) => Math.abs(1 - a) - Math.abs(1 - b)
          )[0];
          if (bestRatio >= 0.85 && bestRatio <= 1.15) speedB = bestRatio;
        }

        const recipe = {
          overlap: {
            ...base.overlap,
            startAMs,
            startBMs,
            durationBars,
            durationMs,
            speedA: 1,
            speedB,
            isBeatmatched: resolved.beatmatch ?? base.overlap?.isBeatmatched ?? true,
          },
          preset: {
            ...(base.preset || { id: 1, type: 3 }),
            ...(resolved.presetId !== undefined ? { id: resolved.presetId } : {}),
            ...(resolved.volumeStyleId !== undefined ? { volumeStyleOverride: { id: resolved.volumeStyleId } } : {}),
            ...(resolved.eqStyleId !== undefined ? { eqStyleOverride: { id: resolved.eqStyleId } } : {}),
            ...(resolved.filterFxStyleId !== undefined ? { filterFxStyleOverride: { id: resolved.filterFxStyleId } } : {}),
            ...(resolved.curveOverrides || {}),
          },
        };

        // Fetch Spotify built-in style curves for accurate overlay when customCurves aren't overriding them
        const styleCurves = await bridge
          .call(
            'dj_get_style_curves',
            {
              presetId: recipe.preset.id,
              volumeStyleId: recipe.preset.volumeStyleOverride?.id,
              eqStyleId: recipe.preset.eqStyleOverride?.id,
              filterFxStyleId: recipe.preset.filterFxStyleOverride?.id,
            },
            10000
          )
          .catch(() => null);

        const resolvedCurves = {
          volumeOut: styleCurves?.volumeStyle?.fadeOutCurves || styleCurves?.volumeStyle?.out,
          volumeIn: styleCurves?.volumeStyle?.fadeInCurves || styleCurves?.volumeStyle?.in,
          eqOutLow: styleCurves?.eqStyle?.lowEqOutCurves || styleCurves?.eqStyle?.out?.low,
          eqInLow: styleCurves?.eqStyle?.lowEqInCurves || styleCurves?.eqStyle?.in?.low,
          filterOutCutoff: styleCurves?.filterFxStyle?.filterCutoffOutCurves || styleCurves?.filterFxStyle?.out?.cutoff,
          filterInCutoff: styleCurves?.filterFxStyle?.filterCutoffInCurves || styleCurves?.filterFxStyle?.in?.cutoff,
        };

        const { pngBuffer, diagnostics } = renderTransitionWaveformPng(
          rawA,
          rawB,
          briefA,
          briefB,
          recipe,
          resolvedCurves,
          { leadBars: params.leadBars ?? 2 }
        );

        if (params.savePath) {
          fs.mkdirSync(path.dirname(params.savePath), { recursive: true });
          fs.writeFileSync(params.savePath, pngBuffer);
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  mode: 'transition',
                  summary: formatNativeTransitionSummary(recipe),
                  diagnostics,
                  savedPath: params.savePath || null,
                  pngBytes: pngBuffer.length,
                },
                null,
                2
              ),
            },
            {
              type: 'image',
              data: pngBuffer.toString('base64'),
              mimeType: 'image/png',
            },
          ],
        };
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // =========================================================
  // 5. Discovery, Knowledge Graph & Personal Taste (4)
  // =========================================================

  server.tool(
    'get_recommendations',
    'Get zero-rate-limit Spotify recommendations directly from desktop internal APIs (replaces deprecated Web API /recommendations). Modes: "track_radio" (official Spotify Song Radio tracks), "similar_tracks", "similar_albums", "playlist" (recommended next tracks for an existing playlist/DJ set), or "artist_related" (similar artists graph).',
    {
      mode: z
        .enum(['track_radio', 'similar_tracks', 'similar_albums', 'playlist', 'artist_related'])
        .default('track_radio')
        .describe('Recommendation mode.'),
      trackUri: z
        .string()
        .optional()
        .describe('Seed track URI for track_radio / similar_tracks / similar_albums (defaults to currently playing track).'),
      playlistUri: z
        .string()
        .optional()
        .describe('Seed playlist URI (required when mode="playlist").'),
      artistUri: z
        .string()
        .optional()
        .describe('Seed artist URI (required when mode="artist_related").'),
      limit: z.number().int().min(1).max(50).default(20).describe('Maximum items to return (default 20, max 50).'),
      skipUris: z
        .array(z.string())
        .max(100)
        .optional()
        .describe('Optional track URIs/IDs to exclude when mode="playlist".'),
    },
    async (params) => invoke('get_recommendations', params, 25000)
  );

  server.tool(
    'get_music_info',
    'Deep entity metadata reader via Spotify internal GraphQL: inspect a "track" (playcount, full songwriter/producer/mixer credits, album/release info), an "artist" (bio stats, monthly listeners, top tracks, albums, singles, related artists, optional full discography), or an "album" (complete tracklist, playcounts, label, release date).',
    {
      type: z
        .enum(['track', 'artist', 'album'])
        .default('track')
        .describe('Entity type to inspect.'),
      uri: z
        .string()
        .optional()
        .describe('Spotify URI ("spotify:track:...", "spotify:artist:...", or "spotify:album:..."). Omit on type="track" for currently playing track.'),
      includeDiscography: z
        .boolean()
        .default(false)
        .describe('When type="artist", also fetch full chronologically sorted discography.'),
      limit: z.number().int().min(1).max(100).default(30).describe('Max tracks/releases for album or discography pagination.'),
      offset: z.number().int().min(0).default(0).describe('Pagination offset.'),
    },
    async (params) => invoke('get_music_info', params, 25000)
  );

  server.tool(
    'get_user_taste',
    'Inspect the user’s personal Spotify taste profile and listening activity: "top_content" (Top Artists & Top Tracks over short/medium/long term), "recent_history" (Spotify’s built-in short ~50-track history), "whats_new" (latest releases from followed artists), "friend_activity" (Buddy Feed), plus optional light-reference "daylist" (live time-of-day title + moodTags; tracks often repeat — treat as mood hint only) and "discover_weekly" (personalized weekly obscure gems — skews very niche, borrow at most 1–2 tracks as spice). For multi-day deduplicated play counts, daily genre logs, and skip signals, prefer get_listening_history.',
    {
      mode: z
        .enum(['top_content', 'recent_history', 'whats_new', 'friend_activity', 'daylist', 'discover_weekly'])
        .default('top_content')
        .describe('Which taste/activity feed to read ("daylist" and "discover_weekly" are light-reference feeds).'),
      timeRange: z
        .enum(['short_term', 'medium_term', 'long_term'])
        .default('short_term')
        .describe('Time horizon when mode="top_content" (default "short_term").'),
      limit: z.number().int().min(1).max(50).default(20).describe('Maximum entries to return (default 20, max 50).'),
    },
    async (params) => invoke('get_user_taste', params, 25000)
  );

  server.tool(
    'get_listening_history',
    'Read the zero-invasion local long-term Spotify listening history recorded silently 24/7 by Spotify Desktop (persisted in IndexedDB and mirrored to a client-agnostic backup at ~/.spicetify-mcp/listening-history.json, even readable offline). Returns deduplicated track & artist play counts + early-skip counts across customizable windows (24h, 3d, 7d, 14d, 30d, all) without chronological bloat, AND/OR a per-day breakdown showing total tracks played, listening minutes, dominant genres/styles, and deduplicated tracks/artists per date. Ideal for quickly understanding the user’s real recent taste, avoiding excessive repeats, and checking live DJ session feedback.',
    {
      window: z
        .enum(['24h', '3d', '7d', '14d', '30d', 'all'])
        .default('7d')
        .describe('Time window to aggregate (default "7d"). Ignored if "date" or "days" is provided.'),
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe('Optional custom lookback window in days (1..365).'),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe('Optional single local date filter in YYYY-MM-DD format.'),
      view: z
        .enum(['summary', 'daily', 'both', 'status', 'sync', 'clear'])
        .default('summary')
        .describe('"summary" (deduplicated tracks/artists with playCount & topGenres), "daily" (per-day totals, styles & tracks), "both" (summary + daily), "status" (recorder & backup diagnostics), "sync" (force sync IndexedDB -> disk backup), or "clear" (wipe local history).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(300)
        .default(80)
        .describe('Max deduplicated tracks/artists returned per section (default 80).'),
    },
    async (params) => {
      try {
        const { window = '7d', days, date, view = 'summary', limit = 80 } = params;

        if (view === 'clear') {
          let desktopCleared = false;
          try {
            await bridge.call('get_listening_history', { action: 'clear' }, 8000);
            desktopCleared = true;
          } catch {
            // allow offline backup clear even if Spotify is closed
          }
          clearHistoryStore(historyFilePath);
          return okResult({
            ok: true,
            view: 'clear',
            desktopCleared,
            backupCleared: true,
            backupFile: historyFilePath,
          });
        }

        const diskStore = loadHistoryStore(historyFilePath);
        let mergedEvents = diskStore.events;
        let recorderStatus = null;
        let offlineBackupUsed = false;

        try {
          const live = await bridge.call('get_listening_history', { action: 'export_events' }, 15000);
          recorderStatus = live?.status || null;
          if (Array.isArray(live?.events)) {
            mergedEvents = mergeHistoryEvents(diskStore.events, live.events);
            saveHistoryStore({ ...diskStore, events: mergedEvents }, historyFilePath);
          }
        } catch {
          offlineBackupUsed = true;
        }

        if (view === 'status' || view === 'sync') {
          const earliest = mergedEvents.length ? mergedEvents[mergedEvents.length - 1] : null;
          const latest = mergedEvents.length ? mergedEvents[0] : null;
          return okResult({
            ok: true,
            view,
            synced: !offlineBackupUsed,
            backupFile: historyFilePath,
            totalStoredEvents: mergedEvents.length,
            earliestDate: earliest?.date || null,
            latestDate: latest?.date || null,
            ...(offlineBackupUsed ? { offlineBackupUsed: true } : {}),
            ...(recorderStatus ? { recorder: recorderStatus } : {}),
          });
        }

        const aggregated = aggregateListeningHistory(mergedEvents, { window, days, date, view, limit });
        return okResult({
          ok: true,
          ...aggregated,
          backupFile: historyFilePath,
          totalStoredEvents: mergedEvents.length,
          ...(offlineBackupUsed ? { offlineBackupUsed: true } : {}),
          ...(recorderStatus ? { recorder: recorderStatus } : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'manage_mix_history',
    'Lightweight cross-session AI DJ mix history stored locally at ~/.spicetify-mcp/mix-history.json (works offline). Tracks each curated mix/radio session’s theme, status ("in_progress" -> immutable "completed"), and automatically extracts & aggregates tracks, artists, and native Spotify genres from playlistUri, trackUris, and/or local listening history. Enforces a sessionToken lock so other agents/sessions cannot accidentally tamper with an active mix (unless takeover=true), permanently locks completed mixes, and automatically seals any in_progress mix as "completed" (idle_timeout) if 3 hours pass with no new tracks added.',
    {
      action: z
        .enum(['list', 'get', 'start', 'update', 'complete', 'delete'])
        .default('list')
        .describe('"list" (compact cards of past/active mixes), "get" (full mix details + tracks), "start" (begin a new in_progress mix; returns sessionToken), "update" (append tracks/chapters/notes while in_progress; adding new tracks resets the 3h idle clock), "complete" (finalize & permanently lock mix), or "delete" (remove a mix entry by mixId).'),
      mixId: z.string().optional().describe('Target mix ID (defaults to active in_progress mix for update/complete/get).'),
      sessionToken: z
        .string()
        .optional()
        .describe('Lease token returned by action="start" (required to mutate an active in_progress mix unless takeover=true).'),
      takeover: z
        .boolean()
        .default(false)
        .describe('Explicitly take ownership of an active in_progress mix from another session (issues a new sessionToken).'),
      theme: z.string().min(1).max(200).optional().describe('Mix theme / show title (required for action="start").'),
      activity: z
        .string()
        .max(120)
        .optional()
        .describe('Optional listening context (e.g. "coding", "late-night unwind", "endless radio", "workout").'),
      notes: z.string().max(1000).optional().describe('Optional curatorial notes, mood arc summary, or wrap-up notes.'),
      chapterNote: z
        .string()
        .max(400)
        .optional()
        .describe('For action="update": append a timestamped chapter/act note (great for multi-act endless radio).'),
      playlistUri: z
        .string()
        .optional()
        .describe('Optional Spotify playlist URI — plugin automatically reads all tracks, artists, and native genres.'),
      trackUris: z
        .array(z.string().min(1))
        .max(100)
        .optional()
        .describe('Track URIs to include/append — plugin automatically resolves titles, artists, and native genres.'),
      addTrackUris: z
        .array(z.string().min(1))
        .max(100)
        .optional()
        .describe('Alias for trackUris when appending tracks in action="update" or "complete".'),
      replaceTracks: z
        .boolean()
        .default(false)
        .describe('If true with playlistUri/trackUris, replace the track list snapshot rather than appending.'),
      syncFromHistory: z
        .boolean()
        .default(true)
        .describe('On action="complete" (and 3h idle auto-complete), also capture qualified plays from local listening history during the mix window (default true).'),
      idleTimeoutMinutes: z
        .number()
        .int()
        .min(15)
        .max(1440)
        .optional()
        .describe('Idle auto-complete threshold in minutes with no new tracks added (default 180 = 3 hours).'),
      autoCompletePrevious: z
        .boolean()
        .default(false)
        .describe('For action="start": automatically finalize any existing active in_progress mix before starting a new one.'),
      status: z
        .enum(['all', 'in_progress', 'completed'])
        .default('all')
        .describe('Filter for action="list" (default "all").'),
      includeTracks: z
        .boolean()
        .default(false)
        .describe('For action="list": include full track arrays (default false for compact token-saving index cards).'),
      limit: z.number().int().min(1).max(100).default(15).describe('Max mixes to return for action="list" (default 15).'),
    },
    async (params) => {
      try {
        const { action = 'list' } = params;

        // Pull latest disk history (and optionally sync live events on complete) so idle auto-complete & completion sweep stay accurate
        const getLatestHistoryEvents = async (tryLiveSync = false) => {
          const disk = loadHistoryStore(historyFilePath);
          if (!tryLiveSync) return disk.events;
          try {
            const live = await bridge.call('get_listening_history', { action: 'export_events' }, 8000);
            if (Array.isArray(live?.events)) {
              const merged = mergeHistoryEvents(disk.events, live.events);
              saveHistoryStore({ ...disk, events: merged }, historyFilePath);
              return merged;
            }
          } catch {
            // offline fallback to disk backup
          }
          return disk.events;
        };

        const resolveIncomingTracks = async ({ playlistUri, uris, historyEvents }) => {
          const mergedUris = Array.from(new Set((uris || []).map((u) => String(u || '').trim()).filter(Boolean)));
          if (!playlistUri && mergedUris.length === 0) return [];
          try {
            const res = await bridge.call(
              'resolve_tracks_for_mix',
              { playlistUri: playlistUri || null, trackUris: mergedUris },
              20000
            );
            if (Array.isArray(res?.tracks)) return res.tracks;
          } catch {
            // Offline fallback: resolve any matching URIs from local listening history cache
          }
          const byUri = new Map();
          for (const ev of historyEvents || []) {
            if (ev?.uri && !byUri.has(ev.uri)) byUri.set(ev.uri, ev);
          }
          return mergedUris.map((u) => {
            const hit = byUri.get(u);
            if (hit) {
              return {
                uri: u,
                name: hit.name,
                artists: hit.artists || [],
                genres: hit.genres || [],
                durationMs: hit.durationMs || 0,
              };
            }
            return { uri: u, name: u, artists: [] };
          });
        };

        const rawStore = loadMixHistoryStore(mixHistoryFilePath);
        const historyEvents = await getLatestHistoryEvents(action === 'complete');
        const reconciledRes = reconcileExpiredMixes(rawStore, { listeningHistoryEvents: historyEvents });
        let store = reconciledRes.store;
        if (reconciledRes.autoCompletedIds.length > 0) {
          saveMixHistoryStore(store, mixHistoryFilePath);
        }

        if (action === 'list') {
          const filtered = store.mixes.filter((m) => (params.status === 'all' ? true : m.status === params.status));
          const activeMix = store.mixes.find((m) => m.status === 'in_progress') || null;
          return okResult({
            ok: true,
            action: 'list',
            mixHistoryFile: mixHistoryFilePath,
            totalMixes: store.mixes.length,
            activeMix: activeMix ? sanitizeMixForOutput(activeMix, { includeTracks: false }) : null,
            ...(reconciledRes.autoCompletedIds.length > 0
              ? { autoCompletedIdleIds: reconciledRes.autoCompletedIds }
              : {}),
            mixes: filtered
              .slice(0, params.limit ?? 15)
              .map((m) => sanitizeMixForOutput(m, { includeTracks: Boolean(params.includeTracks) })),
          });
        }

        if (action === 'get') {
          const target = params.mixId
            ? store.mixes.find((m) => m.mixId === params.mixId)
            : store.mixes.find((m) => m.status === 'in_progress');
          if (!target) {
            return okResult({
              ok: true,
              action: 'get',
              found: false,
              mix: null,
              ...(reconciledRes.autoCompletedIds.length > 0
                ? { autoCompletedIdleIds: reconciledRes.autoCompletedIds }
                : {}),
            });
          }
          return okResult({
            ok: true,
            action: 'get',
            found: true,
            mix: sanitizeMixForOutput(target, { includeTracks: true }),
            ...(reconciledRes.autoCompletedIds.length > 0
              ? { autoCompletedIdleIds: reconciledRes.autoCompletedIds }
              : {}),
          });
        }

        if (action === 'delete') {
          const del = deleteMix(store, params.mixId);
          if (del.deleted) saveMixHistoryStore(del.store, mixHistoryFilePath);
          return okResult({
            ok: true,
            action: 'delete',
            mixId: params.mixId,
            deleted: del.deleted,
            remainingMixes: del.store.mixes.length,
          });
        }

        const combinedUris = [...(params.trackUris || []), ...(params.addTrackUris || [])];

        if (action === 'start') {
          const tracks = await resolveIncomingTracks({
            playlistUri: params.playlistUri,
            uris: combinedUris,
            historyEvents,
          });
          const res = startMix(store, {
            theme: params.theme,
            activity: params.activity,
            notes: params.notes,
            playlistUri: params.playlistUri,
            tracks,
            idleTimeoutMinutes: params.idleTimeoutMinutes,
            autoCompletePrevious: Boolean(params.autoCompletePrevious),
            listeningHistoryEvents: historyEvents,
          });
          saveMixHistoryStore(res.store, mixHistoryFilePath);
          return okResult({
            ok: true,
            action: 'start',
            mixId: res.mix.mixId,
            sessionToken: res.sessionToken,
            ...(res.autoCompletedPreviousId ? { autoCompletedPreviousId: res.autoCompletedPreviousId } : {}),
            mix: sanitizeMixForOutput(res.mix, { includeTracks: true }),
            tip: 'Keep sessionToken to update or complete this mix. Adding new tracks refreshes the 3h idle auto-complete timer; call action="complete" when finished to lock it permanently.',
          });
        }

        if (action === 'update') {
          const activeTarget = params.mixId
            ? store.mixes.find((m) => m.mixId === params.mixId)
            : store.mixes.find((m) => m.status === 'in_progress');
          const effectivePlaylistUri = params.playlistUri ?? (params.replaceTracks ? activeTarget?.playlistUri : null);
          const tracks = await resolveIncomingTracks({
            playlistUri: effectivePlaylistUri,
            uris: combinedUris,
            historyEvents,
          });
          const res = updateMix(store, {
            mixId: params.mixId,
            sessionToken: params.sessionToken,
            takeover: Boolean(params.takeover),
            theme: params.theme,
            activity: params.activity,
            notes: params.notes,
            chapterNote: params.chapterNote,
            playlistUri: params.playlistUri,
            tracks,
            replaceTracks: Boolean(params.replaceTracks),
            idleTimeoutMinutes: params.idleTimeoutMinutes,
            listeningHistoryEvents: historyEvents,
          });
          saveMixHistoryStore(res.store, mixHistoryFilePath);
          return okResult({
            ok: true,
            action: 'update',
            mixId: res.mix.mixId,
            addedTrackCount: res.addedTrackCount,
            ...(res.sessionToken ? { sessionToken: res.sessionToken } : {}),
            mix: sanitizeMixForOutput(res.mix, { includeTracks: true }),
          });
        }

        if (action === 'complete') {
          const activeTarget = params.mixId
            ? store.mixes.find((m) => m.mixId === params.mixId)
            : store.mixes.find((m) => m.status === 'in_progress');
          const effectivePlaylistUri = params.playlistUri ?? activeTarget?.playlistUri ?? null;
          const tracks = await resolveIncomingTracks({
            playlistUri: effectivePlaylistUri,
            uris: combinedUris,
            historyEvents,
          });
          const res = completeMix(store, {
            mixId: params.mixId,
            sessionToken: params.sessionToken,
            takeover: Boolean(params.takeover),
            theme: params.theme,
            notes: params.notes,
            tracks,
            replaceTracks: Boolean(params.replaceTracks),
            syncFromHistory: params.syncFromHistory !== false,
            listeningHistoryEvents: historyEvents,
          });
          saveMixHistoryStore(res.store, mixHistoryFilePath);
          return okResult({
            ok: true,
            action: 'complete',
            mixId: res.mix.mixId,
            locked: true,
            mix: sanitizeMixForOutput(res.mix, { includeTracks: true }),
          });
        }

        throw new Error(`Unsupported manage_mix_history action: ${action}`);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.tool(
    'prompted_playlist',
    'Interact with Spotify’s native AI Prompted Playlists engine (PromptedPlaylistsAPI): fetch official prompt suggestions, generate a new AI playlist from a natural-language prompt, edit an existing prompted playlist’s prompt, or refresh its tracks.',
    {
      action: z
        .enum(['suggestions', 'create', 'edit', 'refresh'])
        .default('suggestions')
        .describe('Prompted playlist action.'),
      prompt: z.string().min(1).optional().describe('Natural-language prompt (required for action="create" or "edit").'),
      playlistUri: z.string().optional().describe('Existing prompted playlist URI (required for action="edit" or "refresh").'),
      isPrivate: z.boolean().default(false).describe('Create as private playlist (for action="create").'),
      refreshMetadata: z.boolean().default(false).describe('Refresh playlist metadata on creation.'),
      clonedFromPlaylistUri: z.string().optional().describe('Optional source playlist URI to clone/adapt from.'),
    },
    async (params) => invoke('prompted_playlist', params, 35000)
  );

  // =========================================================
  // 6. Pro Queue, Playlist Editing & Library Power Tools (3)
  // =========================================================

  server.tool(
    'manage_queue',
    'Full queue control beyond simple append: "play_next" (insert right after current track), "insert" (place before/after a target queue entry), "remove" (delete specific queue entries), "reorder" (move queue items before/after a target), or "clear" (wipe all manually queued tracks).',
    {
      action: z
        .enum(['play_next', 'insert', 'remove', 'reorder', 'clear'])
        .describe('Queue operation.'),
      uris: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe('Track/episode URIs (for play_next, insert, or remove).'),
      items: z
        .array(z.object({ uri: z.string().min(1), uid: z.string().optional() }))
        .max(50)
        .optional()
        .describe('Exact queue items with uri and optional uid from get_queue (for remove or reorder).'),
      target: z
        .object({ uri: z.string().min(1), uid: z.string().optional() })
        .optional()
        .describe('Anchor queue item (for insert or reorder).'),
      position: z
        .enum(['before', 'after'])
        .default('after')
        .describe('Insert/move relative to target ("before" or "after", default "after").'),
    },
    async (params) => invoke('manage_queue', params, 20000)
  );

  server.tool(
    'edit_playlist',
    'Edit existing Spotify playlists and library folders in place: "reorder" tracks (partial move via uids OR full in-place BPM/Camelot sort via orderedUids without recreating the playlist!), "update_details" (rename / edit description), "pin"/"unpin" in Your Library, or "create_folder"/"rename_folder"/"move_to_folder".',
    {
      action: z
        .enum(['reorder', 'update_details', 'pin', 'unpin', 'create_folder', 'rename_folder', 'move_to_folder'])
        .describe('Playlist/folder editing action.'),
      playlistUri: z.string().optional().describe('Target playlist URI.'),
      name: z.string().min(1).max(200).optional().describe('New playlist name (for update_details).'),
      description: z.string().max(500).optional().describe('New playlist description (for update_details; empty string clears).'),
      uids: z.array(z.string().min(1)).max(200).optional().describe('Track row UIDs to move (partial reorder).'),
      orderedUids: z
        .array(z.string().min(1))
        .max(500)
        .optional()
        .describe('Complete desired track UID order for full in-place playlist reordering (e.g. sorted by BPM/Camelot).'),
      targetUid: z
        .string()
        .optional()
        .describe('Anchor row UID (or "start" / "end") when moving partial uids.'),
      position: z.enum(['before', 'after']).default('before').describe('Placement relative to targetUid (default "before").'),
      folderName: z.string().min(1).max(200).optional().describe('Folder name (for create_folder / rename_folder).'),
      folderUri: z.string().optional().describe('Existing folder URI (for rename_folder / move_to_folder).'),
      targetFolderUri: z.string().optional().describe('Destination folder URI (omit for root level).'),
    },
    async (params) => invoke('edit_playlist', params, 30000)
  );

  server.tool(
    'manage_library',
    'Inspect and manage the user’s Spotify Library & Local Files: "list" saved albums/artists/playlists or imported local MP3/FLAC files (source="local_files"), "save"/"remove"/"contains" for albums/tracks, and "follow"/"unfollow"/"is_following" for artists/users.',
    {
      action: z
        .enum(['list', 'save', 'remove', 'contains', 'follow', 'unfollow', 'is_following'])
        .default('list')
        .describe('Library action.'),
      source: z
        .enum(['albums', 'artists', 'playlists', 'all', 'local_files'])
        .default('albums')
        .describe('Collection source when action="list" (default "albums").'),
      uris: z
        .array(z.string().min(1))
        .max(100)
        .optional()
        .describe('Entity URIs (required for save/remove/contains/follow/unfollow/is_following).'),
      offset: z.number().int().min(0).default(0).describe('Pagination offset for action="list".'),
      limit: z.number().int().min(1).max(100).default(30).describe('Maximum entries to return for action="list".'),
    },
    async (params) => invoke('manage_library', params, 25000)
  );

  // =========================================================
  // 7. Multi-Device Connect, Audio Output Hardware & Spotify Jam (1)
  // =========================================================

  server.tool(
    'manage_devices_and_jam',
    'Control Spotify Connect multi-device playback, Windows/local audio output hardware & WASAPI Exclusive Mode, and Spotify Jam collaborative listening sessions. Actions: "list_devices", "transfer_playback", "pull_to_local", "list_audio_outputs", "set_audio_output", "set_exclusive_mode", "jam_status", "jam_create", "jam_invite_link", "jam_leave", "jam_end".',
    {
      action: z
        .enum([
          'list_devices',
          'transfer_playback',
          'pull_to_local',
          'list_audio_outputs',
          'set_audio_output',
          'set_exclusive_mode',
          'jam_status',
          'jam_create',
          'jam_invite_link',
          'jam_leave',
          'jam_end',
        ])
        .default('list_devices')
        .describe('Device / audio output / Jam action.'),
      deviceId: z.string().optional().describe('Target Spotify Connect device ID from list_devices (for transfer_playback).'),
      audioDeviceId: z.string().optional().describe('Target local audio output ID from list_audio_outputs (for set_audio_output).'),
      exclusiveMode: z.boolean().optional().describe('Enable/disable WASAPI Exclusive Mode (for set_exclusive_mode).'),
    },
    async (params) => invoke('manage_devices_and_jam', params, 20000)
  );

  return server;
}
