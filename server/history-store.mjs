import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './config.mjs';

export const HISTORY_FILE = path.join(CONFIG_DIR, 'listening-history.json');
export const DEFAULT_RETENTION_DAYS = 90;

const WINDOW_HOURS = {
  '24h': 24,
  '3d': 72,
  '7d': 168,
  '14d': 336,
  '30d': 720,
  all: null,
};

export function toLocalDateKey(ts) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function normalizeHistoryEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ts = Number(raw.ts);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const uri = raw.uri ? String(raw.uri) : null;
  const name = raw.name ? String(raw.name) : null;
  if (!uri && !name) return null;

  const artists = Array.isArray(raw.artists)
    ? raw.artists
        .map((a) => {
          if (typeof a === 'string') return { name: a, uri: null };
          if (a && typeof a === 'object') {
            return {
              name: a.name ? String(a.name) : null,
              uri: a.uri ? String(a.uri) : null,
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

  const durationMs = Number.isFinite(Number(raw.durationMs)) ? Math.max(0, Math.round(Number(raw.durationMs))) : 0;
  const listenedMs = Number.isFinite(Number(raw.listenedMs)) ? Math.max(0, Math.round(Number(raw.listenedMs))) : 0;
  const skippedEarly = Boolean(raw.skippedEarly);
  const qualified = raw.qualified !== undefined ? Boolean(raw.qualified) : !skippedEarly;
  const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : toLocalDateKey(ts);
  const id = raw.id ? String(raw.id) : `${ts}:${uri || name}`;

  return {
    id,
    ts: Math.round(ts),
    date,
    uri,
    name: name || uri,
    artists,
    ...(raw.album ? { album: String(raw.album) } : {}),
    durationMs,
    listenedMs,
    qualified,
    skippedEarly,
    ...(genres.length ? { genres } : {}),
    ...(raw.contextUri ? { contextUri: String(raw.contextUri) } : {}),
    ...(raw.source ? { source: String(raw.source) } : {}),
  };
}

export function loadHistoryStore(filePath = HISTORY_FILE) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const events = Array.isArray(parsed?.events)
        ? parsed.events.map(normalizeHistoryEvent).filter(Boolean)
        : [];
      return {
        version: 1,
        updatedAt: parsed?.updatedAt || null,
        retentionDays: Number(parsed?.retentionDays) || DEFAULT_RETENTION_DAYS,
        events,
      };
    }
  } catch {
    // start clean if file is corrupt
  }
  return {
    version: 1,
    updatedAt: null,
    retentionDays: DEFAULT_RETENTION_DAYS,
    events: [],
  };
}

export function saveHistoryStore(store, filePath = HISTORY_FILE) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    retentionDays: Number(store?.retentionDays) || DEFAULT_RETENTION_DAYS,
    events: Array.isArray(store?.events) ? store.events : [],
  };
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return payload;
}

export function computeHistoryTickDelta({
  isPlaying,
  wallElapsed,
  durationMs,
  lastProgressMs,
  progressMs,
  isTrackChange,
}) {
  if (!isPlaying || !Number.isFinite(wallElapsed) || wallElapsed <= 0) {
    return { deltaMs: 0, isRepeatLoop: false, nextLoopAccum: 0 };
  }
  const dur = Math.max(0, Number(durationMs) || 0);
  const prevPos = Math.max(0, Number(lastProgressMs) || 0);
  const curPos = Math.max(0, Number(progressMs) || 0);

  const maxNormalGap = Math.max(dur + 30000, 15 * 60 * 1000);
  if (wallElapsed > maxNormalGap) {
    return { deltaMs: 0, isRepeatLoop: false, nextLoopAccum: 0 };
  }

  if (isTrackChange) {
    const remaining = dur > 0 ? Math.max(0, dur - prevPos) + 2000 : 600000;
    return { deltaMs: Math.min(wallElapsed, remaining), isRepeatLoop: false, nextLoopAccum: 0 };
  }

  const remaining = Math.max(0, dur - prevPos);
  const wrappedElapsed = remaining + curPos;
  const isRepeatWrap =
    dur > 20000 &&
    curPos < prevPos &&
    wallElapsed >= Math.max(1000, remaining - 3000) &&
    Math.abs(wrappedElapsed - wallElapsed) <= 8000;
  if (isRepeatWrap) {
    const finishDelta = Math.min(wallElapsed, remaining);
    const nextLoopAccum = Math.min(curPos, Math.max(0, wallElapsed - finishDelta));
    return { deltaMs: finishDelta, isRepeatLoop: true, nextLoopAccum };
  }

  const progressDelta = curPos - prevPos;
  if (progressDelta > 0) {
    return { deltaMs: Math.min(wallElapsed, progressDelta + 1500), isRepeatLoop: false, nextLoopAccum: 0 };
  }
  return { deltaMs: Math.min(wallElapsed, 5000), isRepeatLoop: false, nextLoopAccum: 0 };
}

