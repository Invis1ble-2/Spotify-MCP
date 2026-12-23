import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_METADATA_KINDS,
  loadCompatCache,
  mergeRuntimeCompatReport,
  scanSpotifyBundles,
} from '../server/bundle-scanner.mjs';

test('bundle-scanner extracts canonical hashes, V2 alias hashes, and MetadataExtensions enums', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-mcp-scanner-'));
  const cacheFile = path.join(tmp, 'compat-cache.json');
  const h1 = 'a'.repeat(64);
  const h2 = 'b'.repeat(64);
  const h3 = 'c'.repeat(64);

  try {
    fs.writeFileSync(
      path.join(tmp, 'xpui-routes-search.js'),
      `const q1=new X("searchDesktop","query","${h1}",null);` +
        `const q2=new X("queryArtistOverviewV2","query","${h2}",null);`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmp, 'xpui-modules.js'),
      `r[r.TRACK_DESCRIPTOR=6]="TRACK_DESCRIPTOR",r[r.VOCAL_ACTIVITY=218]="VOCAL_ACTIVITY",` +
        `r[r.AUDIO_ATTRIBUTES_V2=222]="AUDIO_ATTRIBUTES_V2",r[r.BEATS=217]="BEATS";` +
        `new X("getTrack","query","${h3}");`,
      'utf8'
    );

    const res = scanSpotifyBundles({ xpuiDir: tmp, cacheFile });
    assert.equal(res.graphqlHashes.searchDesktop.sha256Hash, h1);
    assert.equal(res.graphqlHashes.queryArtistOverview.name, 'queryArtistOverviewV2');
    assert.equal(res.graphqlHashes.queryArtistOverview.sha256Hash, h2);
    assert.equal(res.graphqlHashes.queryArtistOverview.source, 'bundle_scan_alias');
    assert.equal(res.graphqlHashes.getTrack.sha256Hash, h3);
    assert.equal(res.metadataKindsSource, 'bundle_scan');
    assert.equal(res.metadataKinds.TRACK_DESCRIPTOR, 6);
    assert.equal(res.metadataKinds.AUDIO_ATTRIBUTES_V2, 222);
    assert.equal(res.metadataKinds.THREEBAND_WAVEFORMS, DEFAULT_METADATA_KINDS.THREEBAND_WAVEFORMS);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('mergeRuntimeCompatReport persists snapshot hashes and resets cleanly on Spotify version change', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-mcp-compat-'));
  const cacheFile = path.join(tmp, 'compat-cache.json');
  const hashA = '1'.repeat(64);
  const hashB = '2'.repeat(64);

  try {
    mergeRuntimeCompatReport(
      {
        spotifyVersion: '1.3.12',
        graphqlHashes: { getTrack: { name: 'getTrack', operation: 'query', sha256Hash: hashA } },
        metadataKinds: { TRACK_DESCRIPTOR: 6, VOCAL_ACTIVITY: 218 },
      },
      cacheFile
    );

    const scanned = scanSpotifyBundles({ xpuiDir: tmp, cacheFile });
    assert.equal(scanned.graphqlHashes.getTrack.sha256Hash, hashA);
    assert.equal(scanned.metadataKindsSource, 'compat_cache');

    // Version bump clears old snapshot hashes and stores new version's hashes
    mergeRuntimeCompatReport(
      {
        spotifyVersion: '1.3.15',
        graphqlHashes: { getAlbum: { name: 'getAlbum', operation: 'query', sha256Hash: hashB } },
        metadataKinds: { TRACK_DESCRIPTOR: 7 },
      },
      cacheFile
    );

    const loaded = loadCompatCache(cacheFile);
    assert.equal(loaded.spotifyVersion, '1.3.15');
    assert.equal(loaded.graphqlHashes.getTrack, undefined);
    assert.equal(loaded.graphqlHashes.getAlbum.sha256Hash, hashB);
    assert.equal(loaded.metadataKinds.TRACK_DESCRIPTOR, 7);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
