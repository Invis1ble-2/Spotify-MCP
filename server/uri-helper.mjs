// Pure-JS Base62 <-> 32-char Hex & Spotify URI parser (zero Spicetify dependency).
// Mirrored identically inside extension/spotify-mcp-bridge.js.

const BASE62_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const BASE62_MAP = new Map();
for (let i = 0; i < BASE62_ALPHABET.length; i++) {
  BASE62_MAP.set(BASE62_ALPHABET[i], BigInt(i));
}

export function idToHex(base62Id) {
  if (typeof base62Id !== 'string' || !base62Id.length) return null;
  let acc = 0n;
  for (let i = 0; i < base62Id.length; i++) {
    const val = BASE62_MAP.get(base62Id[i]);
    if (val === undefined) return null;
    acc = acc * 62n + val;
  }
  return acc.toString(16).padStart(32, '0');
}

export function hexToId(hexStr) {
  if (typeof hexStr !== 'string') return null;
  const clean = hexStr.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
  let acc = BigInt('0x' + clean);
  if (acc === 0n) return '0'.repeat(22);
  let out = '';
  while (acc > 0n) {
    const rem = Number(acc % 62n);
    out = BASE62_ALPHABET[rem] + out;
    acc = acc / 62n;
  }
  return out.padStart(22, '0');
}

export function parseSpotifyUri(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;

  // Handle https://open.spotify.com/... URLs
  if (/^https?:\/\/open\.spotify\.com\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const parts = url.pathname
        .replace(/^\/intl-[a-z-]+/i, '')
        .split('/')
        .filter(Boolean);
      if (parts.length >= 2) {
        const type = parts[0].toLowerCase();
        const id = parts[1];
        return {
          type,
          id,
          uri: `spotify:${type}:${id}`,
          toURLPath: () => `/${type}/${id}`,
        };
      }
    } catch {
      return null;
    }
  }

  // Handle spotify:... URIs
  if (raw.startsWith('spotify:')) {
    const parts = raw.split(':');
    // spotify:user:<username>:playlist:<id>
    if (parts[1] === 'user' && parts[3] === 'playlist' && parts[4]) {
      return {
        type: 'playlist',
        username: parts[2],
        id: parts[4],
        uri: `spotify:playlist:${parts[4]}`,
        toURLPath: () => `/playlist/${parts[4]}`,
      };
    }
    if (parts[1] === 'user' && parts[3] === 'collection') {
      return {
        type: 'collection',
        username: parts[2],
        id: null,
        uri: raw,
        toURLPath: () => '/collection/tracks',
      };
    }
    if (parts.length >= 3 && parts[1] && parts[2]) {
      const type = parts[1].toLowerCase();
      const id = parts[2];
      return {
        type,
        id,
        uri: raw,
        toURLPath: () => `/${type}/${id}`,
      };
    }
  }

  return null;
}
