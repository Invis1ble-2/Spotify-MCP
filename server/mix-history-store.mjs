import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.mjs';

export const MIX_HISTORY_FILE = path.join(CONFIG_DIR, 'mix-history.json');
export const DEFAULT_IDLE_TIMEOUT_MS = 3 * 60 * 60 * 1000; // 3 hours
export const MIN_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const MAX_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_STORED_MIXES = 200;

function formatCompactStamp(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function normalizeMixTrack(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const uri = raw.uri ? String(raw.uri).trim() : null;
  const name = raw.name ? String(raw.name).trim() : null;
  if (!uri && !name) return null;

  const artists = Array.isArray(raw.artists)
    ? raw.artists
        .map((a) => {
          if (typeof a === 'string') return { name: a.trim(), uri: null };
          if (a && typeof a === 'object') {
            return {
              name: a.name ? String(a.name).trim() : null,
              uri: a.uri ? String(a.uri).trim() : null,
            };
          }
          return null;
        })
        .filter((a) => a && (a.name || a.uri))
    : [];

  const genres = Array.isArray(raw.genres)
    ? Array.from(
        new Set(
          raw.genres
            .map((g) => String(g || '').trim().toLowerCase())
            .filter(Boolean)
        )
      )
    : [];

  return {
    uri,
    name: name || uri,
    artists,
    ...(genres.length ? { genres } : {}),
    ...(Number.isFinite(Number(raw.durationMs)) && Number(raw.durationMs) > 0
      ? { durationMs: Math.round(Number(raw.durationMs)) }
      : {}),
    addedAt: Number.isFinite(Number(raw.addedAt)) ? Math.round(Number(raw.addedAt)) : Math.round(nowMs),
  };
}

export function recomputeMixAggregates(tracks = []) {
  const artistMap = new Map();
  const genreMap = new Map();

  for (const t of tracks) {
    const seenArtists = new Set();
    for (const a of t.artists || []) {
      const key = a.uri || a.name;
      if (!key || seenArtists.has(key)) continue;
      seenArtists.add(key);
      const cur = artistMap.get(key) || { name: a.name || key, uri: a.uri || null, trackCount: 0 };
      cur.trackCount += 1;
      if (!cur.uri && a.uri) cur.uri = a.uri;
      if (!cur.name && a.name) cur.name = a.name;
      artistMap.set(key, cur);
    }
    for (const g of t.genres || []) {
      genreMap.set(g, (genreMap.get(g) || 0) + 1);
    }
  }

  const artists = Array.from(artistMap.values()).sort(
    (a, b) => b.trackCount - a.trackCount || String(a.name).localeCompare(String(b.name))
  );
  const genres = Array.from(genreMap.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([genre, count]) => ({ genre, count }));

  return {
    trackCount: tracks.length,
    artists,
    genres,
  };
}

export function mergeMixTracks(existingTracks = [], incomingTracks = [], nowMs = Date.now(), { replace = false } = {}) {
  const existingKeys = new Set(existingTracks.map((t) => t.uri || t.name));
  const map = new Map();
  const order = [];

  if (!replace) {
    for (const raw of existingTracks) {
      const t = normalizeMixTrack(raw, nowMs);
      if (!t) continue;
      const key = t.uri || t.name;
      if (!map.has(key)) {
        map.set(key, t);
        order.push(key);
      }
    }
  }

  let addedCount = 0;
  for (const raw of incomingTracks) {
    const t = normalizeMixTrack(raw, nowMs);
    if (!t) continue;
    const key = t.uri || t.name;
    const prev = map.get(key);
    if (!prev) {
      if (!existingKeys.has(key)) addedCount += 1;
      map.set(key, t);
      order.push(key);
    } else {
      const mergedGenres = Array.from(new Set([...(prev.genres || []), ...(t.genres || [])]));
      const bestName = prev.name && prev.name !== prev.uri ? prev.name : t.name;
      const bestArtists = prev.artists?.length ? prev.artists : t.artists;
      map.set(key, {
        ...prev,
        name: bestName,
        artists: bestArtists,
        ...(mergedGenres.length ? { genres: mergedGenres } : {}),
        ...(prev.durationMs || t.durationMs ? { durationMs: prev.durationMs || t.durationMs } : {}),
      });
    }
  }

  return {
    tracks: order.map((k) => map.get(k)),
    addedCount,
  };
}

export function loadMixHistoryStore(filePath = MIX_HISTORY_FILE) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const mixes = Array.isArray(parsed?.mixes) ? parsed.mixes : [];
      return {
        version: 1,
        updatedAt: parsed?.updatedAt || null,
        mixes,
      };
    }
  } catch {
    // start clean if corrupted
  }
  return {
    version: 1,
    updatedAt: null,
    mixes: [],
  };
}

