import fs from 'node:fs';
import path from 'node:path';
import { COMPAT_CACHE_FILE, detectSpotifyXpuiDir } from './config.mjs';

export const TARGET_GRAPHQL_QUERIES = [
  // Search
  'searchDesktop',
  'searchTracks',
  'searchArtists',
  'searchAlbums',
  'searchPlaylists',
  'searchModalResults',
  // Entity, Discovery, Credits, Taste & Feed
  'getTrack',
  'getAlbum',
  'queryAlbumTracks',
  'queryArtistOverview',
  'queryArtistRelated',
  'queryArtistDiscographyAll',
  'queryTrackCreditsGroupedModal',
  'internalLinkRecommenderTrack',
  'similarAlbumsBasedOnThisTrack',
  'userTopContent',
  'queryWhatsNewFeed',
];

const TARGET_SET = new Set(TARGET_GRAPHQL_QUERIES);

// Optional alias / versioned query fallback map when Spotify bumps a query name (e.g. V2)
export const GRAPHQL_QUERY_ALIASES = {
  searchDesktop: ['searchDesktopV2', 'searchDesktopResults'],
  queryArtistOverview: ['queryArtistOverviewV2'],
  queryAlbumTracks: ['queryAlbumTracksV2'],
  getTrack: ['getTrackV2'],
  getAlbum: ['getAlbumV2'],
  userTopContent: ['userTopContentV2'],
  queryTrackCreditsGroupedModal: ['queryTrackCreditsModal'],
};

export const DEFAULT_METADATA_KINDS = Object.freeze({
  TRACK_DESCRIPTOR: 6,
  TRACK_EXTRA_DESCRIPTORS: 94,
  BEATS: 217,
  VOCAL_ACTIVITY: 218,
  MIXABILITY: 219,
  AUDIO_ATTRIBUTES_V2: 222,
  THREEBAND_WAVEFORMS: 237,
  COMMON_TRANSITION_POINT: 247,
  SPEEDABILITY: 257,
});

const TARGET_ENUM_NAMES = Object.keys(DEFAULT_METADATA_KINDS);

// Priority chunks scanned first (~50ms total), then remaining .js chunks only if anything is missing
const PRIORITY_FILES = [
  'xpui-modules.js',
  'xpui-routes-search.js',
  'xpui-routes-artist.js',
  'xpui-routes-track-v2.js',
  'xpui-routes-profile.js',
  'xpui-root-dialogs.js',
];

// Matches both minified persisted query constructors (`new x("name","query","<64-hex>")`)
// and Spicetify-annotated definitions across Spotify XPUI bundles.
const DEF_REGEX =
  /["']([A-Za-z0-9_]+)["']\s*,\s*["'](query|mutation)["']\s*,\s*["']([0-9a-f]{64})["']/g;

// Matches TypeScript-compiled reverse-mapped enum assignments: `r[r.TRACK_DESCRIPTOR=6]="TRACK_DESCRIPTOR"`
// and plain object enum entries inside the MetadataExtensions enum table.
const ENUM_ASSIGN_REGEX = /\[[\w$]+\.([A-Z][A-Z0-9_]{3,})=(\d{1,4})\]="\1"/g;

function matchAliasTarget(queryName) {
  for (const [canonical, aliases] of Object.entries(GRAPHQL_QUERY_ALIASES)) {
    if (aliases.includes(queryName)) return canonical;
  }
  // Generic V2/V3 suffix auto-match (e.g. searchTracksV2 -> searchTracks)
  const versioned = queryName.match(/^([A-Za-z0-9_]+)V(\d+)$/);
  if (versioned && TARGET_SET.has(versioned[1])) {
    return versioned[1];
  }
  return null;
}

