import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  completeMix,
  DEFAULT_IDLE_TIMEOUT_MS,
  deleteMix,
  loadMixHistoryStore,
  reconcileExpiredMixes,
  sanitizeMixForOutput,
  saveMixHistoryStore,
  startMix,
  updateMix,
} from '../server/mix-history-store.mjs';

test('mix history enforces single in_progress, sessionToken lock, strict immutability, and idle clock on new tracks only', () => {
  const t0 = Date.UTC(2026, 11, 23, 12, 0, 0);
  let store = { version: 1, mixes: [] };

  // Start mix
  const started = startMix(store, {
    theme: 'Late-Night R&B to Synth-Funk',
    activity: 'late-night unwind',
    tracks: [
      {
        uri: 'spotify:track:1',
        name: 'WY@',
        artists: [{ name: 'Brent Faiyaz', uri: 'spotify:artist:bf' }],
        genres: ['r&b'],
      },
    ],
    nowMs: t0,
  });
  store = started.store;
  const { mixId } = started.mix;
  const { sessionToken } = started;
  assert.equal(started.mix.status, 'in_progress');
  assert.equal(started.mix.trackCount, 1);

  // Starting a second mix without autoCompletePrevious is rejected
  assert.throws(
    () => startMix(store, { theme: 'Conflicting Mix', nowMs: t0 + 1000 }),
    /already exists/
  );

  // Another agent without sessionToken cannot mutate it
  assert.throws(
    () => updateMix(store, { mixId, notes: 'hijack', nowMs: t0 + 2000 }),
    /another session/
  );

  // Pure note edit with valid token does NOT advance lastTrackAddedAt
  const tNote = t0 + 60 * 60 * 1000; // +1h
  const noteUpd = updateMix(store, {
    mixId,
    sessionToken,
    notes: 'Added mood note',
    chapterNote: 'Act 1 warming up',
    nowMs: tNote,
  });
  store = noteUpd.store;
  assert.equal(noteUpd.addedTrackCount, 0);
  assert.equal(noteUpd.mix.lastTrackAddedAt, t0);

  // Adding a new track advances lastTrackAddedAt and aggregates artists/genres
  const tAdd = t0 + 2 * 60 * 60 * 1000; // +2h
  const addUpd = updateMix(store, {
    mixId,
    sessionToken,
    tracks: [
      {
        uri: 'spotify:track:2',
        name: 'Freelance',
        artists: [{ name: 'Toro y Moi', uri: 'spotify:artist:tym' }],
        genres: ['chillwave', 'r&b'],
      },
    ],
    nowMs: tAdd,
  });
  store = addUpd.store;
  assert.equal(addUpd.addedTrackCount, 1);
  assert.equal(addUpd.mix.lastTrackAddedAt, tAdd);
  assert.equal(addUpd.mix.trackCount, 2);
  assert.equal(addUpd.mix.genres[0].genre, 'r&b');
  assert.equal(addUpd.mix.genres[0].count, 2);

  // Explicit takeover issues a new token
  const took = updateMix(store, {
    mixId,
    takeover: true,
    notes: 'Continued in new session',
    nowMs: tAdd + 5000,
  });
  store = took.store;
  assert.ok(took.sessionToken && took.sessionToken !== sessionToken);

  // Complete locks the mix permanently
  const done = completeMix(store, {
    mixId,
    sessionToken: took.sessionToken,
    notes: 'Wrapped smoothly',
    nowMs: tAdd + 10000,
  });
  store = done.store;
  assert.equal(done.mix.status, 'completed');
  assert.equal(done.mix.completionReason, 'agent_completed');
  assert.equal(done.mix.sessionToken, undefined);

  // Completed mix cannot be updated, taken over, or re-completed
  assert.throws(
    () => updateMix(store, { mixId, takeover: true, notes: 'tamper', nowMs: tAdd + 20000 }),
    /permanently locked/
  );
  assert.throws(
    () => completeMix(store, { mixId, takeover: true, nowMs: tAdd + 20000 }),
    /permanently locked/
  );

  // Sanitized summary card never leaks sessionToken and omits tracks when includeTracks=false
  const card = sanitizeMixForOutput(done.mix, { includeTracks: false });
  assert.equal(card.tracks, undefined);
  assert.equal(card.sessionToken, undefined);
  assert.equal(card.trackCount, 2);
});

test('reconcileExpiredMixes auto-completes mixes idle for 3h without new tracks and sweeps listening history', async () => {
  const t0 = Date.UTC(2026, 11, 23, 10, 0, 0);
  const started = startMix(
    { version: 1, mixes: [] },
    {
      theme: 'Endless Coding Radio',
      tracks: [
        {
          uri: 'spotify:track:a',
          name: 'Track A',
          artists: [{ name: 'Artist A', uri: 'spotify:artist:a' }],
          genres: ['electronic'],
        },
      ],
      nowMs: t0,
    }
  );

  // Still active at +2h59m
  const before = reconcileExpiredMixes(started.store, { nowMs: t0 + DEFAULT_IDLE_TIMEOUT_MS - 60_000 });
  assert.equal(before.autoCompletedIds.length, 0);
  assert.equal(before.store.mixes[0].status, 'in_progress');

  // Auto-completes at +3h and pulls in tracks played during the session from listening history
  const histEvents = [
    {
      ts: t0 + 15 * 60 * 1000,
      uri: 'spotify:track:b',
      name: 'Track B (Auto Swept)',
      artists: [{ name: 'Artist B', uri: 'spotify:artist:b' }],
      genres: ['house'],
      qualified: true,
    },
  ];
  const after = reconcileExpiredMixes(started.store, {
    nowMs: t0 + DEFAULT_IDLE_TIMEOUT_MS + 1000,
    listeningHistoryEvents: histEvents,
  });
  assert.deepEqual(after.autoCompletedIds, [started.mix.mixId]);
  const finalized = after.store.mixes[0];
  assert.equal(finalized.status, 'completed');
  assert.equal(finalized.completionReason, 'idle_timeout');
  assert.equal(finalized.trackCount, 2);
  assert.equal(finalized.tracks[1].name, 'Track B (Auto Swept)');

  // Atomic disk persistence & delete
  const tmpFile = path.join(os.tmpdir(), `spotify-mcp-mix-hist-test-${Date.now()}.json`);
  try {
    saveMixHistoryStore(after.store, tmpFile);
    const loaded = loadMixHistoryStore(tmpFile);
    assert.equal(loaded.mixes.length, 1);
    const del = deleteMix(loaded, finalized.mixId);
    assert.equal(del.deleted, true);
    assert.equal(del.store.mixes.length, 0);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
});
