import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import WebSocket from 'ws';
import { isAllowedOrigin, SpicetifyBridge } from '../server/bridge.mjs';
import { loadSearchGraphQLHashes } from '../server/hash-loader.mjs';
import { createSpicetifyMcpServer } from '../server/mcp-server.mjs';

test('hash-loader extracts GraphQL search hashes from local Spotify XPUI', () => {
  const hashes = loadSearchGraphQLHashes();
  for (const name of ['searchDesktop', 'searchTracks', 'searchArtists', 'searchAlbums', 'searchPlaylists']) {
    assert.ok(hashes[name], `Expected hash for ${name}`);
    assert.equal(hashes[name].operation, 'query');
    assert.match(hashes[name].sha256Hash, /^[0-9a-f]{64}$/);
  }
});

test('Origin allowlist blocks browser CSWSH origins and permits Spotify CEF', () => {
  assert.equal(isAllowedOrigin('https://xpui.app.spotify.com'), true);
  assert.equal(isAllowedOrigin('spotify://app'), true);
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedOrigin('http://localhost:3000'), false);
});

test('Bridge enforces Plan A Origin/Token policy and relays multi-client RPC calls', async () => {
  const token = 'test-secret-token-1234567890';
  const primary = new SpicetifyBridge({ port: 0, token, graphqlHashes: {} });
  const status = await primary.start();
  assert.equal(status.mode, 'primary');
  const port = status.port;

  try {
    // 1. Reject bad token even from Spotify origin
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=wrong`, {
            headers: { Origin: 'https://xpui.app.spotify.com' },
          });
          ws.on('open', () => resolve());
          ws.on('error', reject);
        })
    );

    // 2. Reject evil origin even with valid token
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, {
            headers: { Origin: 'https://evil.example.com' },
          });
          ws.on('open', () => resolve());
          ws.on('error', reject);
        })
    );

    // 3. Reject non-browser (no Origin) client without token
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
          ws.on('open', () => resolve());
          ws.on('error', reject);
        })
    );

    // 4. Reject HTTP /rpc without token
    const unauthRpc = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'get_now_playing' }),
    });
    assert.equal(unauthRpc.status, 401);

    // 5. Allow Spotify CEF origin without token (Marketplace zero-config install)
    const marketplaceSpotify = new WebSocket(`ws://127.0.0.1:${port}/`, {
      headers: { Origin: 'https://xpui.app.spotify.com' },
    });
    await new Promise((resolve, reject) => {
      marketplaceSpotify.once('open', resolve);
      marketplaceSpotify.once('error', reject);
    });
    marketplaceSpotify.close();

    // 6. Connect mock Spotify extension with valid origin + token
    const mockSpotify = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, {
      headers: { Origin: 'https://xpui.app.spotify.com' },
    });

    const welcomePromise = new Promise((resolve) => {
      mockSpotify.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'welcome') resolve(msg);
        if (msg.type === 'request') {
          mockSpotify.send(
            JSON.stringify({
              type: 'response',
              id: msg.id,
              result: { echoMethod: msg.method, echoParams: msg.params },
            })
          );
        }
      });
    });

    await new Promise((resolve) => mockSpotify.once('open', resolve));
    mockSpotify.send(JSON.stringify({ type: 'hello', meta: { spicetifyVersion: '2.46.7' } }));
    const welcome = await welcomePromise;
    assert.equal(welcome.type, 'welcome');

    // 7. Direct call through primary
    const res1 = await primary.call('get_now_playing', {});
    assert.equal(res1.echoMethod, 'get_now_playing');

    // 8. Second bridge on same port automatically enters relay mode
    const relay = new SpicetifyBridge({ port, token, graphqlHashes: {} });
    const relayStatus = await relay.start();
    assert.equal(relayStatus.mode, 'relay');

    const res2 = await relay.call('search', { query: 'daft punk', type: 'track' });
    assert.equal(res2.echoMethod, 'search');
    assert.equal(res2.echoParams.query, 'daft punk');

    await relay.stop();
    mockSpotify.close();
  } finally {
    await primary.stop();
  }
});