export function saveMixHistoryStore(store, filePath = MIX_HISTORY_FILE) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const mixes = Array.isArray(store?.mixes) ? store.mixes.slice(0, MAX_STORED_MIXES) : [];
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    mixes,
  };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return payload;
}

export function extractHistoryTracksForWindow(listeningHistoryEvents = [], startMs, endMs) {
  if (!Array.isArray(listeningHistoryEvents) || listeningHistoryEvents.length === 0) return [];
  const lo = Math.max(0, Number(startMs) || 0);
  const hi = Number(endMs) || Date.now();
  return listeningHistoryEvents
    .filter((ev) => ev && ev.qualified !== false && ev.ts >= lo && ev.ts <= hi && (ev.uri || ev.name))
    .sort((a, b) => a.ts - b.ts)
    .map((ev) => ({
      uri: ev.uri || null,
      name: ev.name || ev.uri,
      artists: ev.artists || [],
      genres: ev.genres || [],
      durationMs: ev.durationMs || 0,
      addedAt: ev.ts,
    }));
}

export function reconcileExpiredMixes(store, { nowMs = Date.now(), listeningHistoryEvents = null } = {}) {
  const mixes = Array.isArray(store?.mixes) ? store.mixes.map((m) => ({ ...m })) : [];
  const autoCompletedIds = [];

  for (let i = 0; i < mixes.length; i++) {
    const m = mixes[i];
    if (m.status !== 'in_progress') continue;
    const idleAnchor = Number(m.lastTrackAddedAt || m.startedAt || 0);
    const timeoutMs = Number(m.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS;
    if (idleAnchor > 0 && nowMs - idleAnchor >= timeoutMs) {
      let tracks = Array.isArray(m.tracks) ? m.tracks : [];
      if (Array.isArray(listeningHistoryEvents) && listeningHistoryEvents.length > 0) {
        const histTracks = extractHistoryTracksForWindow(
          listeningHistoryEvents,
          m.startedAt,
          idleAnchor + 45 * 60 * 1000
        );
        if (histTracks.length > 0) {
          tracks = mergeMixTracks(tracks, histTracks, nowMs).tracks;
        }
      }
      const aggs = recomputeMixAggregates(tracks);
      const finalizedAt = Math.min(nowMs, idleAnchor + timeoutMs);
      const next = {
        ...m,
        status: 'completed',
        completedAt: finalizedAt,
        updatedAt: nowMs,
        completionReason: 'idle_timeout',
        tracks,
        ...aggs,
      };
      delete next.sessionToken;
      mixes[i] = next;
      autoCompletedIds.push(m.mixId);
    }
  }

  return {
    store: { ...store, mixes },
    autoCompletedIds,
  };
}

function clampIdleTimeoutMs(idleTimeoutMinutes) {
  if (idleTimeoutMinutes === undefined || idleTimeoutMinutes === null) return DEFAULT_IDLE_TIMEOUT_MS;
  const mins = Number(idleTimeoutMinutes);
  if (!Number.isFinite(mins)) return DEFAULT_IDLE_TIMEOUT_MS;
  return Math.max(MIN_IDLE_TIMEOUT_MS, Math.min(MAX_IDLE_TIMEOUT_MS, Math.round(mins * 60 * 1000)));
}

export function startMix(
  store,
  {
    theme,
    activity = null,
    notes = null,
    playlistUri = null,
    tracks = [],
    idleTimeoutMinutes,
    autoCompletePrevious = false,
    listeningHistoryEvents = null,
    nowMs = Date.now(),
  } = {}
) {
  if (!theme || !String(theme).trim()) {
    throw new Error('theme is required when starting a mix.');
  }
  const { store: reconciled } = reconcileExpiredMixes(store, { nowMs, listeningHistoryEvents });
  const mixes = [...reconciled.mixes];

  let autoCompletedPreviousId = null;
  const activeIdx = mixes.findIndex((m) => m.status === 'in_progress');
  if (activeIdx !== -1) {
    const active = mixes[activeIdx];
    if (!autoCompletePrevious) {
      throw new Error(
        `An active in_progress mix already exists (${active.mixId}: "${active.theme}"). ` +
          `Complete it first, continue it via action="update" (with sessionToken or takeover=true), or pass autoCompletePrevious=true.`
      );
    }
    const prevTracks = Array.isArray(active.tracks) ? active.tracks : [];
    const mergedPrev =
      Array.isArray(listeningHistoryEvents) && listeningHistoryEvents.length > 0
        ? mergeMixTracks(prevTracks, extractHistoryTracksForWindow(listeningHistoryEvents, active.startedAt, nowMs), nowMs).tracks
        : prevTracks;
    const finalizedPrev = {
      ...active,
      status: 'completed',
      completedAt: nowMs,
      updatedAt: nowMs,
      completionReason: 'superseded_by_new_mix',
      tracks: mergedPrev,
      ...recomputeMixAggregates(mergedPrev),
    };
    delete finalizedPrev.sessionToken;
    mixes[activeIdx] = finalizedPrev;
    autoCompletedPreviousId = active.mixId;
  }

  const mixId = `mix_${formatCompactStamp(nowMs)}_${crypto.randomBytes(2).toString('hex')}`;
  const sessionToken = crypto.randomBytes(8).toString('hex');
  const { tracks: normalizedTracks } = mergeMixTracks([], tracks, nowMs);
  const aggs = recomputeMixAggregates(normalizedTracks);
  const idleTimeoutMs = clampIdleTimeoutMs(idleTimeoutMinutes);

  const mix = {
    mixId,
    status: 'in_progress',
    sessionToken,
    theme: String(theme).trim(),
    ...(activity ? { activity: String(activity).trim() } : {}),
    ...(notes ? { notes: String(notes).trim() } : {}),
    ...(playlistUri ? { playlistUri: String(playlistUri).trim() } : {}),
    chapters: [],
    startedAt: nowMs,
    updatedAt: nowMs,
    lastTrackAddedAt: nowMs,
    idleTimeoutMs,
    completedAt: null,
    completionReason: null,
    ...aggs,
    tracks: normalizedTracks,
  };

  mixes.unshift(mix);
  return {
    store: { ...reconciled, mixes: mixes.slice(0, MAX_STORED_MIXES) },
    mix,
    sessionToken,
    ...(autoCompletedPreviousId ? { autoCompletedPreviousId } : {}),
  };
}

function locateTargetMixIndex(mixes, mixId) {
  if (mixId) {
    const idx = mixes.findIndex((m) => m.mixId === mixId);
    if (idx === -1) throw new Error(`Mix not found: ${mixId}`);
    return idx;
  }
  const activeIdx = mixes.findIndex((m) => m.status === 'in_progress');
  if (activeIdx === -1) {
    throw new Error('No active in_progress mix found. Pass mixId or start a new mix via action="start".');
  }
  return activeIdx;
}

function assertMutableAndAuthorized(mix, { sessionToken, takeover = false }) {
  if (mix.status === 'completed') {
    throw new Error(
      `Mix "${mix.mixId}" is already completed (${mix.completionReason || 'completed'}) and permanently locked. Start a new mix instead.`
    );
  }
  if (!takeover && mix.sessionToken && sessionToken !== mix.sessionToken) {
    throw new Error(
      `Mix "${mix.mixId}" ("${mix.theme}") is currently in_progress under another session. Pass its sessionToken to edit, or pass takeover=true to take ownership intentionally.`
    );
  }
}

export function updateMix(
  store,
  {
    mixId = null,
    sessionToken = null,
    takeover = false,
    theme,
    activity,
    notes,
    chapterNote,
    playlistUri,
    tracks = [],
    replaceTracks = false,
    idleTimeoutMinutes,
    listeningHistoryEvents = null,
    nowMs = Date.now(),
  } = {}
) {
  const { store: reconciled } = reconcileExpiredMixes(store, { nowMs, listeningHistoryEvents });
  const mixes = [...reconciled.mixes];
  const idx = locateTargetMixIndex(mixes, mixId);
  const current = mixes[idx];
  assertMutableAndAuthorized(current, { sessionToken, takeover });

  const { tracks: nextTracks, addedCount } =
    tracks.length > 0 || replaceTracks
      ? mergeMixTracks(current.tracks || [], tracks, nowMs, { replace: Boolean(replaceTracks) })
      : { tracks: current.tracks || [], addedCount: 0 };

  const aggs = recomputeMixAggregates(nextTracks);
  const nextChapters = Array.isArray(current.chapters) ? [...current.chapters] : [];
  if (chapterNote && String(chapterNote).trim()) {
    nextChapters.push({ ts: nowMs, note: String(chapterNote).trim() });
  }

  const nextToken = takeover ? crypto.randomBytes(8).toString('hex') : current.sessionToken;
  const updated = {
    ...current,
    sessionToken: nextToken,
    ...(theme !== undefined && String(theme).trim() ? { theme: String(theme).trim() } : {}),
    ...(activity !== undefined ? { activity: activity ? String(activity).trim() : undefined } : {}),
    ...(notes !== undefined ? { notes: notes ? String(notes).trim() : undefined } : {}),
    ...(playlistUri !== undefined ? { playlistUri: playlistUri ? String(playlistUri).trim() : undefined } : {}),
    ...(idleTimeoutMinutes !== undefined ? { idleTimeoutMs: clampIdleTimeoutMs(idleTimeoutMinutes) } : {}),
    chapters: nextChapters,
    updatedAt: nowMs,
    // Strictly advance idle-timeout anchor ONLY when genuinely new tracks are added
    lastTrackAddedAt: addedCount > 0 ? nowMs : current.lastTrackAddedAt || current.startedAt,
    ...aggs,
    tracks: nextTracks,
  };

  mixes[idx] = updated;
  return {
    store: { ...reconciled, mixes },
    mix: updated,
    addedTrackCount: addedCount,
    ...(takeover ? { sessionToken: nextToken } : {}),
  };
}

export function completeMix(
  store,
  {
    mixId = null,
    sessionToken = null,
    takeover = false,
    theme,
    notes,
    tracks = [],
    replaceTracks = false,
    syncFromHistory = true,
    listeningHistoryEvents = null,
    nowMs = Date.now(),
  } = {}
) {
  const { store: reconciled } = reconcileExpiredMixes(store, { nowMs, listeningHistoryEvents });
  const mixes = [...reconciled.mixes];
  const idx = locateTargetMixIndex(mixes, mixId);
  const current = mixes[idx];
  assertMutableAndAuthorized(current, { sessionToken, takeover });

  let finalTracks =
    tracks.length > 0 || replaceTracks
      ? mergeMixTracks(current.tracks || [], tracks, nowMs, { replace: Boolean(replaceTracks) }).tracks
      : current.tracks || [];

  if (syncFromHistory && Array.isArray(listeningHistoryEvents) && listeningHistoryEvents.length > 0) {
    const histTracks = extractHistoryTracksForWindow(listeningHistoryEvents, current.startedAt, nowMs);
    if (histTracks.length > 0) {
      finalTracks = mergeMixTracks(finalTracks, histTracks, nowMs).tracks;
    }
  }

  const aggs = recomputeMixAggregates(finalTracks);
  const completed = {
    ...current,
    ...(theme !== undefined && String(theme).trim() ? { theme: String(theme).trim() } : {}),
    ...(notes !== undefined && String(notes).trim() ? { notes: String(notes).trim() } : {}),
    status: 'completed',
    completedAt: nowMs,
    updatedAt: nowMs,
    completionReason: 'agent_completed',
    ...aggs,
    tracks: finalTracks,
  };
  delete completed.sessionToken;

  mixes[idx] = completed;
  return {
    store: { ...reconciled, mixes },
    mix: completed,
  };
}

export function deleteMix(store, mixId) {
  if (!mixId) throw new Error('mixId is required for action="delete".');
  const mixes = Array.isArray(store?.mixes) ? store.mixes : [];
  const next = mixes.filter((m) => m.mixId !== mixId);
  const deleted = next.length !== mixes.length;
  return {
    store: { ...store, mixes: next },
    deleted,
  };
}

export function sanitizeMixForOutput(mix, { includeTracks = true } = {}) {
  if (!mix) return null;
  const idleAnchor = Number(mix.lastTrackAddedAt || mix.startedAt || 0);
  const timeoutMs = Number(mix.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS;
  const base = {
    mixId: mix.mixId,
    status: mix.status,
    theme: mix.theme,
    ...(mix.activity ? { activity: mix.activity } : {}),
    ...(mix.notes ? { notes: mix.notes } : {}),
    ...(mix.playlistUri ? { playlistUri: mix.playlistUri } : {}),
    startedAt: new Date(mix.startedAt).toISOString(),
    updatedAt: new Date(mix.updatedAt).toISOString(),
    lastTrackAddedAt: new Date(idleAnchor).toISOString(),
    ...(mix.status === 'in_progress'
      ? {
          idleAutoCompleteAt: new Date(idleAnchor + timeoutMs).toISOString(),
          idleTimeoutMinutes: Math.round(timeoutMs / 60000),
        }
      : {
          completedAt: mix.completedAt ? new Date(mix.completedAt).toISOString() : null,
          completionReason: mix.completionReason || 'agent_completed',
        }),
    trackCount: mix.trackCount ?? (mix.tracks || []).length,
    topGenres: (mix.genres || []).slice(0, includeTracks ? 15 : 8),
    topArtists: (mix.artists || []).slice(0, includeTracks ? 25 : 8).map((a) => ({
      name: a.name,
      ...(a.uri ? { uri: a.uri } : {}),
      trackCount: a.trackCount,
    })),
    ...(mix.chapters?.length ? { chapters: mix.chapters.map((c) => ({ ts: new Date(c.ts).toISOString(), note: c.note })) } : {}),
  };

  if (includeTracks) {
    base.tracks = (mix.tracks || []).map((t) => ({
      uri: t.uri,
      name: t.name,
      artists: (t.artists || []).map((a) => a.name).filter(Boolean),
      ...(t.genres?.length ? { genres: t.genres } : {}),
    }));
  }
  return base;
}
