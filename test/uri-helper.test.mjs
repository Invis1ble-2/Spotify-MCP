import assert from 'node:assert/strict';
import test from 'node:test';
import { hexToId, idToHex, parseSpotifyUri } from '../server/uri-helper.mjs';

test('Base62 <-> Hex conversion roundtrips real Spotify IDs accurately', () => {
  // Rick Astley - Never Gonna Give You Up: 4uLU6hMCjMI75M1A2tKUQC
  const id = '4uLU6hMCjMI75M1A2tKUQC';
  const hex = idToHex(id);
  assert.match(hex, /^[0-9a-f]{32}$/);
  assert.equal(hexToId(hex), id);

  // Known Spotify track ID roundtrip
  const id2 = '7ouMYWpwJ422jRcDASZB7P';
  const hex2 = idToHex(id2);
  assert.equal(hex2.length, 32);
  assert.equal(hexToId(hex2), id2);

  // Zero edge case
  assert.equal(idToHex('0'.repeat(22)), '0'.repeat(32));
  assert.equal(hexToId('0'.repeat(32)), '0'.repeat(22));

  // Invalid inputs
  assert.equal(idToHex('invalid!id'), null);
  assert.equal(hexToId('not-hex'), null);
});

test('parseSpotifyUri handles URIs, user playlists, and open.spotify.com URLs', () => {
  const t = parseSpotifyUri('spotify:track:4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(t.type, 'track');
  assert.equal(t.id, '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(t.toURLPath(), '/track/4uLU6hMCjMI75M1A2tKUQC');

  const pl = parseSpotifyUri('spotify:user:someone:playlist:37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(pl.type, 'playlist');
  assert.equal(pl.id, '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(pl.toURLPath(), '/playlist/37i9dQZF1DXcBWIGoYBM5M');

  const web = parseSpotifyUri('https://open.spotify.com/intl-zh/album/4LH4d3cOWNNsVw41Gqt2kv?si=abc');
  assert.equal(web.type, 'album');
  assert.equal(web.id, '4LH4d3cOWNNsVw41Gqt2kv');
  assert.equal(web.toURLPath(), '/album/4LH4d3cOWNNsVw41Gqt2kv');

  assert.equal(parseSpotifyUri('not-a-uri'), null);
});