test('Bridge strict mode (requireWsToken) rejects Spotify origin without token', async () => {
  const token = 'strict-secret-token-1234567890';
  const strictBridge = new SpicetifyBridge({ port: 0, token, requireWsToken: true, graphqlHashes: {} });
  const status = await strictBridge.start();
  try {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${status.port}/`, {
            headers: { Origin: 'https://xpui.app.spotify.com' },
          });
          ws.on('open', () => resolve());
          ws.on('error', reject);
        })
    );
  } finally {
    await strictBridge.stop();
  }
});

test('MCP Server exposes all 31 tools + 1 resource and handles calls cleanly', async () => {
  const token = 'mcp-test-token-1234567890';
  const bridge = new SpicetifyBridge({ port: 0, token, graphqlHashes: {} });
  const status = await bridge.start();
  const tmpHistFile = path.join(os.tmpdir(), `spotify-mcp-bridge-hist-${Date.now()}.json`);
  const tmpMixFile = path.join(os.tmpdir(), `spotify-mcp-bridge-mix-${Date.now()}.json`);
  const nowTs = Date.now();

  const mockSpotify = new WebSocket(`ws://127.0.0.1:${status.port}/?token=${token}`, {
    headers: { Origin: 'https://xpui.app.spotify.com' },
  });
  mockSpotify.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.type === 'request') {
      if (msg.method === 'get_listening_history') {
        mockSpotify.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            result: {
              ok: true,
              events: [
                {
                  id: `${nowTs - 60000}:spotify:track:hist1`,
                  ts: nowTs - 60000,
                  uri: 'spotify:track:hist1',
                  name: 'Freelance',
                  artists: [{ name: 'Toro y Moi', uri: 'spotify:artist:tym' }],
                  durationMs: 225000,
                  listenedMs: 220000,
                  qualified: true,
                  skippedEarly: false,
                  genres: ['chillwave'],
                },
              ],
              status: { recorderActive: true, totalEvents: 1, cachedArtists: 1 },
            },
          })
        );
        return;
      }
      if (msg.method === 'resolve_tracks_for_mix') {
        const uris = msg.params?.trackUris || [];
        mockSpotify.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            result: {
              ok: true,
              tracks: uris.map((u, idx) => ({
                uri: u,
                name: `Resolved Track ${idx + 1}`,
                artists: [{ name: `Artist ${idx + 1}`, uri: `spotify:artist:a${idx + 1}` }],
                genres: ['r&b', 'chillwave'],
              })),
            },
          })
        );
        return;
      }
      mockSpotify.send(
        JSON.stringify({
          type: 'response',
          id: msg.id,
          result: { ok: true, method: msg.method, params: msg.params },
        })
      );
    }
  });
  await new Promise((resolve) => mockSpotify.once('open', resolve));

  const mcpServer = createSpicetifyMcpServer(bridge, {
    historyFile: tmpHistFile,
    mixHistoryFile: tmpMixFile,
  });
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'add_to_queue',
      'add_tracks_to_playlist',
      'analyze_dj_transition',
      'batch_analyze_playlist_dj',
      'create_playlist',
      'dj_audio_console',
      'dj_live_switch',
      'dj_voiceover',
      'edit_playlist',
      'get_listening_history',
      'get_music_info',
      'get_now_playing',
      'get_playlist_tracks',
      'get_queue',
      'get_recommendations',
      'get_track_dj_brief',
      'get_user_taste',
      'list_playlists_tree',
      'manage_devices_and_jam',
      'manage_library',
      'manage_mix_history',
      'manage_queue',
      'navigate_to',
      'play_uri',
      'playback_control',
      'preview_dj_transition',
      'prompted_playlist',
      'remove_tracks_from_playlist',
      'render_dj_waveform',
      'search',
      'set_playlist_mix',
    ]);

    const { resources } = await client.listResources();
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, 'spotify://now-playing');

    // Call a tool
    const searchRes = await client.callTool({
      name: 'search',
      arguments: { query: 'Nujabes', type: 'track', limit: 5 },
    });
    assert.equal(searchRes.isError, undefined);
    const parsed = JSON.parse(searchRes.content[0].text);
    assert.equal(parsed.method, 'search');
    assert.equal(parsed.params.query, 'Nujabes');

    // Validation check on remove_tracks_from_playlist when neither items nor trackUris provided
    const badRemove = await client.callTool({
      name: 'remove_tracks_from_playlist',
      arguments: { playlistUri: 'spotify:playlist:test' },
    });
    assert.equal(badRemove.isError, true);

    // Validate DJ preview_dj_transition style name resolution & beat snap forwarding
    const previewRes = await client.callTool({
      name: 'preview_dj_transition',
      arguments: {
        action: 'play',
        trackAUri: 'spotify:track:aaa',
        trackBUri: 'spotify:track:bbb',
        preset: 'EchoCut',
        eqStyle: 'center_bass_swap',
        loopingStyle: 'HalvingEnd',
        curveTemplate: 'hard_drum_swap',
        swapAt: 0.5,
        snapToBeat: false,
        durationBars: 8,
      },
    });
    assert.equal(previewRes.isError, undefined);
    const previewParsed = JSON.parse(previewRes.content[0].text);
    assert.equal(previewParsed.method, 'dj_preview_transition');
    assert.equal(previewParsed.params.presetId, 15);
    assert.equal(previewParsed.params.eqStyleId, 4);
    assert.equal(previewParsed.params.loopingStyleId, 5);
    assert.ok(previewParsed.params.curveOverrides?.eqOutCurveOverrides?.low?.curves?.length >= 2);
    assert.ok(previewParsed.params.curveOverrides?.eqInCurveOverrides?.low?.curves?.length >= 2);

    // Validate dj_voiceover status, duck, inline base64 speak, and TTS-backed dj_live_switch
    const voStatusRes = await client.callTool({
      name: 'dj_voiceover',
      arguments: { action: 'status' },
    });
    assert.equal(voStatusRes.isError, undefined);
    const voStatusParsed = JSON.parse(voStatusRes.content[0].text);
    assert.equal(voStatusParsed.method, 'dj_voiceover');
    assert.ok(voStatusParsed.ttsConfig && typeof voStatusParsed.ttsConfig.configured === 'boolean');

    const fakeMp3 = Buffer.from('ID3mock-tts-mp3-payload');
    const ttsSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(fakeMp3);
    });
    await new Promise((resolve) => ttsSrv.listen(0, '127.0.0.1', resolve));
    const ttsPort = ttsSrv.address().port;

    const tmpVoOut = path.join(os.tmpdir(), `spicetify-mcp-bridge-synth-${Date.now()}.mp3`);
    try {
      const voSynthRes = await client.callTool({
        name: 'dj_voiceover',
        arguments: {
          action: 'synthesize',
          text: 'Preview clip before playback.',
          savePath: tmpVoOut,
          ttsBaseUrl: `http://127.0.0.1:${ttsPort}`,
          ttsVoice: 'dj-host',
        },
      });
      assert.equal(voSynthRes.isError, undefined);
      const voSynthParsed = JSON.parse(voSynthRes.content[0].text);
      assert.equal(voSynthParsed.action, 'synthesize');
      assert.equal(voSynthParsed.audioPath, tmpVoOut);
      assert.equal(voSynthParsed.bytes, fakeMp3.length);

      const voSpeakRes = await client.callTool({
        name: 'dj_voiceover',
        arguments: {
          action: 'schedule',
          text: 'Interlude commentary test.',
          triggerAtProgressMs: 92000,
          windowMs: 14000,
          ttsBaseUrl: `http://127.0.0.1:${ttsPort}`,
          ttsVoice: 'dj-host',
        },
      });
      assert.equal(voSpeakRes.isError, undefined);
      const voSpeakParsed = JSON.parse(voSpeakRes.content[0].text);
      assert.equal(voSpeakParsed.method, 'dj_voiceover');
      assert.equal(voSpeakParsed.params.action, 'schedule');
      assert.equal(voSpeakParsed.params.triggerAtProgressMs, 92000);
      assert.equal(voSpeakParsed.params.audioBase64, fakeMp3.toString('base64'));
      assert.equal(voSpeakParsed.tts.source, 'tts_http');

      const swVoRes = await client.callTool({
        name: 'dj_live_switch',
        arguments: {
          targetUri: 'spotify:track:next123',
          startAtMs: 12000,
          voiceover: {
            text: 'Next up, smooth French Touch.',
            timing: 'during_switch',
            ttsBaseUrl: `http://127.0.0.1:${ttsPort}`,
          },
        },
      });
      assert.equal(swVoRes.isError, undefined);
      const swVoParsed = JSON.parse(swVoRes.content[0].text);
      assert.equal(swVoParsed.method, 'dj_live_switch');
      assert.equal(swVoParsed.params.voiceover.audioBase64, fakeMp3.toString('base64'));
      assert.equal(swVoParsed.params.voiceover.timing, 'during_switch');
      assert.equal(swVoParsed.tts.source, 'tts_http');
    } finally {
      await fs.unlink(tmpVoOut).catch(() => {});
      await new Promise((resolve) => ttsSrv.close(resolve));
    }

    // Validate get_listening_history sync + summary/daily aggregation + get_user_taste daylist/discover_weekly
    const histRes = await client.callTool({
      name: 'get_listening_history',
      arguments: { window: '7d', view: 'both' },
    });
    assert.equal(histRes.isError, undefined);
    const histParsed = JSON.parse(histRes.content[0].text);
    assert.equal(histParsed.ok, true);
    assert.equal(histParsed.summary.totals.totalPlays, 1);
    assert.equal(histParsed.summary.tracks[0].name, 'Freelance');
    assert.equal(histParsed.daily.length, 1);
    assert.equal(histParsed.backupFile, tmpHistFile);

    const dlRes = await client.callTool({
      name: 'get_user_taste',
      arguments: { mode: 'daylist', limit: 10 },
    });
    assert.equal(dlRes.isError, undefined);
    const dlParsed = JSON.parse(dlRes.content[0].text);
    assert.equal(dlParsed.params.mode, 'daylist');

    const dwRes = await client.callTool({
      name: 'get_user_taste',
      arguments: { mode: 'discover_weekly', limit: 10 },
    });
    assert.equal(dwRes.isError, undefined);
    const dwParsed = JSON.parse(dwRes.content[0].text);
    assert.equal(dwParsed.params.mode, 'discover_weekly');

    // Validate manage_mix_history start -> update -> list -> complete -> immutable rejection
    const mixStart = await client.callTool({
      name: 'manage_mix_history',
      arguments: {
        action: 'start',
        theme: 'Midnight Groove Test',
        trackUris: ['spotify:track:m1'],
      },
    });
    assert.equal(mixStart.isError, undefined);
    const mixStartParsed = JSON.parse(mixStart.content[0].text);
    assert.equal(mixStartParsed.mix.status, 'in_progress');
    assert.equal(mixStartParsed.mix.trackCount, 1);
    assert.ok(mixStartParsed.sessionToken);

    const mixUpd = await client.callTool({
      name: 'manage_mix_history',
      arguments: {
        action: 'update',
        mixId: mixStartParsed.mixId,
        sessionToken: mixStartParsed.sessionToken,
        addTrackUris: ['spotify:track:m2'],
        chapterNote: 'Act 2 lift',
      },
    });
    assert.equal(mixUpd.isError, undefined);
    const mixUpdParsed = JSON.parse(mixUpd.content[0].text);
    assert.equal(mixUpdParsed.addedTrackCount, 1);
    assert.equal(mixUpdParsed.mix.trackCount, 2);

    const mixDone = await client.callTool({
      name: 'manage_mix_history',
      arguments: {
        action: 'complete',
        mixId: mixStartParsed.mixId,
        sessionToken: mixStartParsed.sessionToken,
        syncFromHistory: false,
      },
    });
    assert.equal(mixDone.isError, undefined);
    const mixDoneParsed = JSON.parse(mixDone.content[0].text);
    assert.equal(mixDoneParsed.mix.status, 'completed');
    assert.equal(mixDoneParsed.locked, true);

    const tamperRes = await client.callTool({
      name: 'manage_mix_history',
      arguments: {
        action: 'update',
        mixId: mixStartParsed.mixId,
        takeover: true,
        notes: 'should fail',
      },
    });
    assert.equal(tamperRes.isError, true);

    // Read resource
    const resRead = await client.readResource({ uri: 'spotify://now-playing' });
    const resData = JSON.parse(resRead.contents[0].text);
    assert.equal(resData.method, 'get_now_playing');
  } finally {
    await fs.unlink(tmpHistFile).catch(() => {});
    await fs.unlink(tmpMixFile).catch(() => {});
    mockSpotify.close();
    await client.close();
    await bridge.stop();
  }
});