export function clearHistoryStore(filePath = HISTORY_FILE) {
  return saveHistoryStore({ version: 1, retentionDays: DEFAULT_RETENTION_DAYS, events: [] }, filePath);
}

export function mergeHistoryEvents(existingEvents = [], incomingEvents = [], { retentionDays = DEFAULT_RETENTION_DAYS, nowMs = Date.now() } = {}) {
  const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * 86400 * 1000 : 0;
  const byKey = new Map();

  const dedupeKey = (ev) => {
    if (ev.id) return ev.id;
    const bucket = Math.floor(ev.ts / 5000);
    return `${bucket}:${ev.uri || ev.name}`;
  };

  for (const raw of [...existingEvents, ...incomingEvents]) {
    const ev = normalizeHistoryEvent(raw);
    if (!ev) continue;
    if (cutoffMs > 0 && ev.ts < cutoffMs) continue;
    const key = dedupeKey(ev);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, ev);
    } else {
      // Merge richer genres / longer listen duration if updated later
      const mergedGenres = Array.from(new Set([...(prev.genres || []), ...(ev.genres || [])]));
      byKey.set(key, {
        ...prev,
        ...ev,
        listenedMs: Math.max(prev.listenedMs || 0, ev.listenedMs || 0),
        qualified: Boolean(prev.qualified || ev.qualified),
        skippedEarly: prev.qualified || ev.qualified ? false : Boolean(prev.skippedEarly || ev.skippedEarly),
        ...(mergedGenres.length ? { genres: mergedGenres } : {}),
      });
    }
  }

  return Array.from(byKey.values()).sort((a, b) => b.ts - a.ts);
}

export function resolveWindowRange({ window = '7d', days, date, nowMs = Date.now() } = {}) {
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) {
    return { mode: 'date', date: String(date).trim(), startMs: null, endMs: null, label: String(date).trim() };
  }
  if (Number.isFinite(Number(days)) && Number(days) > 0) {
    const d = Math.min(365, Math.max(1, Number(days)));
    return {
      mode: 'range',
      date: null,
      startMs: nowMs - d * 86400 * 1000,
      endMs: nowMs,
      label: `${d}d`,
    };
  }
  const key = String(window || '7d').toLowerCase();
  const hours = Object.prototype.hasOwnProperty.call(WINDOW_HOURS, key) ? WINDOW_HOURS[key] : WINDOW_HOURS['7d'];
  if (hours === null) {
    return { mode: 'all', date: null, startMs: 0, endMs: nowMs, label: 'all' };
  }
  return {
    mode: 'range',
    date: null,
    startMs: nowMs - hours * 3600 * 1000,
    endMs: nowMs,
    label: key in WINDOW_HOURS ? key : '7d',
  };
}