export function extractFromBundleSource(content, hashes, aliasHits, metadataKinds) {
  DEF_REGEX.lastIndex = 0;
  let match;
  while ((match = DEF_REGEX.exec(content)) !== null) {
    const [, name, operation, sha256Hash] = match;
    if (TARGET_SET.has(name) && !hashes[name]) {
      hashes[name] = { name, operation, sha256Hash, source: 'bundle_scan' };
    } else {
      const canonical = matchAliasTarget(name);
      if (canonical && !aliasHits[canonical]) {
        aliasHits[canonical] = {
          name,
          canonicalName: canonical,
          operation,
          sha256Hash,
          source: 'bundle_scan_alias',
        };
      }
    }
  }

  // Only parse MetadataExtensions enum table if this chunk contains the anchor token
  if (content.includes('TRACK_DESCRIPTOR') || content.includes('AUDIO_ATTRIBUTES_V2')) {
    ENUM_ASSIGN_REGEX.lastIndex = 0;
    while ((match = ENUM_ASSIGN_REGEX.exec(content)) !== null) {
      const [, enumName, numStr] = match;
      if (Object.hasOwn(DEFAULT_METADATA_KINDS, enumName)) {
        const num = Number(numStr);
        if (Number.isInteger(num) && num > 0) {
          metadataKinds[enumName] = num;
        }
      }
    }
  }
}

export function loadCompatCache(cacheFile = COMPAT_CACHE_FILE) {
  try {
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          spotifyVersion: parsed.spotifyVersion || null,
          updatedAt: parsed.updatedAt || null,
          graphqlHashes: parsed.graphqlHashes && typeof parsed.graphqlHashes === 'object' ? parsed.graphqlHashes : {},
          metadataKinds: parsed.metadataKinds && typeof parsed.metadataKinds === 'object' ? parsed.metadataKinds : {},
        };
      }
    }
  } catch {
    // ignore corrupt cache
  }
  return { spotifyVersion: null, updatedAt: null, graphqlHashes: {}, metadataKinds: {} };
}