test('Bridge welcome pushes metadataKinds and persists compat_report from standalone bridge', async () => {
  const token = 'compat-test-token-1234567890';
  const tmpCache = path.join(os.tmpdir(), `spotify-mcp-compat-bridge-${Date.now()}.json`);
  const bridge = new SpicetifyBridge({
    port: 0,
    token,
    graphqlHashes: {},
    metadataKinds: { TRACK_DESCRIPTOR: 6, VOCAL_ACTIVITY: 218 },
    compatCacheFile: tmpCache,
  });
  const status = await bridge.start();

  try {
    const ws = new WebSocket(`ws://127.0.0.1:${status.port}/?token=${token}`, {
      headers: { Origin: 'https://xpui.app.spotify.com' },
    });
    const welcome = await new Promise((resolve, reject) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'welcome') resolve(msg);
      });
      ws.on('error', reject);
    });

    assert.equal(welcome.metadataKinds.TRACK_DESCRIPTOR, 6);
    assert.equal(welcome.metadataKinds.VOCAL_ACTIVITY, 218);

    const sampleHash = 'f'.repeat(64);
    ws.send(
      JSON.stringify({
        type: 'compat_report',
        report: {
          spotifyVersion: '1.3.12',
          graphqlHashes: { getTrack: { name: 'getTrack', operation: 'query', sha256Hash: sampleHash } },
          metadataKinds: { AUDIO_ATTRIBUTES_V2: 222 },
        },
      })
    );

    await new Promise((r) => setTimeout(r, 100));
    assert.equal(bridge.graphqlHashes.getTrack?.sha256Hash, sampleHash);
    assert.equal(bridge.metadataKinds.AUDIO_ATTRIBUTES_V2, 222);

    const savedRaw = JSON.parse(await fs.readFile(tmpCache, 'utf8'));
    assert.equal(savedRaw.spotifyVersion, '1.3.12');
    assert.equal(savedRaw.graphqlHashes.getTrack.sha256Hash, sampleHash);
    ws.close();
  } finally {
    await bridge.stop();
    await fs.unlink(tmpCache).catch(() => {});
  }
});