export function aggregateListeningHistory(
  events = [],
  { window = '7d', days, date, view = 'summary', limit = 100, dailyLimit = 31, nowMs = Date.now() } = {}
) {
  const range = resolveWindowRange({ window, days, date, nowMs });
  const maxItems = Math.max(1, Math.min(500, Math.round(Number(limit) || 100)));
  const maxDays = Math.max(1, Math.min(90, Math.round(Number(dailyLimit) || 31)));

  const filtered = [];
  for (const raw of events) {
    const ev = normalizeHistoryEvent(raw);
    if (!ev) continue;
    if (range.mode === 'date') {
      if (ev.date !== range.date) continue;
    } else if (range.mode === 'range') {
      if (ev.ts < range.startMs || ev.ts > range.endMs + 60_000) continue;
    }
    filtered.push(ev);
  }

  const trackMap = new Map();
  const artistMap = new Map();
  const genreCounts = new Map();
  const dayMap = new Map();

  let totalPlays = 0;
  let totalSkips = 0;
  let totalListenMs = 0;

  for (const ev of filtered) {
    const isPlay = Boolean(ev.qualified);
    const isSkip = Boolean(ev.skippedEarly && !ev.qualified);
    if (!isPlay && !isSkip) continue;

    if (isPlay) {
      totalPlays += 1;
      totalListenMs += ev.listenedMs || ev.durationMs || 0;
    } else if (isSkip) {
      totalSkips += 1;
    }

    const artistNames = (ev.artists || []).map((a) => a.name).filter(Boolean);
    const trackKey = ev.uri || `${ev.name}::${artistNames.join(',')}`;
    let tEntry = trackMap.get(trackKey);
    if (!tEntry) {
      tEntry = {
        uri: ev.uri || null,
        name: ev.name,
        artists: artistNames,
        playCount: 0,
        skipCount: 0,
        totalListenMs: 0,
        genresSet: new Set(),
      };
      trackMap.set(trackKey, tEntry);
    }
    if (isPlay) {
      tEntry.playCount += 1;
      tEntry.totalListenMs += ev.listenedMs || ev.durationMs || 0;
    } else if (isSkip) {
      tEntry.skipCount += 1;
    }
    for (const g of ev.genres || []) {
      tEntry.genresSet.add(g);
      if (isPlay) genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
    }

    const seenArtistsForEvent = new Set();
    for (const art of ev.artists || []) {
      const aKey = art.uri || art.name;
      if (!aKey || seenArtistsForEvent.has(aKey)) continue;
      seenArtistsForEvent.add(aKey);
      let aEntry = artistMap.get(aKey);
      if (!aEntry) {
        aEntry = {
          name: art.name || aKey,
          uri: art.uri || null,
          playCount: 0,
          skipCount: 0,
          trackKeys: new Set(),
          genresSet: new Set(),
        };
        artistMap.set(aKey, aEntry);
      }
      if (isPlay) {
        aEntry.playCount += 1;
        aEntry.trackKeys.add(trackKey);
      } else if (isSkip) {
        aEntry.skipCount += 1;
      }
      for (const g of ev.genres || []) aEntry.genresSet.add(g);
    }

    // Daily bucket
    let dayBucket = dayMap.get(ev.date);
    if (!dayBucket) {
      dayBucket = {
        date: ev.date,
        totalPlays: 0,
        totalSkips: 0,
        totalListenMs: 0,
        genreCounts: new Map(),
        tracks: new Map(),
      };
      dayMap.set(ev.date, dayBucket);
    }
    if (isPlay) {
      dayBucket.totalPlays += 1;
      dayBucket.totalListenMs += ev.listenedMs || ev.durationMs || 0;
      for (const g of ev.genres || []) {
        dayBucket.genreCounts.set(g, (dayBucket.genreCounts.get(g) || 0) + 1);
      }
    } else if (isSkip) {
      dayBucket.totalSkips += 1;
    }
    let dt = dayBucket.tracks.get(trackKey);
    if (!dt) {
      dt = { name: ev.name, artists: artistNames, uri: ev.uri || null, playCount: 0, skipCount: 0 };
      dayBucket.tracks.set(trackKey, dt);
    }
    if (isPlay) dt.playCount += 1;
    else if (isSkip) dt.skipCount += 1;
  }

  const tracks = Array.from(trackMap.values())
    .sort((a, b) => b.playCount - a.playCount || b.totalListenMs - a.totalListenMs || b.skipCount - a.skipCount)
    .slice(0, maxItems)
    .map((t) => ({
      uri: t.uri,
      name: t.name,
      artists: t.artists,
      playCount: t.playCount,
      ...(t.skipCount > 0 ? { skipCount: t.skipCount } : {}),
      totalListenMinutes: Number((t.totalListenMs / 60000).toFixed(1)),
      ...(t.genresSet.size ? { genres: Array.from(t.genresSet).slice(0, 6) } : {}),
    }));

  const artists = Array.from(artistMap.values())
    .sort((a, b) => b.playCount - a.playCount || b.trackKeys.size - a.trackKeys.size)
    .slice(0, maxItems)
    .map((a) => ({
      name: a.name,
      uri: a.uri,
      playCount: a.playCount,
      uniqueTracks: a.trackKeys.size,
      ...(a.skipCount > 0 ? { skipCount: a.skipCount } : {}),
      ...(a.genresSet.size ? { genres: Array.from(a.genresSet).slice(0, 6) } : {}),
    }));

  const topGenres = Array.from(genreCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([genre, playCount]) => ({ genre, playCount }));

  const daily = Array.from(dayMap.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, maxDays)
    .map((d) => ({
      date: d.date,
      totalPlays: d.totalPlays,
      ...(d.totalSkips > 0 ? { totalSkips: d.totalSkips } : {}),
      uniqueTracks: d.tracks.size,
      totalListenMinutes: Number((d.totalListenMs / 60000).toFixed(1)),
      topGenres: Array.from(d.genreCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([genre, playCount]) => ({ genre, playCount })),
      tracks: Array.from(d.tracks.values())
        .sort((a, b) => b.playCount - a.playCount || b.skipCount - a.skipCount)
        .slice(0, maxItems)
        .map((t) => ({
          name: t.name,
          artists: t.artists,
          uri: t.uri,
          playCount: t.playCount,
          ...(t.skipCount > 0 ? { skipCount: t.skipCount } : {}),
        })),
    }));

  const summary = {
    totals: {
      totalPlays,
      totalSkips,
      uniqueTracks: trackMap.size,
      uniqueArtists: artistMap.size,
      totalListenMinutes: Number((totalListenMs / 60000).toFixed(1)),
      activeDays: dayMap.size,
    },
    topGenres,
    artists,
    tracks,
  };

  const out = {
    window: range.label,
    view,
  };
  if (view === 'summary' || view === 'both') out.summary = summary;
  if (view === 'daily' || view === 'both') out.daily = daily;
  return out;
}