export function saveCompatCache(data, cacheFile = COMPAT_CACHE_FILE) {
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const payload = {
    spotifyVersion: data.spotifyVersion || null,
    updatedAt: new Date().toISOString(),
    graphqlHashes: data.graphqlHashes || {},
    metadataKinds: data.metadataKinds || {},
  };
  const tmp = `${cacheFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, cacheFile);
  return payload;
}

/**
 * Merges runtime-discovered GraphQL definitions & MetadataExtensions enums sent from the
 * live Spotify bridge (covering snapshot-resident modules in v8_context_snapshot.bin)
 * into `~/.spicetify-mcp/compat-cache.json`.
 */
export function mergeRuntimeCompatReport(report, cacheFile = COMPAT_CACHE_FILE) {
  if (!report || typeof report !== 'object') return loadCompatCache(cacheFile);
  const existing = loadCompatCache(cacheFile);
  const sameVersion =
    !report.spotifyVersion || !existing.spotifyVersion || report.spotifyVersion === existing.spotifyVersion;

  const mergedHashes = sameVersion ? { ...existing.graphqlHashes } : {};
  if (report.graphqlHashes && typeof report.graphqlHashes === 'object') {
    for (const [key, def] of Object.entries(report.graphqlHashes)) {
      if (
        def &&
        typeof def.name === 'string' &&
        typeof def.sha256Hash === 'string' &&
        /^[0-9a-f]{64}$/i.test(def.sha256Hash)
      ) {
        mergedHashes[key] = {
          name: def.name,
          operation: def.operation === 'mutation' ? 'mutation' : 'query',
          sha256Hash: def.sha256Hash,
          source: 'runtime_snapshot',
        };
      }
    }
  }

  const mergedKinds = sameVersion ? { ...existing.metadataKinds } : {};
  if (report.metadataKinds && typeof report.metadataKinds === 'object') {
    for (const [k, v] of Object.entries(report.metadataKinds)) {
      if (Object.hasOwn(DEFAULT_METADATA_KINDS, k) && Number.isInteger(Number(v)) && Number(v) > 0) {
        mergedKinds[k] = Number(v);
      }
    }
  }

  return saveCompatCache(
    {
      spotifyVersion: report.spotifyVersion || existing.spotifyVersion,
      graphqlHashes: mergedHashes,
      metadataKinds: mergedKinds,
    },
    cacheFile
  );
}

/**
 * Scans local Spotify XPUI bundles and merges with persisted runtime snapshot cache.
 * Automatically self-heals across Spotify updates and handles both unpacked `xpui-modules.js`
 * and vanilla V8-snapshot installations.
 */
export function scanSpotifyBundles(options = {}) {
  const xpuiDir = options.xpuiDir !== undefined ? options.xpuiDir : detectSpotifyXpuiDir();
  const cacheFile = options.cacheFile !== undefined ? options.cacheFile : COMPAT_CACHE_FILE;

  const hashes = {};
  const aliasHits = {};
  const scannedKinds = {};
  let scannedFiles = 0;

  if (xpuiDir && fs.existsSync(xpuiDir)) {
    const visited = new Set();

    const scanOne = (fullPath) => {
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        scannedFiles++;
        extractFromBundleSource(content, hashes, aliasHits, scannedKinds);
      } catch {
        // ignore unreadable chunk
      }
    };

    for (const file of PRIORITY_FILES) {
      const fullPath = path.join(xpuiDir, file);
      if (!fs.existsSync(fullPath)) continue;
      visited.add(file);
      scanOne(fullPath);
      if (
        Object.keys(hashes).length >= TARGET_SET.size &&
        Object.keys(scannedKinds).length >= TARGET_ENUM_NAMES.length
      ) {
        break;
      }
    }

    if (
      Object.keys(hashes).length < TARGET_SET.size ||
      Object.keys(scannedKinds).length < TARGET_ENUM_NAMES.length
    ) {
      try {
        const entries = fs.readdirSync(xpuiDir);
        for (const file of entries) {
          if (!file.endsWith('.js') || visited.has(file)) continue;
          if (file === 'spotify-mcp-bridge.js') continue;
          scanOne(path.join(xpuiDir, file));
          if (
            Object.keys(hashes).length >= TARGET_SET.size &&
            Object.keys(scannedKinds).length >= TARGET_ENUM_NAMES.length
          ) {
            break;
          }
        }
      } catch {
        // ignore directory read errors
      }
    }
  }

  // Apply alias hits for any canonical query not matched verbatim
  for (const [canonical, def] of Object.entries(aliasHits)) {
    if (!hashes[canonical]) {
      hashes[canonical] = def;
    }
  }

  // Merge runtime compat cache (covers V8-snapshot-resident queries in pure vanilla Spotify)
  const cache = cacheFile ? loadCompatCache(cacheFile) : { graphqlHashes: {}, metadataKinds: {} };
  for (const [name, def] of Object.entries(cache.graphqlHashes || {})) {
    if (!hashes[name] && def?.sha256Hash) {
      hashes[name] = { ...def, source: def.source || 'compat_cache' };
    }
  }

  const metadataKinds = {
    ...DEFAULT_METADATA_KINDS,
    ...(cache.metadataKinds || {}),
    ...scannedKinds,
  };

  const missingQueries = TARGET_GRAPHQL_QUERIES.filter((q) => !hashes[q]);

  return {
    xpuiDir: xpuiDir || null,
    scannedFiles,
    graphqlHashes: hashes,
    metadataKinds,
    metadataKindsSource:
      Object.keys(scannedKinds).length > 0
        ? 'bundle_scan'
        : Object.keys(cache.metadataKinds || {}).length > 0
          ? 'compat_cache'
          : 'defaults',
    missingQueries,
    cacheVersion: cache.spotifyVersion || null,
  };
}

export function loadGraphQLHashes(xpuiDir = detectSpotifyXpuiDir(), options = {}) {
  return scanSpotifyBundles({ xpuiDir, ...options }).graphqlHashes;
}

export const loadSearchGraphQLHashes = loadGraphQLHashes;
