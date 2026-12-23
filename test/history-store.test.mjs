import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  aggregateListeningHistory,
  clearHistoryStore,
  loadHistoryStore,
  mergeHistoryEvents,
  saveHistoryStore,
  toLocalDateKey,
} from '../server/history-store.mjs';

test('mergeHistoryEvents deduplicates, merges genres, and prunes expired events', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const oldTs = now - 95 * 86400 * 1000;
  const recentTs = now - 2 * 3600 * 1000;

  const existing = [
    {
      id: `${oldTs}:spotify:track:old`,
      ts: oldTs,
      uri: 'spotify:track:old',
      name: 'Ancient Song',
      artists: [{ name: 'Old Artist', uri: 'spotify:artist:old' }],
      durationMs: 200000,
      listenedMs: 180000,
      qualified: true,
    },
    {
      id: `${recentTs}:spotify:track:a`,
      ts: recentTs,
      uri: 'spotify:track:a',
      name: 'Freelance',
      artists: [{ name: 'Toro y Moi', uri: 'spotify:artist:tym' }],
      durationMs: 225000,
      listenedMs: 120000,
      qualified: true,
    },
  ];

  const incoming = [
    {
      id: `${recentTs}:spotify:track:a`,
      ts: recentTs,
      uri: 'spotify:track:a',
      name: 'Freelance',
      artists: [{ name: 'Toro y Moi', uri: 'spotify:artist:tym' }],
      durationMs: 225000,
      listenedMs: 220000,
      qualified: true,
      genres: ['chillwave', 'synth-funk'],
    },
  ];

  const merged = mergeHistoryEvents(existing, incoming, { retentionDays: 90, nowMs: now });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].uri, 'spotify:track:a');
  assert.equal(merged[0].listenedMs, 220000);
  assert.deepEqual(merged[0].genres, ['chillwave', 'synth-funk']);
});

test('aggregateListeningHistory produces deduplicated summary and daily style/track views', () => {
  const now = Date.UTC(2026, 11, 23, 18, 0, 0);
  const day1 = now - 2 * 3600 * 1000;
  const day1Later = now - 1 * 3600 * 1000;
  const day2 = now - 28 * 3600 * 1000;
  const day10 = now - 10 * 86400 * 1000;

  const events = [
    {
      id: `${day1}:spotify:track:1`,
      ts: day1,
      uri: 'spotify:track:1',
      name: 'Freelance',
      artists: [{ name: 'Toro y Moi', uri: 'spotify:artist:tym' }],
      durationMs: 225000,
      listenedMs: 220000,
      qualified: true,
      genres: ['chillwave', 'indie pop'],
    },
    {
      id: `${day1Later}:spotify:track:1`,
      ts: day1Later,
      uri: 'spotify:track:1',
      name: 'Freelance',
      artists: [{ name: 'Toro y Moi', uri: 'spotify:artist:tym' }],
      durationMs: 225000,
      listenedMs: 200000,
      qualified: true,
      genres: ['chillwave', 'indie pop'],
    },
    {
      id: `${day1Later + 5000}:spotify:track:skip`,
      ts: day1Later + 5000,
      uri: 'spotify:track:skip',
      name: 'Skipped Cut',
      artists: [{ name: 'Skip Artist', uri: 'spotify:artist:skip' }],
      durationMs: 210000,
      listenedMs: 8000,
      qualified: false,
      skippedEarly: true,
      genres: ['hyperpop'],
    },
    {
      id: `${day2}:spotify:track:2`,
      ts: day2,
      uri: 'spotify:track:2',
      name: 'WY@',
      artists: [{ name: 'Brent Faiyaz', uri: 'spotify:artist:bf' }],
      durationMs: 208000,
      listenedMs: 200000,
      qualified: true,
      genres: ['r&b'],
    },
    {
      id: `${day10}:spotify:track:old7`,
      ts: day10,
      uri: 'spotify:track:old7',
      name: 'Older Cut',
      artists: [{ name: 'Older Artist', uri: 'spotify:artist:old' }],
      durationMs: 180000,
      listenedMs: 180000,
      qualified: true,
      genres: ['jazz'],
    },
  ];

  // 7d window excludes day10
  const res7d = aggregateListeningHistory(events, { window: '7d', view: 'both', nowMs: now });
  assert.equal(res7d.window, '7d');
  assert.equal(res7d.summary.totals.totalPlays, 3);
  assert.equal(res7d.summary.totals.totalSkips, 1);
  assert.equal(res7d.summary.totals.uniqueTracks, 3);
  assert.equal(res7d.summary.tracks[0].name, 'Freelance');
  assert.equal(res7d.summary.tracks[0].playCount, 2);
  assert.equal(res7d.summary.topGenres[0].genre, 'chillwave');
  assert.equal(res7d.summary.topGenres[0].playCount, 2);
  assert.equal(res7d.daily.length, 2);
  assert.equal(res7d.daily[0].date, toLocalDateKey(day1));
  assert.equal(res7d.daily[0].totalPlays, 2);
  assert.equal(res7d.daily[0].totalSkips, 1);
  assert.equal(res7d.daily[0].tracks[0].playCount, 2);

  // 14d window includes day10
  const res14d = aggregateListeningHistory(events, { window: '14d', view: 'summary', nowMs: now });
  assert.equal(res14d.summary.totals.totalPlays, 4);
  assert.equal(res14d.daily, undefined);
});

test('saveHistoryStore, loadHistoryStore, and clearHistoryStore persist atomically', async () => {
  const tmpFile = path.join(os.tmpdir(), `spotify-mcp-history-test-${Date.now()}.json`);
  try {
    const now = Date.now();
    saveHistoryStore(
      {
        events: [
          {
            id: `${now}:spotify:track:x`,
            ts: now,
            uri: 'spotify:track:x',
            name: 'Test Track',
            artists: [{ name: 'Test Artist', uri: 'spotify:artist:x' }],
            durationMs: 180000,
            listenedMs: 175000,
            qualified: true,
          },
        ],
      },
      tmpFile
    );
    const loaded = loadHistoryStore(tmpFile);
    assert.equal(loaded.events.length, 1);
    assert.equal(loaded.events[0].name, 'Test Track');

    clearHistoryStore(tmpFile);
    const cleared = loadHistoryStore(tmpFile);
    assert.equal(cleared.events.length, 0);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
});
