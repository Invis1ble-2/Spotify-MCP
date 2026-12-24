// Spotify MCP Standalone Desktop Bridge
// Directly bridges Spotify Desktop internal APIs to the local Spotify MCP Server over ws://127.0.0.1
// with ZERO Spicetify dependency (uses native React Fiber + Rspack runtime discovery).
// Also coexists cleanly if Spicetify is installed for themes/extensions.

(async function SpotifyMCPBridge() {
  if (window.__SPOTIFY_MCP_BRIDGE_ACTIVE__) {
    console.debug('[spotify-mcp] Bridge already active, skipping duplicate load.');
    return;
  }
  window.__SPOTIFY_MCP_BRIDGE_ACTIVE__ = true;

  const BRIDGE_VERSION = '__SPOTIFY_MCP_BRIDGE_VERSION__'.startsWith('__SPOTIFY_')
    ? '0.6.0'
    : '__SPOTIFY_MCP_BRIDGE_VERSION__';
  const DEFAULT_HOST = '127.0.0.1';
  const DEFAULT_PORT = Number('__SPICETIFY_MCP_PORT__') || 29487;
  const RAW_DEFAULT_TOKEN = '__SPICETIFY_MCP_TOKEN__';
  const DEFAULT_TOKEN = RAW_DEFAULT_TOKEN.startsWith('__SPICETIFY_') ? '' : RAW_DEFAULT_TOKEN;
  const STORAGE_PORT_KEY = 'spicetify-mcp:port';
  const STORAGE_TOKEN_KEY = 'spicetify-mcp:token';

  const MCP_ICON_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="3.25" cy="8" r="1.75" fill="currentColor" stroke="none"/>' +
    '<circle cx="12.75" cy="8" r="1.75" fill="currentColor" stroke="none"/>' +
    '<path d="M5 8h1.5l1-3.25 1.5 6.5 1-3.25H11"/>' +
    '<path d="M4.2 3.8A5.75 5.75 0 0 1 11.8 3.8"/>' +
    '<path d="M11.8 12.2A5.75 5.75 0 0 1 4.2 12.2"/>' +
    '</svg>';

  const REPEAT_MAP = { 0: 'off', 1: 'context', 2: 'track' };
  const REPEAT_REVERSE = { off: 0, context: 1, track: 2 };
  const BATCH_SIZE = 100;

  const TARGET_GRAPHQL_NAMES = new Set([
    'searchDesktop',
    'searchTracks',
    'searchArtists',
    'searchAlbums',
    'searchPlaylists',
    'searchModalResults',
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
  ]);

  const DEFAULT_METADATA_KINDS = {
    TRACK_DESCRIPTOR: 6,
    TRACK_EXTRA_DESCRIPTORS: 94,
    BEATS: 217,
    VOCAL_ACTIVITY: 218,
    MIXABILITY: 219,
    AUDIO_ATTRIBUTES_V2: 222,
    THREEBAND_WAVEFORMS: 237,
    COMMON_TRANSITION_POINT: 247,
    SPEEDABILITY: 257,
  };

  function safeStringify(value) {
    return JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // =========================================================
  // Standalone Spotify Runtime Adapter (Zero Spicetify Dependency)
  // =========================================================

  const BASE62_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const BASE62_MAP = new Map();
  for (let i = 0; i < BASE62_ALPHABET.length; i++) {
    BASE62_MAP.set(BASE62_ALPHABET[i], BigInt(i));
  }

  const NativeURI = {
    idToHex(base62Id) {
      if (typeof base62Id !== 'string' || !base62Id.length) return null;
      let acc = 0n;
      for (let i = 0; i < base62Id.length; i++) {
        const val = BASE62_MAP.get(base62Id[i]);
        if (val === undefined) return null;
        acc = acc * 62n + val;
      }
      return acc.toString(16).padStart(32, '0');
    },
    hexToId(hexStr) {
      if (typeof hexStr !== 'string') return null;
      const clean = hexStr.trim().replace(/^0x/i, '');
      if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
      let acc = BigInt('0x' + clean);
      if (acc === 0n) return '0'.repeat(22);
      let out = '';
      while (acc > 0n) {
        out = BASE62_ALPHABET[Number(acc % 62n)] + out;
        acc = acc / 62n;
      }
      return out.padStart(22, '0');
    },
    from(input) {
      if (typeof input !== 'string') return null;
      const raw = input.trim();
      if (!raw) return null;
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
            return { type, id, uri: `spotify:${type}:${id}`, toURLPath: () => `/${type}/${id}` };
          }
        } catch {
          return null;
        }
      }
      if (raw.startsWith('spotify:')) {
        const parts = raw.split(':');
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
          return { type: 'collection', username: parts[2], id: null, uri: raw, toURLPath: () => '/collection/tracks' };
        }
        if (parts.length >= 3 && parts[1] && parts[2]) {
          const type = parts[1].toLowerCase();
          const id = parts[2];
          return { type, id, uri: raw, toURLPath: () => `/${type}/${id}` };
        }
      }
      return null;
    },
  };

  let cachedRspackRequire = null;
  function getRspackRequire() {
    if (cachedRspackRequire) return cachedRspackRequire;
    try {
      const chunk = window.rspackChunk || window.rspackChunkclient_web || window.webpackChunkclient_web;
      if (chunk && typeof chunk.push === 'function') {
        let req = null;
        chunk.push([
          [Symbol('spotify-mcp-probe')],
          {},
          (r) => {
            req = r;
          },
        ]);
        if (req) {
          cachedRspackRequire = req;
          return req;
        }
      }
    } catch {
      // chunk not ready yet
    }
    return null;
  }

  function isRawPlatformCandidate(v) {
    return (
      Boolean(v) &&
      typeof v === 'object' &&
      typeof v.getRegistry === 'function' &&
      (typeof v.getGraphQLLoader === 'function' ||
        typeof v.getEventSender === 'function' ||
        typeof v.getAuthorizationAPI === 'function' ||
        typeof v.getPlayerAPI === 'function')
    );
  }

  function isUnwrappedPlatformCandidate(v) {
    return (
      Boolean(v) &&
      typeof v === 'object' &&
      Boolean(v.Registry) &&
      (Boolean(v.PlayerAPI) || Boolean(v.PlaylistAPI) || Boolean(v.RootlistAPI))
    );
  }

  function discoverPlatformViaReactFiber() {
    const roots = [];
    for (const sel of ['#main', '#app', '#root']) {
      const el = document.querySelector(sel);
      if (el) roots.push(el);
    }
    if (document.body) {
      roots.push(document.body);
      for (let i = 0; i < Math.min(8, document.body.children.length); i++) {
        roots.push(document.body.children[i]);
      }
    }

    const queue = [];
    const seen = new Set();
    for (const el of roots) {
      if (!el || typeof el !== 'object') continue;
      for (const key of Object.keys(el)) {
        if (key.startsWith('__reactFiber$') || key.startsWith('__reactContainer$')) {
          const val = el[key];
          const startFiber = val?.current || val;
          if (startFiber && !seen.has(startFiber)) {
            seen.add(startFiber);
            queue.push(startFiber);
          }
        }
      }
    }

    let visited = 0;
    const MAX_NODES = 6000;
    while (queue.length > 0 && visited < MAX_NODES) {
      const fiber = queue.shift();
      visited++;
      if (!fiber || typeof fiber !== 'object') continue;

      const pv = fiber.memoizedProps?.value;
      if (isRawPlatformCandidate(pv)) return { raw: pv, unwrapped: false, strategy: 'react_fiber' };
      if (isUnwrappedPlatformCandidate(pv)) return { raw: pv, unwrapped: true, strategy: 'react_fiber' };

      const pp = fiber.memoizedProps?.platform;
      if (isRawPlatformCandidate(pp)) return { raw: pp, unwrapped: false, strategy: 'react_fiber' };
      if (isUnwrappedPlatformCandidate(pp)) return { raw: pp, unwrapped: true, strategy: 'react_fiber' };

      for (const next of [fiber.return, fiber.child, fiber.sibling]) {
        if (next && !seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return null;
  }

  function discoverPlatformViaRspackContext(req) {
    const cache = req?.c;
    if (!cache || typeof cache !== 'object') return null;
    const contextSym = Symbol.for('react.context');

    for (const mod of Object.values(cache)) {
      const exp = mod?.exports;
      if (!exp || typeof exp !== 'object') continue;
      const candidates = [exp];
      try {
        for (const k of Object.keys(exp)) {
          const v = exp[k];
          if (v && typeof v === 'object') candidates.push(v);
        }
      } catch {
        // skip getter errors
      }
      for (const c of candidates) {
        if (c.$$typeof === contextSym || '_currentValue' in c || '_currentValue2' in c) {
          for (const val of [c._currentValue, c._currentValue2]) {
            if (isRawPlatformCandidate(val)) return { raw: val, unwrapped: false, strategy: 'rspack_context' };
            if (isUnwrappedPlatformCandidate(val)) return { raw: val, unwrapped: true, strategy: 'rspack_context' };
          }
        }
      }
    }
    return null;
  }

  function unwrapPlatform(raw, alreadyUnwrapped) {
    const platform = {};
    if (alreadyUnwrapped) {
      Object.assign(platform, raw);
    } else {
      for (const key of Object.keys(raw)) {
        if (key === 'getServiceWorkerMessenger') {
          platform[key] = raw[key];
          continue;
        }
        if (key.startsWith('get') && typeof raw[key] === 'function' && raw[key].length === 0) {
          try {
            const val = raw[key]();
            // Skip Promise-returning async getters so sync properties stay clean
            if (val && typeof val.then === 'function') {
              platform[key] = raw[key];
            } else {
              platform[key.slice(3)] = val;
            }
          } catch {
            // optional getter
          }
        } else {
          platform[key] = raw[key];
        }
      }
    }

    // Resolve every *API service registered in Spotify's DI Registry
    const reg = platform.Registry;
    const osName = String(platform.operatingSystem || platform.PlatformData?.os_name || '');
    if (reg?._map && typeof reg.resolve === 'function') {
      try {
        for (const [sym] of reg._map.entries()) {
          const desc = typeof sym?.description === 'string' ? sym.description : '';
          if (!desc || !desc.endsWith('API')) continue;
          if (desc === 'ExclusiveModeAPI' && /linux/i.test(osName)) continue;
          if (!Object.hasOwn(platform, desc)) {
            try {
              platform[desc] = reg.resolve(sym);
            } catch {
              // ignore optional uninitialized service
            }
          }
        }
      } catch {
        // ignore map iteration error
      }
    }

    return platform;
  }

  function introspectRspackRuntime(req) {
    const graphqlDefs = {};
    const metadataKinds = {};
    let mdataSource = null;

    // 1. Inspect already-loaded module exports in r.c (instant, zero side effects)
    const cache = req?.c;
    if (cache && typeof cache === 'object') {
      for (const mod of Object.values(cache)) {
        const exp = mod?.exports;
        if (!exp || typeof exp !== 'object') continue;
        const vals = [exp];
        try {
          for (const k of Object.keys(exp)) {
            const v = exp[k];
            if (v && typeof v === 'object') vals.push(v);
          }
        } catch {
          // ignore getters
        }
        for (const obj of vals) {
          if (
            !mdataSource &&
            typeof obj.TRACK_DESCRIPTOR === 'number' &&
            typeof obj.AUDIO_ATTRIBUTES_V2 === 'number' &&
            typeof obj.VOCAL_ACTIVITY === 'number'
          ) {
            for (const key of Object.keys(DEFAULT_METADATA_KINDS)) {
              if (typeof obj[key] === 'number' && obj[key] > 0) {
                metadataKinds[key] = obj[key];
              }
            }
            if (Object.keys(metadataKinds).length >= 5) {
              mdataSource = 'rspack_live';
            }
          }
          if (
            typeof obj.name === 'string' &&
            typeof obj.sha256Hash === 'string' &&
            /^[0-9a-f]{64}$/i.test(obj.sha256Hash)
          ) {
            if (TARGET_GRAPHQL_NAMES.has(obj.name) && !graphqlDefs[obj.name]) {
              graphqlDefs[obj.name] = {
                name: obj.name,
                operation: obj.operation === 'mutation' ? 'mutation' : 'query',
                sha256Hash: obj.sha256Hash,
                source: 'rspack_cache',
              };
            }
          }
        }
      }
    }

    // 2. Read-only source scan of r.m / window.__webpack_modules__ (extracts V8-snapshot-resident
    //    queries like getTrack / getAlbum / queryAlbumTracks / queryWhatsNewFeed without executing modules!)
    const modulesMap = req?.m || window.__webpack_modules__;
    if (modulesMap && typeof modulesMap === 'object') {
      const defRe = /["']([A-Za-z0-9_]+)["']\s*,\s*["'](query|mutation)["']\s*,\s*["']([0-9a-f]{64})["']/g;
      const enumRe = /\[[\w$]+\.([A-Z][A-Z0-9_]{3,})=(\d{1,4})\]="\1"/g;
      const ids = Object.keys(modulesMap);
      for (let i = 0; i < ids.length; i++) {
        const fn = modulesMap[ids[i]];
        if (typeof fn !== 'function') continue;
        let src;
        try {
          src = Function.prototype.toString.call(fn);
        } catch {
          continue;
        }
        if (!src || src.length < 40) continue;

        if (src.includes('"query"') || src.includes("'query'") || src.includes('"mutation"') || src.includes("'mutation'")) {
          defRe.lastIndex = 0;
          let m;
          while ((m = defRe.exec(src)) !== null) {
            const [, name, operation, sha256Hash] = m;
            if (TARGET_GRAPHQL_NAMES.has(name) && !graphqlDefs[name]) {
              graphqlDefs[name] = { name, operation, sha256Hash, source: 'rspack_snapshot' };
            }
          }
        }

        if (!mdataSource && src.includes('TRACK_DESCRIPTOR') && src.includes('AUDIO_ATTRIBUTES_V2')) {
          enumRe.lastIndex = 0;
          let m;
          while ((m = enumRe.exec(src)) !== null) {
            const [, enumName, numStr] = m;
            if (Object.hasOwn(DEFAULT_METADATA_KINDS, enumName)) {
              const num = Number(numStr);
              if (Number.isInteger(num) && num > 0) metadataKinds[enumName] = num;
            }
          }
          if (Object.keys(metadataKinds).length >= 5) {
            mdataSource = 'rspack_snapshot';
          }
        }
      }
    }

    return { graphqlDefs, metadataKinds, mdataSource };
  }

  function createNativeCosmos(platform) {
    function getRawCosmos() {
      if (platform.PlayerAPI?._cosmos) return platform.PlayerAPI._cosmos;
      try {
        return platform.Registry?.resolve?.(Symbol.for('Cosmos')) || null;
      } catch {
        return null;
      }
    }

    async function getAccessToken() {
      const auth = platform.AuthorizationAPI;
      if (!auth) throw new Error('AuthorizationAPI unavailable on Platform');
      const state = auth.getState?.();
      if (state?.token?.accessToken) return state.token.accessToken;
      if (typeof auth.getToken === 'function') {
        const t = await auth.getToken();
        if (t?.accessToken) return t.accessToken;
      }
      throw new Error('Spotify access token unavailable from AuthorizationAPI');
    }

    async function request(method, urlStr, body) {
      const parsed = new URL(urlStr);
      if (parsed.protocol === 'sp:' || parsed.protocol === 'wg:') {
        const raw = getRawCosmos();
        if (!raw || typeof raw[method] !== 'function') {
          throw new Error(`Native Cosmos IPC unavailable for ${parsed.protocol}`);
        }
        return raw[method](urlStr, body);
      }

      const httpMethod = method === 'del' ? 'DELETE' : method.toUpperCase();
      const headers = { 'Content-Type': 'application/json' };
      const isSpotifyApi = parsed.hostname === 'api.spotify.com';
      const isSpClient = parsed.hostname.includes('spotify.com') && parsed.hostname.includes('spclient');

      if (isSpotifyApi || isSpClient) {
        const token = await getAccessToken();
        headers.Authorization = `Bearer ${token}`;
        if (isSpClient) {
          if (platform.version) headers['Spotify-App-Version'] = String(platform.version);
          if (platform.PlatformData?.app_platform) {
            headers['App-Platform'] = String(platform.PlatformData.app_platform);
          }
        }
      }

      let finalUrl = parsed.toString();
      const fetchOpts = { method: httpMethod, headers };
      if (body !== undefined && body !== null) {
        if (httpMethod === 'GET') {
          const qs = new URLSearchParams(body).toString();
          if (qs) finalUrl += (finalUrl.includes('?') ? '&' : '?') + qs;
        } else {
          fetchOpts.body = !Array.isArray(body) && typeof body === 'object' ? JSON.stringify(body) : body;
        }
      }

      const res = await fetch(finalUrl, fetchOpts);
      if (!res.ok) {
        return { code: res.status, error: res.statusText, message: 'Failed to fetch' };
      }
      const text = await res.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }

    return {
      get: (url, params) => request('get', url, params),
      post: (url, body) => request('post', url, body),
      put: (url, body) => request('put', url, body),
      del: (url, body) => request('del', url, body),
      patch: (url, body) => request('patch', url, body),
      hasNativeIpc: () => Boolean(getRawCosmos()),
      hasAuthToken: () => Boolean(platform.AuthorizationAPI?.getState?.()?.token?.accessToken),
    };
  }

  function createNativeGraphQL(platform, runtimeDefs) {
    let lastStrategy = typeof platform.GraphQLLoader === 'function' ? 'Platform.GraphQLLoader' : 'pathfinder_fetch';

    async function request(def, variables = {}) {
      if (!def?.name || !def?.sha256Hash) {
        throw new Error(`Invalid GraphQL definition: ${JSON.stringify(def)}`);
      }
      if (typeof platform.GraphQLLoader === 'function') {
        try {
          lastStrategy = 'Platform.GraphQLLoader';
          return await platform.GraphQLLoader(def, variables);
        } catch (err) {
          // If native GraphQLLoader rejects with non-GraphQL transport error, try direct Pathfinder v2 fallback
          const token = platform.AuthorizationAPI?.getState?.()?.token?.accessToken;
          if (!token) throw err;
        }
      }

      const token = platform.AuthorizationAPI?.getState?.()?.token?.accessToken;
      if (!token) {
        throw new Error('Neither Platform.GraphQLLoader nor AuthorizationAPI token is available for GraphQL.');
      }
      lastStrategy = 'pathfinder_fetch';
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      };
      if (platform.version) headers['Spotify-App-Version'] = String(platform.version);
      if (platform.PlatformData?.app_platform) headers['App-Platform'] = String(platform.PlatformData.app_platform);

      const res = await fetch('https://api-partner.spotify.com/pathfinder/v2/query', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationName: def.name,
          variables,
          extensions: { persistedQuery: { version: 1, sha256Hash: def.sha256Hash } },
        }),
      });
      if (!res.ok) {
        throw new Error(`Pathfinder GraphQL HTTP ${res.status}: ${res.statusText}`);
      }
      return res.json();
    }

    return {
      Definitions: runtimeDefs,
      Request: request,
      getStrategy: () => lastStrategy,
    };
  }

  function createNativePlayer(platform, cosmos, uriHelper) {
    const listeners = { songchange: [], onplaypause: [] };
    let lastNonZeroVolume = 0.8;

    const getOrigin = () => platform.PlayerAPI;
    const getState = () => getOrigin()?._state || getOrigin()?.getState?.() || null;

    const player = {
      get origin() {
        return getOrigin();
      },
      get data() {
        const st = getState();
        return st?.item ? st : null;
      },
      addEventListener(type, fn) {
        if (typeof fn !== 'function') return;
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners[type];
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatchEvent(ev) {
        const arr = listeners[ev?.type] || [];
        for (const fn of arr) {
          try {
            fn(ev);
          } catch {
            // isolate listener failure
          }
        }
      },
      getDuration() {
        return getState()?.duration ?? 0;
      },
      getProgress() {
        const st = getState();
        if (!st) return 0;
        return (st.isPaused ? 0 : Math.max(0, Date.now() - (st.timestamp || Date.now()))) + (st.positionAsOfTimestamp || 0);
      },
      isPlaying() {
        const st = getState();
        return Boolean(st && !st.isPaused);
      },
      getRepeat() {
        return getState()?.repeat ?? 0;
      },
      setRepeat(mode) {
        return getOrigin()?.setRepeat?.(mode);
      },
      getShuffle() {
        return Boolean(getState()?.shuffle);
      },
      setShuffle(val) {
        return getOrigin()?.setShuffle?.(Boolean(val));
      },
      getVolume() {
        const v = platform.PlaybackAPI?._volume;
        return typeof v === 'number' ? v : null;
      },
      setVolume(vol) {
        const clamped = Math.max(0, Math.min(1, Number(vol)));
        if (clamped > 0.01) lastNonZeroVolume = clamped;
        return platform.PlaybackAPI?.setVolume?.(clamped);
      },
      getMute() {
        return player.getVolume() === 0;
      },
      setMute(mute) {
        const wantMute = Boolean(mute);
        if (typeof platform.PlaybackAPI?.setMute === 'function') {
          return platform.PlaybackAPI.setMute(wantMute);
        }
        const curVol = player.getVolume();
        if (wantMute === (curVol === 0)) return;
        const btn = document.querySelector('[data-testid="volume-bar-toggle-mute-button"], .volume-bar__icon-button');
        if (btn) {
          btn.click();
          return;
        }
        if (wantMute) {
          if (typeof curVol === 'number' && curVol > 0.01) lastNonZeroVolume = curVol;
          player.setVolume(0);
        } else {
          player.setVolume(lastNonZeroVolume || 0.8);
        }
      },
      getHeart() {
        const st = getState();
        return st?.item?.metadata?.['collection.in_collection'] === 'true';
      },
      setHeart(liked) {
        const uri = getState()?.item?.uri;
        if (!uri || !platform.LibraryAPI) return;
        return liked ? platform.LibraryAPI.add({ uris: [uri] }) : platform.LibraryAPI.remove({ uris: [uri] });
      },
      toggleHeart() {
        return player.setHeart(!player.getHeart());
      },
      formatTime(ms) {
        const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec - mins * 60;
        return `${mins}:${secs > 9 ? '' : '0'}${secs}`;
      },
      play() {
        return getOrigin()?.resume?.();
      },
      pause() {
        return getOrigin()?.pause?.();
      },
      togglePlay() {
        return player.isPlaying() ? player.pause() : player.play();
      },
      next() {
        return getOrigin()?.skipToNext?.();
      },
      back() {
        return getOrigin()?.skipToPrevious?.();
      },
      seek(pos) {
        const st = getState();
        const target = !Number.isInteger(pos) && pos >= 0 && pos <= 1 && st?.duration ? Math.round(pos * st.duration) : pos;
        return getOrigin()?.seekTo?.(target);
      },
      playUri(uri, context = {}, options = {}) {
        return getOrigin()?.play?.({ uri }, context, options);
      },
    };

    // Wire real-time songchange / onplaypause events directly from PlayerAPI._events
    let lastState = getState();
    const eventsTarget = getOrigin()?._events || getOrigin()?.getEvents?.();
    if (eventsTarget?.addListener) {
      eventsTarget.addListener('update', ({ data }) => {
        const next = data?.item ? data : null;
        if (lastState?.item?.uri !== next?.item?.uri) {
          player.dispatchEvent({ type: 'songchange', data: next });
        }
        if (lastState?.isPaused !== next?.isPaused) {
          player.dispatchEvent({ type: 'onplaypause', data: next });
        }
        lastState = next;
      });
    }

    async function addToQueue(items) {
      const q = getOrigin()?._queue;
      if (q?.addToQueue) return q.addToQueue(items);
      if (typeof getOrigin()?.addToQueue === 'function') return getOrigin().addToQueue(items);
      throw new Error('PlayerAPI queue service is unavailable on this Spotify client.');
    }

    async function getAudioData(uri) {
      const target = uri || player.data?.item?.uri;
      const parsed = uriHelper.from(target);
      if (!parsed || parsed.type !== 'track' || !parsed.id) {
        throw new Error(`Invalid track URI for audio analysis: ${target}`);
      }
      return cosmos.get(`https://spclient.wg.spotify.com/audio-attributes/v1/audio-analysis/${parsed.id}?format=json`);
    }

    return { player, addToQueue, getAudioData };
  }

  // Zero-dependency pure-DOM Toast Notification
  let toastTimer = null;
  function showNativeNotification(message, isError = false, durationMs = 2800) {
    try {
      let el = document.getElementById('smcp-native-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'smcp-native-toast';
        Object.assign(el.style, {
          position: 'fixed',
          left: '50%',
          bottom: '96px',
          transform: 'translateX(-50%) translateY(8px)',
          zIndex: '2147483645',
          padding: '10px 18px',
          borderRadius: '999px',
          fontSize: '13px',
          fontWeight: '600',
          color: '#ffffff',
          boxShadow: '0 8px 28px rgba(0,0,0,0.48)',
          opacity: '0',
          pointerEvents: 'none',
          transition: 'opacity 180ms ease, transform 180ms ease',
          fontFamily: 'var(--font-family, system-ui, -apple-system, sans-serif)',
        });
        document.body.appendChild(el);
      }
      el.textContent = String(message || '');
      el.style.background = isError ? '#dc2626' : '#1db954';
      el.style.opacity = '1';
      el.style.transform = 'translateX(-50%) translateY(0)';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        el.style.opacity = '0';
        el.style.transform = 'translateX(-50%) translateY(8px)';
      }, durationMs);
    } catch {
      // ignore DOM errors
    }
  }

  let serverGraphqlHashes = {};
  let serverMetadataKinds = {};
  let runtimeMetadataKinds = {};
  let runtimeMetadataKindSource = 'defaults';

  function mdataKind(name) {
    if (typeof runtimeMetadataKinds[name] === 'number') return runtimeMetadataKinds[name];
    if (typeof serverMetadataKinds[name] === 'number') return serverMetadataKinds[name];
    return DEFAULT_METADATA_KINDS[name];
  }

  async function initStandaloneRuntime() {
    const startedAt = Date.now();
    let discovered = null;
    let rspackReq = null;

    while (!discovered) {
      rspackReq = rspackReq || getRspackRequire();

      // Priority 1: Pure React Fiber walk (zero Spicetify, zero bundler hooks)
      discovered = discoverPlatformViaReactFiber();

      // Priority 2: Rspack module cache React Context _currentValue
      if (!discovered && rspackReq) {
        discovered = discoverPlatformViaRspackContext(rspackReq);
      }

      // Priority 3: Emergency coexistence fallback if neither native path resolved after 4s
      if (!discovered && Date.now() - startedAt > 4000) {
        if (window.Spicetify?._platform) {
          discovered = { raw: window.Spotify._platform, unwrapped: false, strategy: 'spicetify_fallback' };
        } else if (window.Spicetify?.Platform?.PlayerAPI) {
          discovered = { raw: window.Spotify.Platform, unwrapped: true, strategy: 'spicetify_fallback' };
        }
      }

      if (discovered) {
        const candidate = unwrapPlatform(discovered.raw, discovered.unwrapped);
        if (candidate.PlayerAPI && candidate.PlaylistAPI && candidate.RootlistAPI) {
          const rspackIntro = introspectRspackRuntime(rspackReq || getRspackRequire());
          runtimeMetadataKinds = rspackIntro.metadataKinds || {};
          if (rspackIntro.mdataSource) {
            runtimeMetadataKindSource = rspackIntro.mdataSource;
          }

          const cosmos = createNativeCosmos(candidate);
          const graphql = createNativeGraphQL(candidate, rspackIntro.graphqlDefs);
          const { player, addToQueue, getAudioData } = createNativePlayer(candidate, cosmos, NativeURI);
          const spicetifyPresent = Boolean(window.Spicetify?.Config || window.Spicetify?.Platform);

          console.log(
            `[spotify-mcp] Standalone runtime ready via ${discovered.strategy} ` +
              `(Spotify ${candidate.version || 'unknown'}, snapshotGQL=${Object.keys(rspackIntro.graphqlDefs).length}, ` +
              `mdataEnums=${Object.keys(runtimeMetadataKinds).length}/${Object.keys(DEFAULT_METADATA_KINDS).length})`
          );

          return {
            Platform: candidate,
            CosmosAsync: cosmos,
            GraphQL: graphql,
            Player: player,
            get Queue() {
              return candidate.PlayerAPI?._queue?._state ?? candidate.PlayerAPI?._queue?._queue ?? null;
            },
            addToQueue,
            getAudioData,
            URI: NativeURI,
            showNotification: showNativeNotification,
            diagnostics: {
              bridgeVersion: BRIDGE_VERSION,
              runtimeMode: spicetifyPresent ? 'coexist' : 'standalone',
              platformStrategy: discovered.strategy,
              spicetifyPresent,
              spicetifyVersion: window.Spicetify?.Config?.version || null,
              spotifyVersion: candidate.version || null,
              operatingSystem: candidate.operatingSystem || candidate.PlatformData?.os_name || null,
              appPlatform: candidate.PlatformData?.app_platform || null,
              serviceCount: Object.keys(candidate).length,
              runtimeGraphqlCount: Object.keys(rspackIntro.graphqlDefs).length,
              runtimeMetadataKindSource,
            },
            compatReport: {
              spotifyVersion: candidate.version || null,
              graphqlHashes: rspackIntro.graphqlDefs,
              metadataKinds: runtimeMetadataKinds,
            },
          };
        }
        discovered = null;
      }

      await sleep(200);
    }
  }

  const Spotify = await initStandaloneRuntime();

  function isValidPort(value) {
    return Number.isInteger(value) && value >= 1024 && value <= 65535;
  }

  function getBridgeConfig() {
    let port = DEFAULT_PORT;
    let token = DEFAULT_TOKEN;
    try {
      const savedPort = Number(localStorage.getItem(STORAGE_PORT_KEY));
      if (isValidPort(savedPort)) port = savedPort;
      const savedToken = localStorage.getItem(STORAGE_TOKEN_KEY);
      if (savedToken) token = savedToken;
    } catch {
      // ignore storage access issues
    }
    return { host: DEFAULT_HOST, port, token };
  }

  function setCustomPort(port) {
    if (!isValidPort(port)) {
      throw new Error('Port must be an integer between 1024 and 65535');
    }
    try {
      if (port === DEFAULT_PORT) {
        localStorage.removeItem(STORAGE_PORT_KEY);
      } else {
        localStorage.setItem(STORAGE_PORT_KEY, String(port));
      }
    } catch {
      // ignore storage errors
    }
  }

  // Bridge runtime config helpers

  // =========================================================
  // Formatting helpers
  // =========================================================

  function formatPlayerTrack(item) {
    if (!item) return null;
    const artists = Array.isArray(item.artists)
      ? item.artists.map((a) => ({ name: a.name, uri: a.uri }))
      : item.metadata?.artist_name
        ? [{ name: item.metadata.artist_name, uri: item.metadata.artist_uri || null }]
        : [];
    return {
      uri: item.uri || null,
      uid: item.uid || null,
      name: item.name || item.metadata?.title || null,
      type: item.type || item.mediaType || 'track',
      artists,
      album: item.album
        ? { name: item.album.name, uri: item.album.uri }
        : item.metadata?.album_title
          ? { name: item.metadata.album_title, uri: item.metadata.album_uri || null }
          : null,
      durationMs:
        item.duration?.milliseconds ??
        (item.metadata?.duration ? Number(item.metadata.duration) : null),
      isLocal: Boolean(item.isLocal),
      isExplicit: Boolean(item.isExplicit || item.metadata?.is_explicit === 'true'),
    };
  }

  function formatQueueEntry(entry) {
    if (!entry) return null;
    const track = entry.contextTrack || entry;
    const meta = track.metadata || {};
    const artists = [];
    if (meta.artist_name) {
      artists.push({ name: meta.artist_name, uri: meta.artist_uri || null });
    }
    for (let i = 1; i <= 5; i++) {
      if (meta[`artist_name:${i}`]) {
        artists.push({ name: meta[`artist_name:${i}`], uri: meta[`artist_uri:${i}`] || null });
      }
    }
    const provider = entry.provider || track.provider || 'context';
    return {
      uri: track.uri || null,
      uid: track.uid || null,
      name: meta.title || track.name || null,
      artists,
      album: meta.album_title ? { name: meta.album_title, uri: meta.album_uri || null } : null,
      durationMs: meta.duration ? Number(meta.duration) : null,
      provider,
      isManuallyQueued: provider === 'queue',
    };
  }

  function formatPlaylistTrack(item, index) {
    if (!item) return null;
    const artists = Array.isArray(item.artists)
      ? item.artists.map((a) => ({ name: a.name, uri: a.uri }))
      : [];
    return {
      index,
      uri: item.uri || null,
      uid: item.uid || item.rowId || null,
      name: item.name || null,
      artists,
      album: item.album ? { name: item.album.name, uri: item.album.uri } : null,
      durationMs: item.duration?.milliseconds ?? item.duration ?? null,
      addedAt: item.addedAt || null,
      isLocal: Boolean(item.isLocal),
      isPlayable: item.isPlayable !== false,
    };
  }

  function getActiveDevice() {
    try {
      const connectApi = Spotify.Platform?.ConnectAPI;
      const active = connectApi?.getActiveDevice?.();
      if (active) {
        return {
          id: active.id || null,
          name: active.name || null,
          type: active.type || null,
          isActive: Boolean(active.isActive ?? true),
          isLocal: Boolean(active.isLocal ?? active.isSelf),
        };
      }
      const devices = connectApi?.getDevices?.() || Spotify.Platform?.ConnectDevicesAPI?.getDevices?.() || [];
      const found = devices.find((d) => d.isActive);
      if (found) {
        return {
          id: found.id || null,
          name: found.name || null,
          type: found.type || null,
          isActive: true,
          isLocal: Boolean(found.isLocal ?? found.isSelf),
        };
      }
    } catch {
      // Ignore if ConnectAPI shape differs across versions
    }
    return null;
  }

  function buildPlaylistTree(items, depth = 0, maxDepth = 10) {
    if (!Array.isArray(items) || depth > maxDepth) return [];
    const result = [];
    for (const item of items) {
      if (!item) continue;
      if (item.type === 'folder') {
        result.push({
          type: 'folder',
          name: item.name || 'Untitled Folder',
          uri: item.uri || null,
          children: buildPlaylistTree(item.items || [], depth + 1, maxDepth),
        });
      } else if (item.type === 'playlist') {
        result.push({
          type: 'playlist',
          name: item.name || 'Untitled Playlist',
          uri: item.uri || null,
          trackCount: item.totalLength ?? item.length ?? null,
          owner: item.owner?.displayName || item.owner?.name || item.owner?.username || null,
          isOwnedBySelf: Boolean(item.isOwnedBySelf),
          isCollaborative: Boolean(item.isCollaborative),
        });
      }
    }
    return result;
  }

  function extractSearchItems(section, kind) {
    const rawItems = section?.items || [];
    const results = [];
    for (const entry of rawItems) {
      const data = entry?.item?.data || entry?.data || entry;
      if (!data) continue;
      if (kind === 'track') {
        if (data.__typename && data.__typename !== 'Track' && !data.uri?.startsWith('spotify:track:')) continue;
        results.push({
          type: 'track',
          uri: data.uri || null,
          name: data.name || null,
          artists: (data.artists?.items || []).map((a) => ({
            name: a.profile?.name || a.name || null,
            uri: a.uri || null,
          })),
          album: data.albumOfTrack
            ? { name: data.albumOfTrack.name || null, uri: data.albumOfTrack.uri || null }
            : null,
          durationMs: data.duration?.totalMilliseconds ?? null,
        });
      } else if (kind === 'artist') {
        if (data.__typename && data.__typename !== 'Artist' && !data.uri?.startsWith('spotify:artist:')) continue;
        results.push({
          type: 'artist',
          uri: data.uri || null,
          name: data.profile?.name || data.name || null,
        });
      } else if (kind === 'album') {
        if (data.__typename && data.__typename !== 'Album' && !data.uri?.startsWith('spotify:album:')) continue;
        results.push({
          type: 'album',
          uri: data.uri || null,
          name: data.name || null,
          artists: (data.artists?.items || []).map((a) => ({
            name: a.profile?.name || a.name || null,
            uri: a.uri || null,
          })),
          releaseYear: data.date?.year ?? null,
        });
      } else if (kind === 'playlist') {
        if (data.__typename && data.__typename !== 'Playlist' && !data.uri?.startsWith('spotify:playlist:')) continue;
        results.push({
          type: 'playlist',
          uri: data.uri || null,
          name: data.name || null,
          description: data.description || null,
          owner: data.ownerV2?.data?.name || data.ownerV2?.data?.username || null,
        });
      }
    }
    return {
      totalCount: section?.totalCount ?? results.length,
      items: results,
    };
  }

  function resolveGraphQLDef(name) {
    return (
      Spotify.GraphQL?.Definitions?.[name] ||
      serverGraphqlHashes[name] ||
      window.Spicetify?.GraphQL?.Definitions?.[name] ||
      null
    );
  }

  function resolvePlatformService(name, duckCheck) {
    if (Spotify.Platform?.[name]) return Spotify.Platform[name];
    try {
      const r = Spotify.Platform?.Registry?.resolve?.(Symbol.for(name));
      if (r) return r;
    } catch {
      // ignore
    }
    try {
      const m = Spotify.Platform?.Registry?._map;
      if (m) {
        for (const [sym, val] of m.entries()) {
          if (String(sym).includes(name)) return val?.instance || val;
        }
      }
    } catch {
      // ignore
    }
    if (typeof duckCheck === 'function' && Spotify.Platform) {
      for (const val of Object.values(Spotify.Platform)) {
        try {
          if (val && typeof val === 'object' && duckCheck(val)) return val;
        } catch {
          // ignore
        }
      }
    }
    return null;
  }

  async function runGraphQLQuery(name, variables = {}) {
    const def = resolveGraphQLDef(name);
    if (!def || !Spotify.GraphQL?.Request) {
      throw new Error(`GraphQL query "${name}" definition is unavailable on this Spotify client.`);
    }
    const res = await Spotify.GraphQL.Request(def, variables);
    if (res?.errors?.length) {
      throw new Error(`GraphQL ${name}: ${res.errors.map((e) => e.message).join('; ')}`);
    }
    return res?.data || {};
  }

  function bytesToBase64(rawBytes) {
    if (!rawBytes) return null;
    let u8 = null;
    if (rawBytes instanceof Uint8Array) {
      u8 = rawBytes;
    } else if (Array.isArray(rawBytes)) {
      u8 = Uint8Array.from(rawBytes);
    } else if (typeof rawBytes === 'object') {
      if (rawBytes.value) return bytesToBase64(rawBytes.value);
      const keys = Object.keys(rawBytes);
      if (keys.length > 0 && /^\d+$/.test(keys[0])) {
        u8 = new Uint8Array(keys.length);
        for (const k of keys) {
          const idx = Number(k);
          if (idx >= 0 && idx < u8.length) u8[idx] = Number(rawBytes[k]) & 0xff;
        }
      }
    }
    if (!u8 || u8.length === 0) return null;
    let bin = '';
    const CHUNK = 8192;
    for (let i = 0; i < u8.length; i += CHUNK) {
      bin += String.fromCharCode(...u8.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  async function searchViaCosmosFallback(query, type, limit, offset) {
    const typeParam = type === 'all' ? 'track,artist,album,playlist' : type;
    const url =
      `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}` +
      `&type=${encodeURIComponent(typeParam)}&limit=${limit}&offset=${offset}`;
    const res = await Spotify.CosmosAsync.get(url);
    const out = { source: 'cosmos-fallback', query, type };
    if (res?.tracks) {
      out.tracks = {
        totalCount: res.tracks.total,
        items: (res.tracks.items || []).map((t) => ({
          type: 'track',
          uri: t.uri,
          name: t.name,
          artists: (t.artists || []).map((a) => ({ name: a.name, uri: a.uri })),
          album: t.album ? { name: t.album.name, uri: t.album.uri } : null,
          durationMs: t.duration_ms,
        })),
      };
    }
    if (res?.artists) {
      out.artists = {
        totalCount: res.artists.total,
        items: (res.artists.items || []).map((a) => ({
          type: 'artist',
          uri: a.uri,
          name: a.name,
        })),
      };
    }
    if (res?.albums) {
      out.albums = {
        totalCount: res.albums.total,
        items: (res.albums.items || []).map((al) => ({
          type: 'album',
          uri: al.uri,
          name: al.name,
          artists: (al.artists || []).map((a) => ({ name: a.name, uri: a.uri })),
          releaseYear: al.release_date ? Number(al.release_date.slice(0, 4)) : null,
        })),
      };
    }
    if (res?.playlists) {
      out.playlists = {
        totalCount: res.playlists.total,
        items: (res.playlists.items || [])
          .filter(Boolean)
          .map((p) => ({
            type: 'playlist',
            uri: p.uri,
            name: p.name,
            description: p.description || null,
            owner: p.owner?.display_name || p.owner?.id || null,
          })),
      };
    }
    return out;
  }

  // =========================================================
  // RPC Handlers (12 tools)
  // =========================================================

  const handlers = {
    async get_now_playing() {
      const data = Spotify.Player.data;
      const durationMs = Spotify.Player.getDuration?.() ?? data?.duration ?? 0;
      const progressMs = Spotify.Player.getProgress?.() ?? data?.positionAsOfTimestamp ?? 0;
      const repeatNum = Spotify.Player.getRepeat?.() ?? data?.repeat ?? 0;

      return {
        isPlaying: Boolean(Spotify.Player.isPlaying?.() ?? (data ? !data.isPaused : false)),
        isPaused: Boolean(data?.isPaused ?? true),
        track: formatPlayerTrack(data?.item),
        progressMs,
        durationMs,
        progressFormatted: Spotify.Player.formatTime ? Spotify.Player.formatTime(progressMs) : null,
        durationFormatted: Spotify.Player.formatTime ? Spotify.Player.formatTime(durationMs) : null,
        contextUri: data?.context?.uri || null,
        volume: Spotify.Player.getVolume?.() ?? null,
        isMuted: Boolean(Spotify.Player.getMute?.() ?? false),
        shuffle: Boolean(Spotify.Player.getShuffle?.() ?? data?.shuffle ?? false),
        smartShuffle: Boolean(data?.smartShuffle ?? false),
        repeat: REPEAT_MAP[repeatNum] || 'off',
        isLiked: Boolean(Spotify.Player.getHeart?.() ?? false),
        activeDevice: getActiveDevice(),
        currentRoute: Spotify.Platform?.History?.location?.pathname || null,
      };
    },

    async get_queue({ limit = 30, includePrevious = false } = {}) {
      const q = Spotify.Queue;
      if (!q) {
        return { current: null, nextTracks: [], totalNext: 0 };
      }
      const nextAll = Array.isArray(q.nextTracks) ? q.nextTracks : [];
      const nextTracks = nextAll.slice(0, limit).map(formatQueueEntry).filter(Boolean);
      const manuallyQueuedCount = nextAll.filter((t) => (t?.provider || t?.contextTrack?.provider) === 'queue').length;

      const out = {
        queueRevision: q.queueRevision || null,
        current: formatQueueEntry(q.track),
        manuallyQueuedCount,
        totalNext: nextAll.length,
        nextTracks,
      };

      if (includePrevious) {
        const prevAll = Array.isArray(q.prevTracks) ? q.prevTracks : [];
        out.prevTracks = prevAll.slice(-limit).map(formatQueueEntry).filter(Boolean);
      }
      return out;
    },

    async list_playlists_tree({ includeLikedCount = true, maxDepth = 10 } = {}) {
      const rootlist = await Spotify.Platform.RootlistAPI.getContents();
      const tree = buildPlaylistTree(rootlist?.items || [], 0, maxDepth);

      let likedSongsCount = null;
      if (includeLikedCount && Spotify.Platform.LibraryAPI?.getTracks) {
        try {
          const liked = await Spotify.Platform.LibraryAPI.getTracks({ offset: 0, limit: 1 });
          likedSongsCount = liked?.unfilteredTotalLength ?? liked?.totalLength ?? null;
        } catch {
          likedSongsCount = null;
        }
      }

      return {
        totalTopLevel: tree.length,
        likedSongsCount,
        tree,
      };
    },

    async get_playlist_tracks({ playlistUri, offset = 0, limit = 50 } = {}) {
      if (!playlistUri) throw new Error('playlistUri is required');

      if (playlistUri === 'liked' || playlistUri === 'spotify:collection:tracks') {
        const res = await Spotify.Platform.LibraryAPI.getTracks({ offset, limit });
        const items = (res?.items || []).map((t, i) => formatPlaylistTrack(t, offset + i));
        return {
          playlist: {
            uri: 'liked',
            name: 'Liked Songs',
          },
          total: res?.unfilteredTotalLength ?? res?.totalLength ?? items.length,
          offset,
          limit,
          items,
        };
      }

      let playlistMeta = null;
      let contents = null;
      if (typeof Spotify.Platform.PlaylistAPI.getPlaylist === 'function') {
        const pl = await Spotify.Platform.PlaylistAPI.getPlaylist(playlistUri, {}, { offset, limit });
        playlistMeta = pl?.metadata
          ? {
              uri: pl.metadata.uri || playlistUri,
              name: pl.metadata.name || null,
              description: pl.metadata.description || null,
              owner: pl.metadata.owner?.displayName || pl.metadata.owner?.name || null,
              totalLength: pl.metadata.totalLength ?? pl.contents?.totalLength ?? null,
            }
          : { uri: playlistUri };
        contents = pl?.contents;
      }

      if (!contents) {
        contents = await Spotify.Platform.PlaylistAPI.getContents(playlistUri, { offset, limit });
      }

      const rawItems = contents?.items || [];
      const items = rawItems.map((t, i) => formatPlaylistTrack(t, offset + i));
      return {
        playlist: playlistMeta || { uri: playlistUri },
        total: contents?.totalLength ?? items.length,
        offset,
        limit,
        items,
      };
    },

    async search({ query, type = 'track', limit = 10, offset = 0 } = {}) {
      if (!query) throw new Error('query is required');

      const queryNameByType = {
        track: 'searchTracks',
        artist: 'searchArtists',
        album: 'searchAlbums',
        playlist: 'searchPlaylists',
        all: 'searchDesktop',
      };
      const queryName = queryNameByType[type] || 'searchTracks';
      const def = resolveGraphQLDef(queryName);

      if (def && Spotify.GraphQL?.Request) {
        try {
          const variables = {
            searchTerm: query,
            offset,
            limit,
            numberOfTopResults: Math.min(limit, 20),
            includeAudiobooks: false,
            includeArtistHasConcertsField: false,
            includePreReleases: false,
            includeLocalConcertsField: false,
            includeAuthors: false,
            includeAlbumPreReleases: false,
            includeEpisodeContentRatingsV2: false,
          };

          const res = await Spotify.GraphQL.Request(def, variables);
          if (res?.errors?.length) {
            throw new Error(res.errors.map((e) => e.message).join('; '));
          }
          const searchV2 = res?.data?.searchV2;
          if (!searchV2) {
            throw new Error(`GraphQL ${queryName} returned empty searchV2`);
          }

          if (type === 'track') {
            return { source: 'graphql', query, type, tracks: extractSearchItems(searchV2.tracksV2, 'track') };
          }
          if (type === 'artist') {
            return { source: 'graphql', query, type, artists: extractSearchItems(searchV2.artists, 'artist') };
          }
          if (type === 'album') {
            return { source: 'graphql', query, type, albums: extractSearchItems(searchV2.albumsV2, 'album') };
          }
          if (type === 'playlist') {
            return { source: 'graphql', query, type, playlists: extractSearchItems(searchV2.playlists, 'playlist') };
          }
          return {
            source: 'graphql',
            query,
            type: 'all',
            tracks: extractSearchItems(searchV2.tracksV2, 'track'),
            artists: extractSearchItems(searchV2.artists, 'artist'),
            albums: extractSearchItems(searchV2.albumsV2, 'album'),
            playlists: extractSearchItems(searchV2.playlists, 'playlist'),
          };
        } catch (err) {
          console.warn('[spicetify-mcp] GraphQL search failed, falling back to CosmosAsync:', err);
        }
      }

      return searchViaCosmosFallback(query, type, limit, offset);
    },

    async playback_control(params = {}) {
      const { action } = params;
      switch (action) {
        case 'play':
          Spotify.Player.play();
          break;
        case 'pause':
          Spotify.Player.pause();
          break;
        case 'toggle_play':
          Spotify.Player.togglePlay();
          break;
        case 'next':
          Spotify.Player.next();
          break;
        case 'previous':
          Spotify.Player.back();
          break;
        case 'seek':
          if (typeof params.positionMs !== 'number') throw new Error('positionMs is required for action="seek"');
          Spotify.Player.seek(params.positionMs);
          break;
        case 'set_volume':
          if (typeof params.volume !== 'number') throw new Error('volume (0..1) is required for action="set_volume"');
          Spotify.Player.setVolume(Math.max(0, Math.min(1, params.volume)));
          break;
        case 'set_mute':
          if (typeof params.mute !== 'boolean') throw new Error('mute (boolean) is required for action="set_mute"');
          Spotify.Player.setMute(params.mute);
          break;
        case 'set_shuffle':
          if (typeof params.shuffle !== 'boolean') throw new Error('shuffle (boolean) is required for action="set_shuffle"');
          Spotify.Player.setShuffle(params.shuffle);
          break;
        case 'set_repeat': {
          const mode = REPEAT_REVERSE[params.repeat];
          if (mode === undefined) throw new Error('repeat ("off" | "context" | "track") is required for action="set_repeat"');
          Spotify.Player.setRepeat(mode);
          break;
        }
        case 'toggle_like':
          Spotify.Player.toggleHeart();
          break;
        case 'set_sleep_timer': {
          const timerMap = { off: 0, 5: 1, 10: 2, 15: 3, 30: 4, 45: 5, 60: 6, end_of_track: 7 };
          const rawVal = params.sleepTimer ?? 'off';
          const timerCode = timerMap[String(rawVal)] ?? timerMap[rawVal];
          if (timerCode === undefined) {
            throw new Error('sleepTimer must be "off", "end_of_track", or one of 5, 10, 15, 30, 45, 60 (minutes)');
          }
          if (!Spotify.Platform?.PlayerAPI?.setSleepTimer) {
            throw new Error('PlayerAPI.setSleepTimer is not available on this Spotify client.');
          }
          await Spotify.Platform.PlayerAPI.setSleepTimer(timerCode);
          break;
        }
        case 'set_speed': {
          if (typeof params.speed !== 'number' || !Number.isFinite(params.speed)) {
            throw new Error('speed (0.5..3.5) is required for action="set_speed"');
          }
          const clamped = Math.max(0.5, Math.min(3.5, Math.round(params.speed * 20) / 20));
          if (!Spotify.Platform?.PlayerAPI?.setSpeed) {
            throw new Error('PlayerAPI.setSpeed is not available on this Spotify client.');
          }
          await Spotify.Platform.PlayerAPI.setSpeed(clamped);
          break;
        }
        default:
          throw new Error(`Unsupported playback action: ${action}`);
      }

      await sleep(120);
      return {
        ok: true,
        action,
        nowPlaying: await handlers.get_now_playing(),
      };
    },

    async play_uri({ uri, contextUri } = {}) {
      if (!uri) throw new Error('uri is required');
      if (contextUri && Spotify.Platform?.PlayerAPI?.play) {
        await Spotify.Platform.PlayerAPI.play({ uri: contextUri }, {}, { skipTo: { uri } });
      } else {
        await Spotify.Player.playUri(uri, contextUri ? { uri: contextUri } : {}, {});
      }
      await sleep(150);
      return {
        ok: true,
        uri,
        contextUri: contextUri || null,
        nowPlaying: await handlers.get_now_playing(),
      };
    },

    async add_to_queue({ uris } = {}) {
      if (!Array.isArray(uris) || uris.length === 0) {
        throw new Error('uris must be a non-empty array');
      }
      await Spotify.addToQueue(uris.map((uri) => ({ uri })));
      return {
        ok: true,
        addedCount: uris.length,
        uris,
      };
    },

    async navigate_to({ target } = {}) {
      if (!target) throw new Error('target is required');
      let pathname = target;
      if (!target.startsWith('/')) {
        if (target.startsWith('spotify:search:')) {
          const q = target.slice('spotify:search:'.length);
          pathname = `/search/${encodeURIComponent(q)}`;
        } else {
          const parsed = Spotify.URI.from(target);
          if (!parsed) {
            throw new Error(`Invalid Spotify URI or route path: ${target}`);
          }
          pathname = parsed.toURLPath(true);
        }
      }
      Spotify.Platform.History.push(pathname);
      return {
        ok: true,
        target,
        navigatedTo: pathname,
      };
    },

    async create_playlist({ name, folderUri, trackUris } = {}) {
      if (!name) throw new Error('name is required');
      const location = folderUri ? { after: { uri: folderUri } } : { before: 'start' };
      const playlistUri = await Spotify.Platform.RootlistAPI.createPlaylist(name, location);
      if (!playlistUri) {
        throw new Error('RootlistAPI.createPlaylist returned null');
      }

      let addedCount = 0;
      if (Array.isArray(trackUris) && trackUris.length > 0) {
        // Brief pause for local core-playlist hydration before adding initial tracks
        await sleep(200);
        for (let i = 0; i < trackUris.length; i += BATCH_SIZE) {
          const batch = trackUris.slice(i, i + BATCH_SIZE);
          await Spotify.Platform.PlaylistAPI.add(playlistUri, batch, { after: 'end' });
          addedCount += batch.length;
        }
      }

      return {
        ok: true,
        name,
        playlistUri,
        folderUri: folderUri || null,
        addedCount,
      };
    },

    async add_tracks_to_playlist({ playlistUri, trackUris, position = 'end' } = {}) {
      if (!playlistUri) throw new Error('playlistUri is required');
      if (!Array.isArray(trackUris) || trackUris.length === 0) {
        throw new Error('trackUris must be a non-empty array');
      }

      const posOpt = position === 'start' ? { before: 'start' } : { after: 'end' };
      // If inserting at start with multiple chunks, iterate chunks in reverse so final order matches input
      if (position === 'start') {
        const chunks = [];
        for (let i = 0; i < trackUris.length; i += BATCH_SIZE) {
          chunks.push(trackUris.slice(i, i + BATCH_SIZE));
        }
        for (let i = chunks.length - 1; i >= 0; i--) {
          await Spotify.Platform.PlaylistAPI.add(playlistUri, chunks[i], posOpt);
        }
      } else {
        for (let i = 0; i < trackUris.length; i += BATCH_SIZE) {
          const batch = trackUris.slice(i, i + BATCH_SIZE);
          await Spotify.Platform.PlaylistAPI.add(playlistUri, batch, posOpt);
        }
      }

      let totalLength = null;
      try {
        const meta = await Spotify.Platform.PlaylistAPI.getMetadata(playlistUri);
        totalLength = meta?.totalLength ?? null;
      } catch {
        // optional
      }

      return {
        ok: true,
        playlistUri,
        addedCount: trackUris.length,
        position,
        totalLength,
      };
    },

    async remove_tracks_from_playlist({
      playlistUri,
      items,
      trackUris,
      removeAllDuplicates = false,
      dryRun = false,
    } = {}) {
      if (!playlistUri) throw new Error('playlistUri is required');

      let targets = [];
      if (Array.isArray(items) && items.length > 0) {
        targets = items.map((it) => ({ uri: it.uri, uid: it.uid, name: it.name || null }));
      } else if (Array.isArray(trackUris) && trackUris.length > 0) {
        const remainingCounts = new Map();
        for (const u of trackUris) {
          remainingCounts.set(u, (remainingCounts.get(u) || 0) + 1);
        }
        const wantedSet = new Set(trackUris);
        let offset = 0;
        const pageSize = 200;

        while (true) {
          const page = await Spotify.Platform.PlaylistAPI.getContents(playlistUri, {
            offset,
            limit: pageSize,
          });
          const pageItems = page?.items || [];
          for (const track of pageItems) {
            if (!track?.uri || !wantedSet.has(track.uri)) continue;
            if (!removeAllDuplicates) {
              const left = remainingCounts.get(track.uri) || 0;
              if (left <= 0) continue;
              remainingCounts.set(track.uri, left - 1);
            }
            const uid = track.uid || track.rowId;
            if (uid) {
              targets.push({ uri: track.uri, uid, name: track.name || null });
            }
          }

          offset += pageItems.length;
          const total = page?.totalLength ?? 0;
          if (pageItems.length === 0 || offset >= total) break;
          if (!removeAllDuplicates && [...remainingCounts.values()].every((c) => c <= 0)) break;
        }
      } else {
        throw new Error('Must provide either "items" ([{ uri, uid }]) or "trackUris"');
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          playlistUri,
          matchedCount: targets.length,
          matched: targets,
        };
      }

      for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const batch = targets.slice(i, i + BATCH_SIZE).map(({ uri, uid }) => ({ uri, uid }));
        await Spotify.Platform.PlaylistAPI.remove(playlistUri, batch);
      }

      return {
        ok: true,
        dryRun: false,
        playlistUri,
        removedCount: targets.length,
        removed: targets,
      };
    },

    // =========================================================
    // 4. AI DJ Engine Handlers (v2)
    // =========================================================

    async dj_fetch_track_raw({
      uri,
      includeAudioAnalysis = true,
      includeLyrics = true,
      includeWaveform = true,
    } = {}) {
      const nowState = Spotify.Platform?.PlayerAPI?.getState?.() || {};
      const nowItem = nowState.item || Spotify.Player?.data?.item || null;
      const targetUri = uri || nowItem?.uri;
      if (!targetUri || !targetUri.startsWith('spotify:track:')) {
        throw new Error('A valid spotify:track:... URI is required (or start playing a track first).');
      }
      const trackId = targetUri.split(':')[2];
      const mixApi = getPlaylistMixingApi();
      const metaExt = getMetadataExtensionsApi(mixApi);

      // Build basic track info from nowPlaying if matching, else best-effort fetch
      let trackInfo = null;
      if (nowItem?.uri === targetUri) {
        trackInfo = formatPlayerTrack(nowItem);
      }

      const kBeats = mdataKind('BEATS');
      const kMix = mdataKind('MIXABILITY');
      const kAttr = mdataKind('AUDIO_ATTRIBUTES_V2');
      const kCtp = mdataKind('COMMON_TRANSITION_POINT');
      const kSpeed = mdataKind('SPEEDABILITY');
      const kWave = mdataKind('THREEBAND_WAVEFORMS');
      const kVocal = mdataKind('VOCAL_ACTIVITY');
      const extIds = [kBeats, kMix, kAttr, kCtp, kSpeed];
      if (includeWaveform) extIds.push(kWave, kVocal);

      const [extData, audioData, lyrics, metaFallback] = await Promise.all([
        fetchTrackMetadataExtensions(metaExt, targetUri, extIds),
        includeAudioAnalysis
          ? Spotify.getAudioData(targetUri)
              .then((d) =>
                d
                  ? {
                      track: d.track || null,
                      bars: (d.bars || []).map((b) => ({ start: b.start, duration: b.duration })),
                      beats: (d.beats || []).map((b) => ({ start: b.start, duration: b.duration })),
                      sections: d.sections || [],
                      segments: (d.segments || []).map((s) => ({
                        start: s.start,
                        duration: s.duration,
                        loudness_max: s.loudness_max,
                        pitches: s.pitches,
                        timbre: s.timbre,
                      })),
                    }
                  : null
              )
              .catch(() => null)
          : Promise.resolve(null),
        includeLyrics && Spotify.CosmosAsync?.get
          ? Spotify.CosmosAsync.get(
              `https://spclient.wg.spotify.com/color-lyrics/v2/track/${trackId}?format=json&vocalRemoval=false&market=from_token`
            ).catch(() => null)
          : Promise.resolve(null),
        !trackInfo
          ? fetchTrackMetaFallback(targetUri, trackId)
          : Promise.resolve(null),
      ]);

      const speedRaw = extData[kSpeed]?.value;
      const speedable = speedRaw
        ? (speedRaw[0] === 8 && speedRaw[1] === 1) || Boolean(extData[kSpeed]?.speedable)
        : null;

      return {
        uri: targetUri,
        track: trackInfo || metaFallback || { uri: targetUri, name: null, artists: [], durationMs: null },
        beats: extData[kBeats] || null,
        mixable: extData[kMix]?.mixable ?? null,
        speedable,
        audioAttributes: extData[kAttr] || null,
        vocalActivity: extData[kVocal] ? bytesToBase64(extData[kVocal]) : null,
        commonTransitionPoints: extData[kCtp] ? bytesToBase64(extData[kCtp]) : null,
        waveform: extData[kWave]
          ? {
              sampleRate: extData[kWave].sampleRate || 44100,
              sampleWindowSizeMs: extData[kWave].sampleWindowSizeMs || 20,
              lows: Array.from(extData[kWave].lows || []),
              mids: Array.from(extData[kWave].mids || []),
              highs: Array.from(extData[kWave].highs || []),
            }
          : null,
        audioData,
        lyrics,
      };
    },

    async dj_get_native_transition_candidates({ trackAUri, trackBUri } = {}) {
      if (!trackAUri || !trackBUri) {
        throw new Error('trackAUri and trackBUri are required');
      }
      const mixApi = requirePlaylistMixingApi();
      try {
        return await mixApi.getAutoTransitionCandidatesForTrackPair(trackAUri, trackBUri);
      } catch {
        const autoTransition = await mixApi.getAutoTransitionForTrackPair(trackAUri, trackBUri);
        return { autoTransition, beatmatchedCandidate: null, beatmatchOverrideAllowed: false };
      }
    },

    async dj_get_style_curves({ presetId, volumeStyleId, eqStyleId, filterFxStyleId, loopingStyleId } = {}) {
      const mixApi = requirePlaylistMixingApi();
      let volId = volumeStyleId;
      let eqId = eqStyleId;
      let fltId = filterFxStyleId;
      let loopId = loopingStyleId;
      let presetMeta = null;

      if (Number.isInteger(presetId) && presetId > 0) {
        try {
          const pRes = await mixApi.getStylesForPresetIds([presetId]);
          presetMeta = pRes?.presetStyles?.[0] || null;
          if (presetMeta) {
            if (!Number.isInteger(volId)) volId = presetMeta.volumeStyle?.id ?? presetMeta.volumeStyleId;
            if (!Number.isInteger(eqId)) eqId = presetMeta.eqStyle?.id ?? presetMeta.eqStyleId;
            if (!Number.isInteger(fltId)) fltId = presetMeta.filterFxStyle?.id ?? presetMeta.filterFxStyleId;
            if (!Number.isInteger(loopId)) loopId = presetMeta.loopingStyle?.id ?? presetMeta.loopingStyleId;
          }
        } catch {
          // optional
        }
      }

      const [volRes, eqRes, fltRes, loopRes] = await Promise.all([
        Number.isInteger(volId) && volId > 0
          ? mixApi.getVolumeStylesForVolumeStyleIds([volId], 100).catch(() => null)
          : Promise.resolve(null),
        Number.isInteger(eqId) && eqId > 0
          ? mixApi.getEqStylesForEqStyleIds([eqId], 100).catch(() => null)
          : Promise.resolve(null),
        Number.isInteger(fltId) && fltId > 0
          ? mixApi.getFilterFxStylesForFilterFxStyleIds([fltId], 100).catch(() => null)
          : Promise.resolve(null),
        Number.isInteger(loopId) && loopId > 0
          ? mixApi.getLoopingBlocksForLoopingStyleIds([loopId]).catch(() => null)
          : Promise.resolve(null),
      ]);

      return {
        presetMeta,
        volumeStyle: volRes?.volumeStyles?.[0] || null,
        volumeValueSemantics: volRes?.valueSemantics || null,
        eqStyle: eqRes?.eqStyles?.[0] || null,
        eqValueSemantics: eqRes?.valueSemantics || null,
        filterFxStyle: fltRes?.filterFxStyles?.[0] || null,
        filterFxValueSemantics: fltRes?.valueSemantics || null,
        loopingBlocks: loopRes?.loopingStyleBlocks?.[0] || null,
      };
    },

    async dj_preview_transition(params = {}) {
      const { action = 'play' } = params;
      const mixApi = requirePlaylistMixingApi();

      if (action === 'stop') {
        await mixApi.cleanupTransitionPreview();
        return {
          ok: true,
          action: 'stop',
          active: Boolean(mixApi.isTransitionPreviewActive?.()),
          state: mixApi.getTransitionPreviewState?.() || null,
        };
      }

      if (action === 'status') {
        return {
          ok: true,
          action: 'status',
          active: Boolean(mixApi.isTransitionPreviewActive?.()),
          state: mixApi.getTransitionPreviewState?.() || null,
          progress: mixApi.getTransitionPreviewProgress?.() || null,
        };
      }

      const { trackAUri, trackBUri, contextUri } = params;
      if (!trackAUri || !trackBUri) {
        throw new Error('trackAUri and trackBUri are required for action="play"');
      }

      const recipe = await buildNativeTransitionRecipe(mixApi, params);
      const warnings = collectTransitionWarnings(recipe);
      await mixApi.playTransitionPreview(recipe, contextUri || trackAUri, trackAUri, trackBUri);
      await sleep(180);

      return {
        ok: true,
        action: 'play',
        recipe,
        ...(warnings.length ? { warnings } : {}),
        previewState: mixApi.getTransitionPreviewState?.() || null,
      };
    },

    async dj_set_playlist_mix(params = {}) {
      const { playlistUri, action } = params;
      if (!playlistUri) throw new Error('playlistUri is required');
      const mixApi = requirePlaylistMixingApi();

      if (action === 'enable') {
        await mixApi.setMixState(playlistUri, true);
        return { ok: true, playlistUri, mixEnabled: true };
      }
      if (action === 'disable') {
        await mixApi.setMixState(playlistUri, false);
        return { ok: true, playlistUri, mixEnabled: false };
      }

      // Resolve adjacent pair (trackA -> trackB) & uid inside playlist
      const pair = await resolvePlaylistTransitionPair(playlistUri, params);

      if (action === 'get_transition') {
        const composed = await mixApi.getComposedTransitionForTrackPair(
          playlistUri,
          pair.trackAUri,
          pair.trackBUri,
          { trackAUid: pair.trackAUid }
        );
        return { ok: true, playlistUri, pair, transition: composed };
      }

      if (action === 'play_transition') {
        await mixApi.playTransition(pair.trackAUri, pair.trackBUri, playlistUri, {
          trackAUid: pair.trackAUid,
          trackBUid: pair.trackBUid,
        });
        await sleep(180);
        return {
          ok: true,
          action: 'play_transition',
          playlistUri,
          pair,
          nowPlaying: await handlers.get_now_playing(),
        };
      }

      if (action === 'set_transition') {
        if (params.mode === 'reset_auto') {
          await mixApi.setTransitionForTrack(playlistUri, pair.trackAUid, undefined);
          return { ok: true, action: 'reset_auto', playlistUri, pair };
        }

        const recipe = await buildNativeTransitionRecipe(mixApi, {
          ...params,
          trackAUri: pair.trackAUri,
          trackBUri: pair.trackBUri,
          trackARowId: pair.trackAUid,
          trackBRowId: pair.trackBUid,
        });
        const warnings = collectTransitionWarnings(recipe);
        await mixApi.setTransitionForTrack(playlistUri, pair.trackAUid, recipe);
        return {
          ok: true,
          action: 'set_transition',
          playlistUri,
          pair,
          recipe,
          ...(warnings.length ? { warnings } : {}),
        };
      }

      throw new Error(`Unsupported dj_set_playlist_mix action: ${action}`);
    },

    async dj_live_switch({
      targetUri,
      contextUri,
      mode = 'smooth_fade',
      startAtMs = 0,
      fadeOutMs = 1800,
      fadeInMs = 1500,
      curve = 'scurve',
      eqSweep = 'none',
      crossfadeMs = 5000,
      voiceover = null,
    } = {}) {
      if (!targetUri) throw new Error('targetUri is required');
      const gen = ++liveSwitchGeneration;

      const hasVoiceover = Boolean(
        voiceover &&
          (voiceover.audioBase64 || (voiceover.useSpeechSynthesis && voiceover.text))
      );
      const voTiming = voiceover?.timing || 'during_switch';
      let voInfo = null;

      const performSwitch = async ({ keepDucked = false } = {}) => {
        if (mode === 'crossfade') {
          const playback = Spotify.Platform?.SettingsAPI?.playback;
          if (playback?.audioCrossfade && playback?.audioCrossfadeMs) {
            const clampedMs = Math.max(1000, Math.min(12000, Math.round(crossfadeMs)));
            await playback.audioCrossfade.setValue(true);
            await playback.audioCrossfadeMs.setValue(clampedMs);
          }
          await Spotify.addToQueue([{ uri: targetUri }]);
          await sleep(120);
          Spotify.Player.next();
          await sleep(300);
          if (startAtMs > 0) {
            Spotify.Player.seek(startAtMs);
          }
          return { cancelled: false };
        }

        // Default: smooth_fade (high-FPS volume curve + optional real-time EQ sweep + exact cue jump)
        const rawStartVol = Number(Spotify.Player.getVolume?.() ?? Spotify.Platform?.PlaybackAPI?._volume ?? 0.8);
        const startVol =
          activeDuckState?.mode === 'js_volume_fallback' && Number.isFinite(activeDuckState.originalVolume)
            ? activeDuckState.originalVolume
            : rawStartVol;
        const safeVol = Number.isFinite(startVol) && startVol > 0.05 ? startVol : 0.8;
        const fadeStartVol = Number.isFinite(rawStartVol) && rawStartVol > 0.02 ? rawStartVol : safeVol;
        const fadeEndVol =
          keepDucked && activeDuckState?.mode === 'js_volume_fallback'
            ? activeDuckState.targetVolume
            : safeVol;
        const eqApi = eqSweep !== 'none' ? Spotify.Platform?.EqualizerAPI : null;
        const prevEq = eqApi ? await captureEqSnapshot(eqApi) : null;

        try {
          if (eqApi && prevEq && !prevEq.enabled) {
            eqApi.setEnabledState?.(true);
          }

          // Phase 1: Fade out current track (+ optional EQ sweep)
          if (fadeOutMs > 0 && Spotify.Player.isPlaying?.()) {
            // Cancel any in-flight voiceover duck ramp before driving volume directly
            duckRampGen++;
            await runAudioRamp({
              durationMs: Math.min(10000, fadeOutMs),
              curve,
              isCancelled: () => gen !== liveSwitchGeneration,
              onStep: (t) => {
                Spotify.Player.setVolume(Math.max(0.01, fadeStartVol * (1 - t)));
                if (eqApi && prevEq) applyEqSweepStep(eqApi, prevEq, eqSweep, t);
              },
            });
          }

          if (gen !== liveSwitchGeneration) {
            return { cancelled: true };
          }

          // Phase 2: Switch track & cue to startAtMs
          if (contextUri && Spotify.Platform?.PlayerAPI?.play) {
            await Spotify.Platform.PlayerAPI.play(
              { uri: contextUri },
              {},
              { skipTo: { uri: targetUri }, ...(startAtMs > 0 ? { seekTo: startAtMs } : {}) }
            );
          } else {
            await Spotify.Player.playUri(targetUri, {}, {});
            // Wait briefly for track load before seeking to exact cue point
            for (let i = 0; i < 15; i++) {
              const curUri = Spotify.Platform?.PlayerAPI?.getState?.()?.item?.uri;
              if (curUri === targetUri) break;
              await sleep(80);
            }
            if (startAtMs > 0) {
              Spotify.Player.seek(startAtMs);
            }
          }

          // Phase 3: Smooth fade in + restore EQ
          // When keepDucked is true under JS ducking, fade in up to the ducked target volume;
          // the active voiceover's onended handler will restore safeVol cleanly when speech ends.
          if (fadeInMs > 0) {
            await runAudioRamp({
              durationMs: Math.min(10000, fadeInMs),
              curve,
              isCancelled: () => gen !== liveSwitchGeneration,
              onStep: (t) => {
                Spotify.Player.setVolume(Math.max(0.01, fadeEndVol * t));
                if (eqApi && prevEq) applyEqSweepStep(eqApi, prevEq, eqSweep, 1 - t);
              },
            });
          }

          return { cancelled: false, keepDucked };
        } finally {
          if (gen === liveSwitchGeneration) {
            try {
              Spotify.Player.setVolume(
                keepDucked && activeDuckState?.mode === 'js_volume_fallback'
                  ? activeDuckState.targetVolume
                  : safeVol
              );
            } catch {
              // ignore
            }
            if (eqApi && prevEq) {
              restoreEqSnapshot(eqApi, prevEq);
            }
          }
        }
      };

      if (hasVoiceover && voTiming === 'before_switch') {
        voInfo = await playVoiceoverNow({ ...voiceover, awaitCompletion: true });
        if (gen !== liveSwitchGeneration) {
          return { ok: false, cancelled: true, targetUri, voiceover: voInfo };
        }
        const sw = await performSwitch();
        if (sw.cancelled) return { ok: false, cancelled: true, targetUri, voiceover: voInfo };
      } else if (hasVoiceover && voTiming === 'during_switch') {
        const started = await playVoiceoverNow({ ...voiceover, awaitCompletion: false });
        voInfo = started;
        const leadMs = Math.max(
          300,
          Math.min(
            voiceover.switchDelayMs ?? 1800,
            started.durationMs ? Math.round(started.durationMs * 0.45) : 1800
          )
        );
        await sleep(leadMs);
        if (gen !== liveSwitchGeneration) {
          return { ok: false, cancelled: true, targetUri, voiceover: voInfo };
        }
        const sw = await performSwitch({ keepDucked: true });
        if (sw.cancelled) return { ok: false, cancelled: true, targetUri, voiceover: voInfo };
      } else {
        const sw = await performSwitch();
        if (sw.cancelled) return { ok: false, cancelled: true, targetUri };
        if (hasVoiceover && voTiming === 'after_switch') {
          voInfo = await playVoiceoverNow({ ...voiceover, awaitCompletion: false });
        }
      }

      return {
        ok: true,
        mode,
        targetUri,
        ...(mode === 'crossfade'
          ? { crossfadeMs, startAtMs }
          : { startAtMs, fadeOutMs, fadeInMs, curve, eqSweep }),
        ...(voInfo ? { voiceover: { ...voInfo, timing: voTiming } } : {}),
        nowPlaying: await handlers.get_now_playing(),
      };
    },

    async dj_audio_console(params = {}) {
      const { action = 'get' } = params;
      const playback = Spotify.Platform?.SettingsAPI?.playback || null;
      const quality = Spotify.Platform?.SettingsAPI?.quality || null;
      const social = Spotify.Platform?.SettingsAPI?.social || null;
      const autoPlaySetting = Spotify.Platform?.SettingsAPI?.autoPlay || null;
      const eqApi = Spotify.Platform?.EqualizerAPI || null;
      const singAlongApi = resolvePlatformService('SingAlongAPI');
      const privateSessionApi = resolvePlatformService('PrivateSessionAPI');
      const playbackApi = resolvePlatformService('PlaybackAPI');

      if (action === 'set') {
        if (playback) {
          if (typeof params.crossfade === 'boolean' && playback.audioCrossfade?.setValue) {
            await playback.audioCrossfade.setValue(params.crossfade);
          }
          if (typeof params.crossfadeMs === 'number' && playback.audioCrossfadeMs?.setValue) {
            const ms = Math.max(0, Math.min(12000, Math.round(params.crossfadeMs)));
            await playback.audioCrossfadeMs.setValue(ms);
          }
          if (typeof params.automix === 'boolean' && playback.autoMix?.setValue) {
            await playback.autoMix.setValue(params.automix);
          }
          if (typeof params.gapless === 'boolean' && playback.gapless?.setValue) {
            await playback.gapless.setValue(params.gapless);
          }
        }

        if (singAlongApi) {
          if (typeof params.singAlongEnabled === 'boolean' && singAlongApi.setStatus) {
            await singAlongApi.setStatus(params.singAlongEnabled ? 'enabled' : 'disabled');
          }
          if (typeof params.vocalVolume === 'number' && Number.isFinite(params.vocalVolume) && singAlongApi.setVocalVolume) {
            const v = Math.max(0, Math.min(1, params.vocalVolume));
            await singAlongApi.setVocalVolume(v);
          }
        }

        if (typeof params.privateSession === 'boolean') {
          if (privateSessionApi?.setPrivateSession) {
            await privateSessionApi.setPrivateSession(params.privateSession);
          } else if (social?.privateSession?.setValue) {
            await social.privateSession.setValue(params.privateSession);
          }
        }

        if (quality) {
          if (typeof params.streamingQuality === 'number' && quality.streamingQuality?.setValue) {
            await quality.streamingQuality.setValue(Math.max(0, Math.min(5, Math.round(params.streamingQuality))));
          }
          if (typeof params.normalizeVolume === 'boolean' && quality.normalizeVolume?.setValue) {
            await quality.normalizeVolume.setValue(params.normalizeVolume);
          }
        }
        if (typeof params.autoPlay === 'boolean' && autoPlaySetting?.setValue) {
          await autoPlaySetting.setValue(params.autoPlay);
        }

        if (eqApi) {
          if (typeof params.eqEnabled === 'boolean') {
            eqApi.setEnabledState?.(params.eqEnabled);
          }
          if (typeof params.eqPreset === 'string' && params.eqPreset) {
            eqApi.setActivePreset?.(params.eqPreset);
          }
          if (params.eqBands && typeof params.eqBands === 'object') {
            const targetMap = buildEqBandTargets(params.eqBands);
            const sweepMs = Math.max(0, Math.min(10000, Math.round(params.eqSweepMs || 0)));
            if (sweepMs > 0) {
              const startSnap = await captureEqSnapshot(eqApi);
              await runAudioRamp({
                durationMs: sweepMs,
                curve: 'scurve',
                isCancelled: () => false,
                onStep: (t) => {
                  for (const [key, targetVal] of Object.entries(targetMap)) {
                    const fromVal = startSnap.gains[key] ?? 0;
                    eqApi.setFilterGain(key, Number((fromVal + (targetVal - fromVal) * t).toFixed(1)));
                  }
                },
              });
            } else {
              for (const [key, targetVal] of Object.entries(targetMap)) {
                eqApi.setFilterGain(key, targetVal);
              }
            }
          }
        }
        await sleep(100);
      }

      // Read current state
      const playbackState = {};
      if (playback) {
        for (const [label, key] of [
          ['crossfade', 'audioCrossfade'],
          ['crossfadeMs', 'audioCrossfadeMs'],
          ['automix', 'autoMix'],
          ['gapless', 'gapless'],
          ['monoAudio', 'monoAudio'],
        ]) {
          try {
            playbackState[label] = await playback[key]?.getValue?.();
          } catch {
            playbackState[label] = null;
          }
        }
      }

      let singAlongState = null;
      if (singAlongApi) {
        try {
          singAlongState = {
            supported: Boolean(singAlongApi.getCapabilities?.()?.isSupported),
            status: await singAlongApi.getStatus?.(),
          };
        } catch {
          singAlongState = { supported: false, status: null };
        }
      }

      let privateSession = null;
      try {
        if (privateSessionApi?._scrobble?.getIncognitoMode) {
          const inc = await privateSessionApi._scrobble.getIncognitoMode({});
          if (typeof inc?.incognitoMode === 'boolean') privateSession = inc.incognitoMode;
        }
        if (privateSession === null && social?.privateSession?.getValue) {
          privateSession = await social.privateSession.getValue();
        }
      } catch {
        privateSession = null;
      }

      const qualityState = {};
      if (quality) {
        for (const key of ['streamingQuality', 'downloadAudioQuality', 'normalizeVolume', 'autoAdjustQuality', 'volumeLevel']) {
          try {
            if (quality[key]?.getValue) qualityState[key] = await quality[key].getValue();
          } catch {
            qualityState[key] = null;
          }
        }
      }
      try {
        if (autoPlaySetting?.getValue) qualityState.autoPlay = await autoPlaySetting.getValue();
      } catch {
        // optional
      }

      let playbackTelemetry = null;
      try {
        const info = await playbackApi?.getPlaybackInfo?.();
        if (info) {
          playbackTelemetry = {
            playing: Boolean(info.playing),
            codecName: info.codecName || null,
            fileType: info.fileType || null,
            fileBitrate: info.fileBitrate || null,
            playbackSpeed: info.playbackSpeed || null,
            loudness: info.hasLoudness ? info.loudness : null,
            gainAdjustment: info.gainAdjustment ?? null,
          };
        }
      } catch {
        // optional
      }

      let eqState = null;
      if (eqApi) {
        const active = eqApi.getActivePreset?.() || null;
        let enabled = null;
        try {
          enabled = await eqApi.enabledValue?.getValue?.();
        } catch {
          enabled = null;
        }
        eqState = {
          enabled,
          presetKey: active?.key || null,
          displayName: active?.displayName || null,
          bands: (active?.filters || []).map((f) => ({
            frequency: f.frequency,
            key: f.key,
            gainDb: f.gain,
          })),
        };
      }

      return {
        ok: true,
        action,
        playback: playbackState,
        singAlong: singAlongState,
        privateSession,
        quality: qualityState,
        playbackInfo: playbackTelemetry,
        equalizer: eqState,
      };
    },

    async dj_batch_playlist_features({ playlistUri, offset = 0, limit = 50 } = {}) {
      if (!playlistUri) throw new Error('playlistUri is required');
      const page = await handlers.get_playlist_tracks({ playlistUri, offset, limit });
      const mixApi = getPlaylistMixingApi();
      const metaExt = getMetadataExtensionsApi(mixApi);

      const tracks = page.items || page.tracks || [];
      const trackUris = tracks.map((t) => t.uri).filter((u) => u && u.startsWith('spotify:track:'));

      // Batch fetch AUDIO_ATTRIBUTES_V2 and MIXABILITY in chunks of 20
      const kAttr = mdataKind('AUDIO_ATTRIBUTES_V2');
      const kMix = mdataKind('MIXABILITY');
      const attrMap = new Map();
      const mixMap = new Map();
      if (metaExt?.fetch && trackUris.length > 0) {
        const CHUNK = 20;
        for (let i = 0; i < trackUris.length; i += CHUNK) {
          const chunk = trackUris.slice(i, i + CHUNK);
          const tuples = [];
          for (const u of chunk) {
            tuples.push([u, kAttr], [u, kMix]);
          }
          try {
            const res = await metaExt.fetch(...tuples);
            for (const u of chunk) {
              if (res?.[u]?.[kAttr]) attrMap.set(u, res[u][kAttr]);
              if (res?.[u]?.[kMix]) mixMap.set(u, res[u][kMix]);
            }
          } catch {
            // Fallback per-track in parallel if batch call rejects
            await Promise.allSettled(
              chunk.map(async (u) => {
                const one = await fetchTrackMetadataExtensions(metaExt, u, [kAttr, kMix]);
                if (one[kAttr]) attrMap.set(u, one[kAttr]);
                if (one[kMix]) mixMap.set(u, one[kMix]);
              })
            );
          }
        }
      }

      const enriched = tracks.map((t) => {
        const attr = attrMap.get(t.uri);
        const mix = mixMap.get(t.uri);
        return {
          index: t.index,
          uri: t.uri,
          uid: t.uid,
          name: t.name,
          artists: t.artists,
          durationMs: t.durationMs,
          bpm: Number.isFinite(attr?.bpm) ? Number(attr.bpm.toFixed(2)) : null,
          key: attr?.key?.key
            ? `${attr.key.key}${
                attr.key.camelotKey?.value
                  ? attr.key.camelotKey.value.endsWith('A')
                    ? ' Minor'
                    : ' Major'
                  : attr.key.mode === 1
                    ? ' Minor'
                    : ' Major'
              }`
            : null,
          camelot: attr?.key?.camelotKey?.value || null,
          mixable: mix?.mixable ?? null,
        };
      });

      return {
        playlist: {
          uri: page.playlist?.uri || playlistUri,
          name: page.playlist?.name || null,
          totalLength: page.total ?? page.playlist?.totalLength ?? enriched.length,
          offset: page.offset ?? offset,
          limit: page.limit ?? limit,
        },
        tracks: enriched,
      };
    },

    // =========================================================
    // 5. Discovery, Knowledge Graph & Personal Taste (v0.3 Phase 2)
    // =========================================================

    async get_recommendations({
      mode = 'track_radio',
      trackUri,
      playlistUri,
      artistUri,
      limit = 20,
      skipUris = [],
    } = {}) {
      const clampedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
      const nowUri = Spotify.Platform?.PlayerAPI?.getState?.()?.item?.uri || null;
      const targetTrackUri = trackUri || nowUri;

      if (mode === 'track_radio') {
        if (!targetTrackUri) throw new Error('trackUri is required (or start playing a track).');
        const radio = await Spotify.CosmosAsync.get(
          `https://spclient.wg.spotify.com/inspiredby-mix/v2/seed_to_playlist/${targetTrackUri}?response-format=json`
        );
        const radioUri = radio?.mediaItems?.[0]?.uri;
        if (!radioUri) throw new Error(`Spotify did not return a radio playlist for ${targetTrackUri}`);
        const tracksPage = await handlers.get_playlist_tracks({ playlistUri: radioUri, offset: 0, limit: clampedLimit });
        return {
          ok: true,
          mode,
          seedUri: targetTrackUri,
          radioPlaylistUri: radioUri,
          tracks: tracksPage.items || [],
        };
      }

      if (mode === 'similar_tracks') {
        if (!targetTrackUri) throw new Error('trackUri is required (or start playing a track).');
        const data = await runGraphQLQuery('internalLinkRecommenderTrack', { uri: targetTrackUri });
        const rawItems = data?.seoRecommendedTrack?.items || [];
        const tracks = rawItems.slice(0, clampedLimit).map((entry) => {
          const d = entry?.data || entry;
          return {
            uri: d?.uri || null,
            name: d?.name || null,
            artists: (d?.artists?.items || []).map((a) => ({
              name: a?.profile?.name || a?.name || null,
              uri: a?.uri || null,
            })),
            album: d?.albumOfTrack
              ? { name: d.albumOfTrack.name || null, uri: d.albumOfTrack.uri || null }
              : null,
            durationMs: d?.duration?.totalMilliseconds ?? null,
          };
        });
        return { ok: true, mode, seedUri: targetTrackUri, tracks };
      }

      if (mode === 'similar_albums') {
        if (!targetTrackUri) throw new Error('trackUri is required (or start playing a track).');
        const data = await runGraphQLQuery('similarAlbumsBasedOnThisTrack', {
          uri: targetTrackUri,
          limit: clampedLimit,
          albumsOnly: true,
        });
        const rawItems = data?.seoRecommendedTrackAlbum?.items || [];
        const albums = rawItems.slice(0, clampedLimit).map((entry) => {
          const d = entry?.data || entry;
          return {
            uri: d?.uri || null,
            name: d?.name || null,
            artists: (d?.artists?.items || []).map((a) => ({
              name: a?.profile?.name || a?.name || null,
              uri: a?.uri || null,
            })),
            releaseYear: d?.date?.year ?? null,
            type: d?.type || null,
          };
        });
        return { ok: true, mode, seedUri: targetTrackUri, albums };
      }

      if (mode === 'playlist') {
        if (!playlistUri) throw new Error('playlistUri is required for mode="playlist".');
        const skipIds = (skipUris || []).map((u) => (u.includes(':') ? u.split(':').pop() : u));
        const recTracks = await Spotify.Platform.PlaylistAPI.getRecommendedTracks(playlistUri, skipIds, clampedLimit);
        const tracks = (recTracks || []).map((t) => ({
          uri: t.uri || null,
          name: t.name || null,
          artists: (t.artists || []).map((a) => ({ name: a.name || null, uri: a.uri || null })),
          album: t.album ? { name: t.album.name || null, uri: t.album.uri || null } : null,
          durationMs: t.duration_ms ?? t.duration?.milliseconds ?? null,
        }));
        return { ok: true, mode, playlistUri, tracks };
      }

      if (mode === 'artist_related') {
        if (!artistUri) throw new Error('artistUri is required for mode="artist_related".');
        const data = await runGraphQLQuery('queryArtistRelated', { uri: artistUri });
        const au = data?.artistUnion || {};
        const items = au?.relatedContent?.relatedArtists?.items || [];
        const artists = items.slice(0, clampedLimit).map((a) => ({
          uri: a.uri || null,
          name: a.profile?.name || a.name || null,
        }));
        return {
          ok: true,
          mode,
          seedArtist: { uri: artistUri, name: au.profile?.name || null },
          relatedArtists: artists,
        };
      }

      throw new Error(`Unsupported get_recommendations mode: ${mode}`);
    },

    async get_music_info({ type = 'track', uri, includeDiscography = false, limit = 30, offset = 0 } = {}) {
      const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 30));

      if (type === 'track') {
        const targetUri = uri || Spotify.Platform?.PlayerAPI?.getState?.()?.item?.uri;
        if (!targetUri) throw new Error('track uri is required (or start playing a track).');
        const [trackData, creditsData] = await Promise.all([
          runGraphQLQuery('getTrack', { uri: targetUri }),
          runGraphQLQuery('queryTrackCreditsGroupedModal', {
            trackUri: targetUri,
            contributorsLimit: 100,
            contributorsOffset: 0,
          }).catch(() => null),
        ]);
        const t = trackData?.trackUnion || {};
        const contributors = creditsData?.trackUnion?.creditsTrait?.contributors?.items || [];
        const creditsByGroup = {};
        for (const c of contributors) {
          const grp = c.roleGroup?.name || c.role || 'Other';
          if (!creditsByGroup[grp]) creditsByGroup[grp] = [];
          creditsByGroup[grp].push({ name: c.name || null, role: c.role || null, uri: c.uri || null });
        }
        return {
          ok: true,
          type: 'track',
          uri: t.uri || targetUri,
          name: t.name || null,
          artists: (t.firstArtist?.items || t.artists?.items || []).map((a) => ({
            uri: a.uri || null,
            name: a.profile?.name || a.name || null,
          })),
          otherArtists: (t.otherArtists?.items || []).map((a) => ({
            uri: a.uri || null,
            name: a.profile?.name || a.name || null,
          })),
          album: t.albumOfTrack
            ? {
                uri: t.albumOfTrack.uri || null,
                name: t.albumOfTrack.name || null,
                releaseDate: t.albumOfTrack.date?.isoString || null,
              }
            : null,
          durationMs: t.duration?.totalMilliseconds ?? null,
          playcount: t.playcount ? Number(t.playcount) : null,
          saved: Boolean(t.saved),
          playable: t.playability?.playable ?? null,
          credits: creditsByGroup,
        };
      }

      if (type === 'artist') {
        if (!uri) throw new Error('artist uri is required for type="artist".');
        const [overviewData, discogData] = await Promise.all([
          runGraphQLQuery('queryArtistOverview', { uri, locale: '' }),
          includeDiscography
            ? runGraphQLQuery('queryArtistDiscographyAll', {
                uri,
                offset,
                limit: clampedLimit,
                order: 'DATE_DESC',
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        const au = overviewData?.artistUnion || {};
        const topTracks = (au.discography?.topTracks?.items || []).map((it) => {
          const tr = it.track || it;
          return {
            uri: tr.uri || null,
            name: tr.name || null,
            playcount: tr.playcount ? Number(tr.playcount) : null,
            durationMs: tr.duration?.totalMilliseconds ?? null,
            album: tr.albumOfTrack ? { uri: tr.albumOfTrack.uri || null, name: tr.albumOfTrack.name || null } : null,
          };
        });
        const mapReleases = (list) =>
          (list || []).flatMap((g) => (g.releases?.items || [g]).map((r) => ({
            uri: r.uri || null,
            name: r.name || null,
            type: r.type || null,
            releaseYear: r.date?.year ?? null,
            releaseDate: r.date?.isoString || null,
            totalTracks: r.tracks?.totalCount ?? null,
          })));
        return {
          ok: true,
          type: 'artist',
          uri: au.uri || uri,
          name: au.profile?.name || null,
          verified: Boolean(au.profile?.verified),
          followers: au.stats?.followers ?? null,
          monthlyListeners: au.stats?.monthlyListeners ?? null,
          worldRank: au.stats?.worldRank ?? null,
          topTracks,
          albums: mapReleases(au.discography?.albums?.items).slice(0, 15),
          singles: mapReleases(au.discography?.singles?.items).slice(0, 15),
          relatedArtists: (au.relatedContent?.relatedArtists?.items || []).slice(0, 12).map((a) => ({
            uri: a.uri || null,
            name: a.profile?.name || null,
          })),
          ...(discogData
            ? { discographyAll: mapReleases(discogData?.artistUnion?.discography?.all?.items) }
            : {}),
        };
      }

      if (type === 'album') {
        if (!uri) throw new Error('album uri is required for type="album".');
        const data = await runGraphQLQuery('getAlbum', { uri, locale: '', offset, limit: clampedLimit });
        const al = data?.albumUnion || {};
        const tracks = (al.tracksV2?.items || al.tracks?.items || []).map((entry, i) => {
          const tr = entry.track || entry;
          return {
            index: offset + i,
            discNumber: tr.discNumber ?? 1,
            trackNumber: tr.trackNumber ?? offset + i + 1,
            uri: tr.uri || null,
            name: tr.name || null,
            durationMs: tr.duration?.totalMilliseconds ?? null,
            playcount: tr.playcount ? Number(tr.playcount) : null,
            artists: (tr.artists?.items || []).map((a) => ({
              uri: a.uri || null,
              name: a.profile?.name || a.name || null,
            })),
          };
        });
        return {
          ok: true,
          type: 'album',
          uri: al.uri || uri,
          name: al.name || null,
          artists: (al.artists?.items || []).map((a) => ({
            uri: a.uri || null,
            name: a.profile?.name || a.name || null,
          })),
          label: al.label || null,
          releaseDate: al.date?.isoString || null,
          saved: Boolean(al.saved),
          totalTracks: al.tracksV2?.totalCount ?? al.tracks?.totalCount ?? tracks.length,
          tracks,
        };
      }

      throw new Error(`Unsupported get_music_info type: ${type}`);
    },

    async get_user_taste({ mode = 'top_content', timeRange = 'short_term', limit = 20 } = {}) {
      const clampedLimit = Math.max(1, Math.min(50, Number(limit) || 20));

      if (mode === 'top_content') {
        const rangeMap = { short_term: 'SHORT_TERM', medium_term: 'MEDIUM_TERM', long_term: 'LONG_TERM' };
        const gqlRange = rangeMap[timeRange] || 'SHORT_TERM';
        const data = await runGraphQLQuery('userTopContent', {
          includeTopArtists: true,
          topArtistsInput: { offset: 0, limit: clampedLimit, sortBy: 'AFFINITY', timeRange: gqlRange },
          includeTopTracks: true,
          topTracksInput: { offset: 0, limit: clampedLimit, sortBy: 'AFFINITY', timeRange: gqlRange },
        });
        const profile = data?.me?.profile || {};
        const topArtists = (profile.topArtists?.items || []).map((it) => {
          const d = it?.data || it;
          return { uri: d?.uri || null, name: d?.profile?.name || d?.name || null };
        });
        const topTracks = (profile.topTracks?.items || []).map((it) => {
          const d = it?.data || it;
          return {
            uri: d?.uri || null,
            name: d?.name || null,
            artists: (d?.artists?.items || []).map((a) => ({
              uri: a?.uri || null,
              name: a?.profile?.name || a?.name || null,
            })),
            album: d?.albumOfTrack ? { uri: d.albumOfTrack.uri || null, name: d.albumOfTrack.name || null } : null,
            durationMs: d?.duration?.totalMilliseconds ?? null,
          };
        });
        return { ok: true, mode, timeRange: gqlRange, topArtists, topTracks };
      }

      if (mode === 'recent_history') {
        const ph = resolvePlatformService('PlayHistoryAPI');
        const rp = resolvePlatformService('RecentlyPlayedAPI');
        let tracks = [];
        let contexts = [];
        if (ph?.getContents) {
          try {
            const res = await ph.getContents();
            const items = Array.isArray(res) ? res : res?.items || [];
            tracks = items.slice(0, clampedLimit).map((t) => ({
              uri: t.uri || null,
              name: t.name || null,
              artists: (t.artists || []).map((a) => ({ name: a.name || null, uri: a.uri || null })),
              album: t.album ? { name: t.album.name || null, uri: t.album.uri || null } : null,
              durationMs: t.duration?.milliseconds ?? t.durationMs ?? null,
              contextUri: t.context?.uri || null,
            }));
          } catch {
            // fallback below
          }
        }
        if (rp?.getContexts) {
          try {
            const ctx = await rp.getContexts();
            contexts = (Array.isArray(ctx) ? ctx : ctx?.items || []).slice(0, clampedLimit).map((c) => ({
              uri: c.uri || null,
              name: c.name || null,
              type: c.type || null,
            }));
          } catch {
            // optional
          }
        }
        return { ok: true, mode, tracks, contexts };
      }

      if (mode === 'whats_new') {
        const data = await runGraphQLQuery('queryWhatsNewFeed', {
          offset: 0,
          limit: clampedLimit,
          onlyUnPlayedItems: false,
          includedContentTypes: ['ALBUM'],
        });
        const items = (data?.whatsNewFeedItems?.items || []).map((entry) => {
          const d = entry?.content?.data || entry?.data || {};
          return {
            uri: d.uri || null,
            name: d.name || null,
            type: d.type || d.__typename || null,
            releaseDate: d.date?.isoString || null,
            artists: (d.artists?.items || []).map((a) => ({
              uri: a.uri || null,
              name: a.profile?.name || a.name || null,
            })),
          };
        });
        return { ok: true, mode, releases: items };
      }

      if (mode === 'friend_activity') {
        const bf = resolvePlatformService('BuddyFeedAPI');
        if (!bf?.fetchFriendActivity) throw new Error('BuddyFeedAPI is not available on this Spotify client.');
        const res = await bf.fetchFriendActivity();
        const friends = (res?.friends || res || []).slice(0, clampedLimit).map((f) => ({
          user: f.user?.name || null,
          userUri: f.user?.uri || null,
          timestamp: f.timestamp || null,
          track: f.track
            ? {
                uri: f.track.uri || null,
                name: f.track.name || null,
                artist: f.track.artist?.name || null,
                contextName: f.track.context?.name || null,
              }
            : null,
        }));
        return { ok: true, mode, friends };
      }

      if (mode === 'daylist') {
        const daylistUri = 'spotify:playlist:37i9dQZF1EP6YuccBxUcC1';
        const pl = await handlers.get_playlist_tracks({ playlistUri: daylistUri, offset: 0, limit: clampedLimit });
        const rawDesc = String(pl?.playlist?.description || '');
        const moodTags = [];
        const tagRe = /<a\b[^>]*>([^<]+)<\/a>/gi;
        let m;
        while ((m = tagRe.exec(rawDesc)) !== null) {
          const tag = m[1].trim();
          if (tag && !moodTags.includes(tag)) moodTags.push(tag);
        }
        const description = rawDesc.replace(/<[^>]+>/g, '').trim() || null;
        return {
          ok: true,
          mode,
          uri: daylistUri,
          title: pl?.playlist?.name || 'daylist',
          moodTags,
          description,
          total: pl?.total ?? (pl?.items || []).length,
          tracks: (pl?.items || []).map((t) => ({
            uri: t.uri || null,
            name: t.name || null,
            artists: t.artists || [],
            album: t.album || null,
            durationMs: t.durationMs ?? null,
          })),
          usageHint:
            'Light reference only: use title and moodTags primarily as a live time-of-day vibe readout; avoid copying many tracks directly because daylist frequently repeats familiar songs.',
        };
      }

      if (mode === 'discover_weekly') {
        const foundRes = await handlers.search({ query: 'Discover Weekly', type: 'playlist', limit: 10 });
        const candidates = foundRes?.playlists?.items || [];
        const match =
          candidates.find((p) => typeof p?.uri === 'string' && p.uri.startsWith('spotify:playlist:37i9dQZEVXc')) ||
          candidates.find(
            (p) =>
              String(p?.owner || '').toLowerCase() === 'spotify' &&
              /discover weekly|每周新发现/i.test(String(p?.name || ''))
          );
        if (!match?.uri) {
          throw new Error('Could not locate the personalized Discover Weekly playlist for this account.');
        }
        const pl = await handlers.get_playlist_tracks({ playlistUri: match.uri, offset: 0, limit: clampedLimit });
        const description = String(pl?.playlist?.description || '').replace(/<[^>]+>/g, '').trim() || null;
        return {
          ok: true,
          mode,
          uri: match.uri,
          title: pl?.playlist?.name || match.name || 'Discover Weekly',
          description,
          total: pl?.total ?? (pl?.items || []).length,
          tracks: (pl?.items || []).map((t) => ({
            uri: t.uri || null,
            name: t.name || null,
            artists: t.artists || [],
            album: t.album || null,
            durationMs: t.durationMs ?? null,
          })),
          usageHint:
            'Light reference only: Discover Weekly skews very niche; borrow at most 1–2 standout tracks or artist leads rather than relying heavily on it.',
        };
      }

      throw new Error(`Unsupported get_user_taste mode: ${mode}`);
    },

    async get_listening_history({ action = 'export_events', sinceTs = 0, clear = false, enrichLimit = 30 } = {}) {
      if (action === 'clear' || clear === true) {
        await clearLocalListeningHistory();
        return { ok: true, cleared: true };
      }
      return await exportLocalListeningHistory({
        sinceTs: Number(sinceTs) || 0,
        enrichLimit: Math.max(0, Math.min(80, Number(enrichLimit) || 30)),
      });
    },

    async resolve_tracks_for_mix({ playlistUri = null, trackUris = [] } = {}) {
      const resolvedMap = new Map();
      const order = [];
      let playlistName = null;

      if (playlistUri) {
        const pl = await handlers.get_playlist_tracks({ playlistUri, offset: 0, limit: 100 });
        playlistName = pl?.playlist?.name || null;
        for (const item of pl?.items || []) {
          if (!item?.uri) continue;
          if (!resolvedMap.has(item.uri)) {
            resolvedMap.set(item.uri, {
              uri: item.uri,
              name: item.name || item.uri,
              artists: (item.artists || []).map((a) => ({ name: a?.name || null, uri: a?.uri || null })).filter((a) => a.name || a.uri),
              durationMs: item.durationMs ?? null,
            });
            order.push(item.uri);
          }
        }
      }

      const missingUris = [];
      for (const raw of Array.isArray(trackUris) ? trackUris : []) {
        const u = String(raw || '').trim();
        if (!u || resolvedMap.has(u)) continue;
        resolvedMap.set(u, { uri: u, name: u, artists: [], durationMs: null });
        order.push(u);
        if (u.startsWith('spotify:track:')) missingUris.push(u);
      }

      // Resolve metadata for explicit trackUris in small batches of 6
      for (let i = 0; i < missingUris.length; i += 6) {
        const batch = missingUris.slice(i, i + 6);
        await Promise.allSettled(
          batch.map(async (u) => {
            const trackId = u.split(':')[2];
            if (!trackId) return;
            const meta = await fetchTrackMetaFallback(u, trackId);
            if (meta?.name) {
              resolvedMap.set(u, {
                uri: u,
                name: meta.name,
                artists: meta.artists || [],
                durationMs: meta.durationMs ?? null,
              });
            }
          })
        );
      }

      // Enrich per-track genres using Spotify native MetadataExtensions kind 6 (TRACK_DESCRIPTOR) + IndexedDB cache
      const genreMap = new Map();
      const idbGenres = await idbGetAll('artist_genres');
      for (const [k, v] of memoryArtistGenres.entries()) genreMap.set(k, v);
      if (Array.isArray(idbGenres)) {
        for (const rec of idbGenres) {
          if (rec?.artistUri) {
            genreMap.set(rec.artistUri, rec);
            memoryArtistGenres.set(rec.artistUri, rec);
          }
        }
      }

      const uncached = order.filter((u) => {
        if (!u.startsWith('spotify:track:')) return false;
        const c = genreMap.get(u);
        return !c || c.v !== 2 || Date.now() - c.fetchedAt >= GENRE_CACHE_TTL_MS;
      });
      for (let i = 0; i < uncached.length; i += 30) {
        await batchEnrichTrackGenresInline(uncached.slice(i, i + 30), genreMap);
      }

      const tracks = order.map((u) => {
        const t = resolvedMap.get(u);
        const cached = genreMap.get(u);
        const genres = Array.isArray(cached?.genres) ? cached.genres : [];
        return {
          ...t,
          ...(genres.length ? { genres } : {}),
        };
      });

      return {
        ok: true,
        ...(playlistUri ? { playlistUri, playlistName } : {}),
        tracks,
      };
    },

    async run_contract_probe({ deep = false, testTrackUri } = {}) {
      const diag = Spotify.diagnostics || {};
      const resolvedGraphql = {};
      const missingGraphql = [];
      for (const qName of TARGET_GRAPHQL_NAMES) {
        const def = resolveGraphQLDef(qName);
        if (def?.sha256Hash) {
          resolvedGraphql[qName] = {
            name: def.name || qName,
            source: def.source || (Spotify.GraphQL?.Definitions?.[qName] ? 'runtime' : 'server'),
            hashPrefix: def.sha256Hash.slice(0, 10),
          };
        } else {
          missingGraphql.push(qName);
        }
      }

      const resolvedMdataKinds = {};
      for (const k of Object.keys(DEFAULT_METADATA_KINDS)) {
        resolvedMdataKinds[k] = mdataKind(k);
      }

      const serviceNames = [
        'PlayerAPI',
        'PlaybackAPI',
        'PlaylistAPI',
        'RootlistAPI',
        'LibraryAPI',
        'History',
        'UserAPI',
        'AuthorizationAPI',
        'PlaylistMixingAPI',
        'MetadataExtensions',
        'EqualizerAPI',
        'SingAlongAPI',
        'ConnectDevicesAPI',
        'ExclusiveModeAPI',
        'SettingsAPI',
      ];
      const services = {};
      for (const sName of serviceNames) {
        const svc = sName === 'MetadataExtensions'
          ? getMetadataExtensionsApi(getPlaylistMixingApi())
          : resolvePlatformService(sName);
        services[sName] = Boolean(svc);
      }

      const report = {
        ok: true,
        runtime: {
          bridgeVersion: diag.bridgeVersion || BRIDGE_VERSION,
          runtimeMode: diag.runtimeMode || 'standalone',
          platformStrategy: diag.platformStrategy || 'unknown',
          spicetifyPresent: Boolean(diag.spicetifyPresent),
          spotifyVersion: diag.spotifyVersion || Spotify.Platform?.version || null,
          serviceCount: diag.serviceCount || Object.keys(Spotify.Platform || {}).length,
        },
        cosmos: {
          nativeIpc: Boolean(Spotify.CosmosAsync?.hasNativeIpc?.()),
          authTokenReady: Boolean(Spotify.CosmosAsync?.hasAuthToken?.()),
        },
        graphql: {
          strategy: Spotify.GraphQL?.getStrategy?.() || 'unknown',
          resolvedCount: Object.keys(resolvedGraphql).length,
          totalCount: TARGET_GRAPHQL_NAMES.size,
          missing: missingGraphql,
        },
        metadataKinds: {
          source:
            runtimeMetadataKindSource !== 'defaults'
              ? runtimeMetadataKindSource
              : Object.keys(serverMetadataKinds).length > 0
                ? 'bundle_scan'
                : 'defaults',
          kinds: resolvedMdataKinds,
        },
        services,
      };

      if (deep) {
        const probeUri =
          testTrackUri ||
          Spotify.Player?.data?.item?.uri ||
          'spotify:track:4uLU6hMCjMI75M1A2tKUQC';
        const deepChecks = { testTrackUri: probeUri };

        // 1. Live MetadataExtensions smoke check (TRACK_DESCRIPTOR + AUDIO_ATTRIBUTES_V2 + BEATS + MIXABILITY + VOCAL_ACTIVITY)
        const t0 = Date.now();
        try {
          const metaExt = getMetadataExtensionsApi(getPlaylistMixingApi());
          if (!metaExt?.fetch) {
            deepChecks.mdataFetch = { ok: false, error: 'MetadataExtensions.fetch unavailable' };
          } else {
            const kDesc = mdataKind('TRACK_DESCRIPTOR');
            const kAttr = mdataKind('AUDIO_ATTRIBUTES_V2');
            const kBeats = mdataKind('BEATS');
            const kMix = mdataKind('MIXABILITY');
            const kVocal = mdataKind('VOCAL_ACTIVITY');
            const ext = await fetchTrackMetadataExtensions(metaExt, probeUri, [kDesc, kAttr, kBeats, kMix, kVocal]);
            const decodedGenres = decodeTrackDescriptorProto(ext[kDesc]).map((d) => d.text).slice(0, 6);
            deepChecks.mdataFetch = {
              ok: Boolean(ext[kDesc] || ext[kAttr] || ext[kBeats]),
              latencyMs: Date.now() - t0,
              hasTrackDescriptor: Boolean(ext[kDesc]),
              sampleDescriptors: decodedGenres,
              hasAudioAttributes: Boolean(ext[kAttr]),
              bpm: Number.isFinite(ext[kAttr]?.bpm) ? Number(ext[kAttr].bpm.toFixed(1)) : null,
              hasBeats: Boolean(ext[kBeats]),
              hasMixability: ext[kMix] !== undefined,
              hasVocalActivity: Boolean(ext[kVocal]),
            };
          }
        } catch (err) {
          deepChecks.mdataFetch = { ok: false, latencyMs: Date.now() - t0, error: err?.message || String(err) };
        }

        // 2. Live GraphQL getTrack smoke check
        const t1 = Date.now();
        try {
          const gTrack = await runGraphQLQuery('getTrack', { uri: probeUri });
          const tu = gTrack?.trackUnion;
          deepChecks.graphqlGetTrack = {
            ok: Boolean(tu?.name),
            latencyMs: Date.now() - t1,
            strategy: Spotify.GraphQL?.getStrategy?.() || 'unknown',
            trackName: tu?.name || null,
          };
        } catch (err) {
          deepChecks.graphqlGetTrack = { ok: false, latencyMs: Date.now() - t1, error: err?.message || String(err) };
        }

        // 3. Live GraphQL searchTracks smoke check
        const t2 = Date.now();
        try {
          const sRes = await handlers.search({ query: 'daft punk', type: 'track', limit: 2 });
          deepChecks.searchSmoke = {
            ok: Boolean(sRes?.tracks?.items?.length > 0),
            latencyMs: Date.now() - t2,
            source: sRes?.source || 'unknown',
            degraded: sRes?.source !== 'graphql',
            resultCount: sRes?.tracks?.items?.length || 0,
          };
        } catch (err) {
          deepChecks.searchSmoke = { ok: false, latencyMs: Date.now() - t2, error: err?.message || String(err) };
        }

        report.deep = deepChecks;
      }

      return report;
    },

    async prompted_playlist({
      action = 'suggestions',
      prompt,
      playlistUri,
      isPrivate = false,
      refreshMetadata = false,
      clonedFromPlaylistUri,
    } = {}) {
      const pp = resolvePlatformService('PromptedPlaylistsAPI');
      if (!pp) throw new Error('PromptedPlaylistsAPI is not available on this Spotify client or account.');

      if (action === 'suggestions') {
        const raw = await pp.getSuggestions();
        const categories = (raw?.suggestion || []).map((cat) => ({
          category: cat.displayText || null,
          prompts: (cat.suggestionChild || []).map((c) => ({
            id: c.suggestionChildId || null,
            text: c.displayText || null,
          })),
        }));
        return { ok: true, action, categories };
      }

      if (action === 'create') {
        if (!prompt) throw new Error('prompt is required for action="create".');
        const res = await pp.writePrompt(prompt, Boolean(refreshMetadata), Boolean(isPrivate), clonedFromPlaylistUri || '');
        return { ok: true, action, prompt, playlistUri: res?.playlistUri || null };
      }

      if (action === 'edit') {
        if (!playlistUri || !prompt) throw new Error('playlistUri and prompt are required for action="edit".');
        const res = await pp.editPrompt(playlistUri, prompt);
        return { ok: true, action, playlistUri, prompt, result: res || null };
      }

      if (action === 'refresh') {
        if (!playlistUri) throw new Error('playlistUri is required for action="refresh".');
        await pp.refreshPlaylist(playlistUri);
        return { ok: true, action, playlistUri };
      }

      throw new Error(`Unsupported prompted_playlist action: ${action}`);
    },

    // =========================================================
    // 6. Pro Queue, Playlist Editing & Library Power Tools (v0.3 Phase 3)
    // =========================================================

    async manage_queue({ action, uris, items, target, position = 'after' } = {}) {
      const player = Spotify.Platform?.PlayerAPI;
      if (!player) throw new Error('PlayerAPI is not available.');

      if (action === 'play_next') {
        if (!Array.isArray(uris) || uris.length === 0) throw new Error('uris is required for action="play_next".');
        await player.playAsNextInQueue(uris.map((uri) => ({ uri })));
        return { ok: true, action, count: uris.length, uris };
      }

      if (action === 'insert') {
        if (!Array.isArray(uris) || uris.length === 0) throw new Error('uris is required for action="insert".');
        if (!target?.uri) throw new Error('target ({ uri, uid? }) is required for action="insert".');
        const loc = position === 'before' ? { before: target } : { after: target };
        await player.insertIntoQueue(uris.map((uri) => ({ uri })), loc);
        return { ok: true, action, count: uris.length, position, target };
      }

      if (action === 'remove') {
        const list =
          Array.isArray(items) && items.length > 0
            ? items
            : Array.isArray(uris) && uris.length > 0
              ? uris.map((uri) => ({ uri }))
              : null;
        if (!list) throw new Error('items or uris is required for action="remove".');
        await player.removeFromQueue(list);
        return { ok: true, action, removedCount: list.length };
      }

      if (action === 'reorder') {
        if (!Array.isArray(items) || items.length === 0) throw new Error('items ([{ uri, uid }]) is required for action="reorder".');
        if (!target?.uri) throw new Error('target ({ uri, uid? }) is required for action="reorder".');
        const loc = position === 'before' ? { before: target } : { after: target };
        await player.reorderQueue(items, loc);
        return { ok: true, action, movedCount: items.length, position, target };
      }

      if (action === 'clear') {
        await player.clearQueue();
        return { ok: true, action };
      }

      throw new Error(`Unsupported manage_queue action: ${action}`);
    },

    async edit_playlist({
      action,
      playlistUri,
      name,
      description,
      uids,
      orderedUids,
      targetUid,
      position = 'before',
      folderName,
      folderUri,
      targetFolderUri,
    } = {}) {
      const playlistApi = Spotify.Platform?.PlaylistAPI;
      const rootlistApi = Spotify.Platform?.RootlistAPI;
      const libraryApi = Spotify.Platform?.LibraryAPI;

      if (action === 'reorder') {
        if (!playlistUri) throw new Error('playlistUri is required for action="reorder".');
        if (Array.isArray(orderedUids) && orderedUids.length > 0) {
          // Move tracks in reverse into "before: start" so final sequence matches orderedUids exactly
          const reversed = [...orderedUids].reverse();
          for (let i = 0; i < reversed.length; i += 50) {
            const batch = reversed.slice(i, i + 50).map((uid) => ({ uid }));
            await playlistApi.move(playlistUri, batch, { before: 'start' });
          }
          return { ok: true, action, playlistUri, reorderedCount: orderedUids.length };
        }
        if (!Array.isArray(uids) || uids.length === 0) {
          throw new Error('Either uids (partial move) or orderedUids (full reorder) is required.');
        }
        let loc;
        if (targetUid === 'start') loc = { before: 'start' };
        else if (targetUid === 'end' || !targetUid) loc = { after: 'end' };
        else loc = position === 'after' ? { after: { uid: targetUid } } : { before: { uid: targetUid } };
        await playlistApi.move(playlistUri, uids.map((uid) => ({ uid })), loc);
        return { ok: true, action, playlistUri, movedCount: uids.length, location: loc };
      }

      if (action === 'update_details') {
        if (!playlistUri) throw new Error('playlistUri is required for action="update_details".');
        const details = {};
        if (name !== undefined) details.name = name;
        if (description !== undefined) details.description = description;
        if (Object.keys(details).length === 0) throw new Error('Provide name and/or description to update.');
        await playlistApi.updateDetails(playlistUri, details);
        return { ok: true, action, playlistUri, updated: details };
      }

      if (action === 'pin' || action === 'unpin') {
        if (!playlistUri) throw new Error('playlistUri is required.');
        if (action === 'pin') await libraryApi.pin(playlistUri);
        else await libraryApi.unpin(playlistUri);
        return { ok: true, action, playlistUri };
      }

      if (action === 'create_folder') {
        if (!folderName) throw new Error('folderName is required for action="create_folder".');
        const loc = targetFolderUri ? { after: { uri: targetFolderUri } } : { before: 'start' };
        const res = await rootlistApi.createFolder(folderName, loc);
        return { ok: true, action, folderName, folderUri: res?.uri || null };
      }

      if (action === 'rename_folder') {
        if (!folderUri || !folderName) throw new Error('folderUri and folderName are required for action="rename_folder".');
        await rootlistApi.renameFolder({ uri: folderUri }, folderName);
        return { ok: true, action, folderUri, folderName };
      }

      if (action === 'move_to_folder') {
        const itemUri = playlistUri || folderUri;
        if (!itemUri) throw new Error('playlistUri or folderUri is required for action="move_to_folder".');
        const loc = targetFolderUri ? { after: { uri: targetFolderUri } } : { before: 'start' };
        await rootlistApi.move([{ uri: itemUri }], loc);
        return { ok: true, action, itemUri, targetFolderUri: targetFolderUri || 'root' };
      }

      throw new Error(`Unsupported edit_playlist action: ${action}`);
    },

    async manage_library({ action = 'list', source = 'albums', uris, offset = 0, limit = 30 } = {}) {
      const libraryApi = Spotify.Platform?.LibraryAPI;
      const followApi = resolvePlatformService('FollowAPI');
      const localFilesApi = resolvePlatformService('LocalFilesAPI');
      const clampedLimit = Math.max(1, Math.min(100, Number(limit) || 30));

      if (action === 'list') {
        if (source === 'local_files') {
          if (!localFilesApi?.getTracks) throw new Error('LocalFilesAPI is not available.');
          const raw = await localFilesApi.getTracks();
          const all = Array.isArray(raw) ? raw : raw?.items || [];
          const items = all.slice(offset, offset + clampedLimit).map((t, i) => ({
            index: offset + i,
            uri: t.uri || null,
            name: t.name || null,
            artists: (t.artists || []).map((a) => a.name || a),
            album: t.album?.name || null,
            durationMs: t.duration?.milliseconds ?? t.durationMs ?? null,
          }));
          return { ok: true, action, source, total: all.length, items };
        }

        const filterIdsBySource = {
          albums: ['0'],
          artists: ['1'],
          playlists: ['2'],
          all: [],
        };
        const filters = filterIdsBySource[source] ?? [];
        const res = await libraryApi.getContents({ filters, offset, limit: clampedLimit });
        const items = (res?.items || []).map((it) => ({
          type: it.type || null,
          uri: it.uri || null,
          name: it.name || null,
          artists: (it.artists || []).map((a) => ({ name: a.name || null, uri: a.uri || null })),
          owner: it.owner?.name || it.owner?.displayName || null,
          pinned: Boolean(it.pinned),
        }));
        return {
          ok: true,
          action,
          source,
          total: res?.unfilteredTotalLength ?? res?.totalLength ?? items.length,
          items,
        };
      }

      if (!Array.isArray(uris) || uris.length === 0) {
        throw new Error(`uris is required for action="${action}".`);
      }

      if (action === 'save') {
        await libraryApi.add({ uris });
        return { ok: true, action, count: uris.length, uris };
      }
      if (action === 'remove') {
        await libraryApi.remove({ uris });
        return { ok: true, action, count: uris.length, uris };
      }
      if (action === 'contains') {
        const flags = await libraryApi.contains(...uris);
        return {
          ok: true,
          action,
          results: uris.map((uri, i) => ({ uri, saved: Boolean(Array.isArray(flags) ? flags[i] : flags) })),
        };
      }
      if (action === 'follow' || action === 'unfollow' || action === 'is_following') {
        const userUris = uris.filter((u) => u.startsWith('spotify:user:'));
        const otherUris = uris.filter((u) => !u.startsWith('spotify:user:'));
        if (action === 'follow') {
          if (userUris.length && followApi?.followUsers) await followApi.followUsers(userUris);
          if (otherUris.length) await libraryApi.add({ uris: otherUris });
          return { ok: true, action, uris };
        }
        if (action === 'unfollow') {
          if (userUris.length && followApi?.unfollowUsers) await followApi.unfollowUsers(userUris);
          if (otherUris.length) await libraryApi.remove({ uris: otherUris });
          return { ok: true, action, uris };
        }
        const out = [];
        if (userUris.length && followApi?.isFollowing) {
          const flags = await followApi.isFollowing(userUris);
          userUris.forEach((uri, i) => out.push({ uri, following: Boolean(flags?.[i]) }));
        }
        if (otherUris.length) {
          const flags = await libraryApi.contains(...otherUris);
          otherUris.forEach((uri, i) => out.push({ uri, following: Boolean(Array.isArray(flags) ? flags[i] : flags) }));
        }
        return { ok: true, action, results: out };
      }

      throw new Error(`Unsupported manage_library action: ${action}`);
    },

    // =========================================================
    // 7. Multi-Device Connect, Audio Output Hardware & Spotify Jam (v0.3 Phase 4)
    // =========================================================

    async manage_devices_and_jam({ action = 'list_devices', deviceId, audioDeviceId, exclusiveMode } = {}) {
      const connectDevices = resolvePlatformService('ConnectDevicesAPI');
      const connectTransfer = resolvePlatformService('ConnectTransferAPI') || resolvePlatformService('ConnectAPI');
      const audioOutputs = resolvePlatformService('AudioOutputDevicesAPI');
      const exclusiveApi = resolvePlatformService('ExclusiveModeAPI');
      const socialConnect = resolvePlatformService('SocialConnectAPI');

      if (action === 'list_devices') {
        const devices = (await connectDevices?.getDevices?.()) || connectDevices?.state?.devices || [];
        const active = connectDevices?.getActiveDevice?.() || null;
        return {
          ok: true,
          action,
          activeDeviceId: active?.id || null,
          devices: devices.map((d) => ({
            id: d.id,
            name: d.name,
            type: d.type,
            isActive: Boolean(d.isActive),
            isLocal: Boolean(d.isLocal),
            volume: d.volume ?? null,
            brand: d.brandDisplayName || null,
            model: d.modelDisplayName || null,
            losslessSupported: Boolean(d.losslessSupport?.fullySupported),
          })),
        };
      }

      if (action === 'transfer_playback') {
        if (!deviceId) throw new Error('deviceId is required for action="transfer_playback".');
        if (!connectTransfer?.transferPlayback) throw new Error('ConnectTransferAPI is not available.');
        await connectTransfer.transferPlayback(deviceId);
        await sleep(200);
        return { ok: true, action, deviceId };
      }

      if (action === 'pull_to_local') {
        if (connectTransfer?.pullToLocalDevice) await connectTransfer.pullToLocalDevice();
        else if (connectTransfer?.pullToLocal) await connectTransfer.pullToLocal();
        else if (connectTransfer?.transferPlayback) await connectTransfer.transferPlayback('local_device');
        else throw new Error('ConnectTransferAPI is not available.');
        await sleep(200);
        return { ok: true, action };
      }

      if (action === 'list_audio_outputs') {
        const devs = (await audioOutputs?.getDevices?.()) || audioOutputs?.devices || [];
        let exclusiveEnabled = null;
        let selectedDevice = null;
        try {
          exclusiveEnabled = await exclusiveApi?.getExclusiveModeEnabled?.();
          selectedDevice = await exclusiveApi?.getSelectedAudioOutputDevice?.();
        } catch {
          // optional
        }
        return {
          ok: true,
          action,
          exclusiveModeEnabled: exclusiveEnabled,
          selectedAudioDevice: selectedDevice,
          devices: devs.map((d) => ({
            id: d.id,
            name: d.name,
            fullName: d.fullName || d.name,
            terminalType: d.terminalType || null,
            transportType: d.transportType || null,
            isDefault: Boolean(d.isDefaultDevice),
          })),
        };
      }

      if (action === 'set_audio_output') {
        if (!audioDeviceId) throw new Error('audioDeviceId is required for action="set_audio_output".');
        if (!exclusiveApi?.setSelectedAudioOutputDevice) {
          throw new Error('ExclusiveModeAPI.setSelectedAudioOutputDevice is not available.');
        }
        await exclusiveApi.setSelectedAudioOutputDevice(audioDeviceId);
        return { ok: true, action, audioDeviceId };
      }

      if (action === 'set_exclusive_mode') {
        if (typeof exclusiveMode !== 'boolean') {
          throw new Error('exclusiveMode (boolean) is required for action="set_exclusive_mode".');
        }
        if (!exclusiveApi?.setExclusiveModeEnabled) {
          throw new Error('ExclusiveModeAPI.setExclusiveModeEnabled is not available.');
        }
        await exclusiveApi.setExclusiveModeEnabled(exclusiveMode);
        return { ok: true, action, exclusiveMode };
      }

      if (action === 'jam_status') {
        if (!socialConnect) throw new Error('SocialConnectAPI is not available.');
        const session = socialConnect.getCurrentSession?.() || null;
        return {
          ok: true,
          action,
          enabled: Boolean(socialConnect.getEnabled?.()),
          active: Boolean(session),
          session: session
            ? {
                sessionId: session.sessionId || null,
                joinSessionUri: session.joinSessionUri || null,
                isHost: Boolean(session.isSessionOwner),
                membersCount: session.sessionMembers?.length ?? null,
                members: (session.sessionMembers || []).map((m) => ({
                  id: m.id || null,
                  displayName: m.displayName || m.username || null,
                })),
              }
            : null,
        };
      }

      if (action === 'jam_create') {
        if (!socialConnect?.createSession) throw new Error('SocialConnectAPI.createSession is not available.');
        const session = await socialConnect.createSession();
        let inviteLink = null;
        try {
          inviteLink = await socialConnect.getShortInviteLink?.();
        } catch {
          // optional
        }
        return {
          ok: true,
          action,
          sessionId: session?.sessionId || null,
          joinSessionUri: session?.joinSessionUri || null,
          inviteLink,
        };
      }

      if (action === 'jam_invite_link') {
        if (!socialConnect?.getShortInviteLink) throw new Error('SocialConnectAPI.getShortInviteLink is not available.');
        const inviteLink = await socialConnect.getShortInviteLink();
        return { ok: true, action, inviteLink };
      }

      if (action === 'jam_leave') {
        if (!socialConnect?.leaveSession) throw new Error('SocialConnectAPI.leaveSession is not available.');
        const left = await socialConnect.leaveSession();
        return { ok: true, action, left: Boolean(left) };
      }

      if (action === 'jam_end') {
        if (!socialConnect?.deleteSession) throw new Error('SocialConnectAPI.deleteSession is not available.');
        const ended = await socialConnect.deleteSession();
        return { ok: true, action, ended: Boolean(ended) };
      }

      throw new Error(`Unsupported manage_devices_and_jam action: ${action}`);
    },

    // =========================================================
    // 8. AI DJ Voiceover, Native C++ Ducking & Interlude Scheduler (v0.4)
    // =========================================================

    async dj_voiceover(params = {}) {
      const { action = 'status' } = params;

      if (action === 'status') {
        return getVoiceoverStatus();
      }

      if (action === 'duck') {
        const duckAction = params.duckAction || 'start';
        const vol = clampNum(params.duckVolume ?? 0.5, 0, 1);
        const fadeMs = clampNum(
          params.fadeMs ?? (duckAction === 'stop' ? params.duckFadeOutMs ?? 1400 : params.duckFadeInMs ?? 900),
          0,
          5000
        );
        if (duckAction === 'stop') {
          const res = await stopSpotifyDucking(fadeMs);
          return { ok: true, action: 'duck', duckAction: 'stop', fadeMs, ...res };
        }
        const res = await startSpotifyDucking(vol, fadeMs);
        return { ok: true, action: 'duck', duckAction: 'start', duckVolume: vol, fadeMs, ...res };
      }

      if (action === 'stop') {
        const stopped = await stopActiveVoiceover({
          cancelScheduled: Boolean(params.cancelScheduled),
          fadeOutDuckMs: params.duckFadeOutMs ?? 1400,
        });
        return { ok: true, action: 'stop', ...stopped };
      }

      if (action === 'cancel') {
        const cancelledIds = cancelScheduledVoiceovers(params.jobId || null);
        return {
          ok: true,
          action: 'cancel',
          cancelledCount: cancelledIds.length,
          cancelledIds,
          remainingScheduled: scheduledVoiceovers.size,
        };
      }

      if (action === 'speak') {
        return await playVoiceoverNow(params);
      }

      if (action === 'schedule') {
        return await scheduleVoiceover(params);
      }

      throw new Error(`Unsupported dj_voiceover action: ${action}`);
    },
  };

  // =========================================================
  // Zero-Invasion 24/7 Local Listening History Recorder (IndexedDB)
  // =========================================================

  const HISTORY_DB_NAME = 'spotify_mcp_history_v1';
  const HISTORY_DB_VERSION = 1;
  const HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
  const GENRE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

  let historyDbPromise = null;
  let memoryHistoryEvents = [];
  const memoryArtistGenres = new Map();
  let currentHistorySession = null;
  let historyRecorderActive = false;
  let historySeeded = false;
  const genreEnrichQueue = [];
  const genreEnrichQueuedSet = new Set();
  let genreEnrichRunning = false;

  function toLocalDateKey(ts) {
    const d = new Date(Number(ts) || Date.now());
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function openHistoryDb() {
    if (historyDbPromise) return historyDbPromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    historyDbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('events')) {
            const evStore = db.createObjectStore('events', { keyPath: 'id' });
            evStore.createIndex('ts', 'ts', { unique: false });
          }
          if (!db.objectStoreNames.contains('artist_genres')) {
            db.createObjectStore('artist_genres', { keyPath: 'artistUri' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return historyDbPromise;
  }

  async function idbPut(storeName, value) {
    const db = await openHistoryDb();
    if (!db) return false;
    return await new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  async function idbGetAll(storeName) {
    const db = await openHistoryDb();
    if (!db) return null;
    return await new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async function idbDeleteKeys(storeName, keys) {
    if (!keys?.length) return;
    const db = await openHistoryDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        for (const k of keys) store.delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async function clearLocalListeningHistory() {
    memoryHistoryEvents = [];
    const db = await openHistoryDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction('events', 'readwrite');
        tx.objectStore('events').clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  function extractTrackSnapshotFromPlayer(data) {
    const item = data?.item;
    const uri = item?.uri || '';
    if (!uri.startsWith('spotify:track:')) return null;
    const meta = item?.metadata || {};
    if (meta.is_advertisement === 'true' || meta.is_narration === 'true') return null;

    let artists = [];
    if (Array.isArray(item.artists) && item.artists.length > 0) {
      artists = item.artists
        .map((a) => ({ name: a?.name || null, uri: a?.uri || null }))
        .filter((a) => a.name || a.uri);
    } else if (meta.artist_name) {
      artists = [{ name: meta.artist_name, uri: meta.artist_uri || null }];
    }

    const durationMs = Number(item.duration?.milliseconds ?? data?.duration ?? meta.duration ?? 0) || 0;
    return {
      uri,
      name: item.name || meta.title || uri,
      artists,
      album: item.album?.name || meta.album_title || null,
      durationMs,
      contextUri: data?.context?.uri || null,
    };
  }

  function decodeTrackDescriptorProto(raw) {
    // Handles pre-decoded JS objects, google.protobuf.Any { value }, and raw Uint8Array for ExtensionDescriptorData (kind 6)
    if (!raw) return [];
    if (Array.isArray(raw?.descriptors)) {
      return raw.descriptors
        .map((d) => ({
          text: String(d?.text || d?.localizedTerm || '').trim().toLowerCase(),
          weight: Number(d?.weight ?? 1),
          types: Array.isArray(d?.types) ? d.types.map((t) => Number(t)) : [],
        }))
        .filter((d) => d.text);
    }
    if (typeof raw === 'object' && !(raw instanceof Uint8Array) && !ArrayBuffer.isView(raw) && !(raw instanceof ArrayBuffer) && raw.value) {
      return decodeTrackDescriptorProto(raw.value);
    }
    let bytes = null;
    if (raw instanceof Uint8Array) {
      bytes = raw;
    } else if (ArrayBuffer.isView(raw)) {
      bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    } else if (raw instanceof ArrayBuffer) {
      bytes = new Uint8Array(raw);
    } else if (Array.isArray(raw)) {
      bytes = Uint8Array.from(raw);
    } else if (typeof raw === 'object') {
      const keys = Object.keys(raw);
      if (keys.length > 0 && /^\d+$/.test(keys[0])) {
        bytes = new Uint8Array(keys.length);
        for (const k of keys) {
          const idx = Number(k);
          if (idx >= 0 && idx < bytes.length) bytes[idx] = Number(raw[k]) & 0xff;
        }
      }
    }
    if (!bytes || bytes.length === 0) return [];

    const td = new TextDecoder('utf-8');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const readVarint = (buf, pos, end) => {
      let val = 0;
      let shift = 0;
      while (pos < end) {
        const b = buf[pos++];
        val += (b & 0x7f) * Math.pow(2, shift);
        if ((b & 0x80) === 0) break;
        shift += 7;
        if (shift > 49) break;
      }
      return [val, pos];
    };
    const skipField = (wt, pos, end) => {
      if (wt === 0) return readVarint(bytes, pos, end)[1];
      if (wt === 1) return Math.min(end, pos + 8);
      if (wt === 2) {
        const [len, next] = readVarint(bytes, pos, end);
        return Math.min(end, next + len);
      }
      if (wt === 5) return Math.min(end, pos + 4);
      return end;
    };

    const parseOne = (start, end) => {
      let p = start;
      let text = '';
      let localized = '';
      let weight = 0;
      const types = [];
      while (p < end) {
        const [tag, afterTag] = readVarint(bytes, p, end);
        p = afterTag;
        const fn = Math.floor(tag / 8);
        const wt = tag & 7;
        if (fn === 1 && wt === 2) {
          const [len, next] = readVarint(bytes, p, end);
          text = td.decode(bytes.subarray(next, Math.min(end, next + len))).trim().toLowerCase();
          p = Math.min(end, next + len);
        } else if (fn === 2 && wt === 5 && p + 4 <= end) {
          weight = dv.getFloat32(p, true);
          p += 4;
        } else if (fn === 3 && wt === 0) {
          const [v, next] = readVarint(bytes, p, end);
          types.push(v);
          p = next;
        } else if (fn === 3 && wt === 2) {
          const [len, next] = readVarint(bytes, p, end);
          let q = next;
          const subEnd = Math.min(end, next + len);
          while (q < subEnd) {
            const [v, q2] = readVarint(bytes, q, subEnd);
            types.push(v);
            q = q2;
          }
          p = subEnd;
        } else if (fn === 5 && wt === 2) {
          const [len, next] = readVarint(bytes, p, end);
          localized = td.decode(bytes.subarray(next, Math.min(end, next + len))).trim().toLowerCase();
          p = Math.min(end, next + len);
        } else {
          p = skipField(wt, p, end);
        }
      }
      return { text: text || localized, weight, types };
    };

    const out = [];
    let i = 0;
    while (i < bytes.length) {
      const [tag, afterTag] = readVarint(bytes, i, bytes.length);
      i = afterTag;
      const fn = Math.floor(tag / 8);
      const wt = tag & 7;
      if (fn === 1 && wt === 2) {
        const [len, next] = readVarint(bytes, i, bytes.length);
        const subEnd = Math.min(bytes.length, next + len);
        const item = parseOne(next, subEnd);
        if (item.text) out.push(item);
        i = subEnd;
      } else {
        i = skipField(wt, i, bytes.length);
      }
    }
    return out;
  }

  async function fetchTrackGenresFromSpotify(trackUri) {
    if (!trackUri || !trackUri.startsWith('spotify:track:')) return [];
    // Primary: Spotify Desktop native MetadataExtensions kind 6 (TRACK_DESCRIPTOR) — zero rate limits, rich GENRE/MOOD/AESTHETIC tags
    try {
      const mixApi = getPlaylistMixingApi();
      const metaExt = getMetadataExtensionsApi(mixApi);
      if (metaExt?.fetch) {
        const kDesc = mdataKind('TRACK_DESCRIPTOR');
        const kExtra = mdataKind('TRACK_EXTRA_DESCRIPTORS');
        const ext = await fetchTrackMetadataExtensions(metaExt, trackUri, [kDesc, kExtra]);
        const descriptors = [
          ...decodeTrackDescriptorProto(ext[kDesc]),
          ...decodeTrackDescriptorProto(ext[kExtra]),
        ];
        if (descriptors.length > 0) {
          descriptors.sort((a, b) => (b.weight || 0) - (a.weight || 0));
          // Type 1 = GENRE, 7 = AESTHETIC, 16 = MUSICAL_DESCRIPTOR, 2 = MOOD
          const genreTags = [];
          for (const d of descriptors) {
            if (d.types.includes(1) && !genreTags.includes(d.text)) {
              genreTags.push(d.text);
              if (genreTags.length >= 4) break;
            }
          }
          if (genreTags.length > 0) return genreTags;
          // Fallback to aesthetic / musical descriptor / mood if no explicit GENRE type present
          const fallbackTags = [];
          for (const d of descriptors) {
            if ((d.types.includes(7) || d.types.includes(16) || d.types.includes(2) || d.types.length === 0) && !fallbackTags.includes(d.text)) {
              fallbackTags.push(d.text);
              if (fallbackTags.length >= 3) break;
            }
          }
          if (fallbackTags.length > 0) return fallbackTags;
        }
      }
    } catch {
      // fall through
    }
    return [];
  }

  function scheduleTrackGenreEnrichment(trackUris = []) {
    for (const uri of trackUris) {
      if (!uri || !uri.startsWith('spotify:track:')) continue;
      const mem = memoryArtistGenres.get(uri);
      if (mem && Date.now() - mem.fetchedAt < GENRE_CACHE_TTL_MS) continue;
      if (genreEnrichQueuedSet.has(uri)) continue;
      genreEnrichQueuedSet.add(uri);
      genreEnrichQueue.push(uri);
    }
    if (!genreEnrichRunning && genreEnrichQueue.length > 0) {
      runTrackGenreEnrichLoop();
    }
  }

  async function runTrackGenreEnrichLoop() {
    if (genreEnrichRunning) return;
    genreEnrichRunning = true;
    try {
      while (genreEnrichQueue.length > 0) {
        const trackUri = genreEnrichQueue.shift();
        genreEnrichQueuedSet.delete(trackUri);
        const mem = memoryArtistGenres.get(trackUri);
        if (mem && mem.v === 2 && Date.now() - mem.fetchedAt < GENRE_CACHE_TTL_MS) continue;
        const genres = await fetchTrackGenresFromSpotify(trackUri);
        const rec = { artistUri: trackUri, genres, fetchedAt: Date.now(), v: 2 };
        memoryArtistGenres.set(trackUri, rec);
        await idbPut('artist_genres', rec);
        if (genreEnrichQueue.length > 0) await sleep(250);
      }
    } finally {
      genreEnrichRunning = false;
    }
  }

  async function persistHistoryEvent(ev) {
    if (!ev?.id) return;
    memoryHistoryEvents.push(ev);
    if (memoryHistoryEvents.length > 4000) {
      memoryHistoryEvents = memoryHistoryEvents.slice(-3000);
    }
    await idbPut('events', ev);
    if (ev.uri) scheduleTrackGenreEnrichment([ev.uri]);
  }

  function commitHistorySession(session) {
    if (!session || session.committed) return;
    session.committed = true;

    const rawAcc = Math.max(0, Math.round(session.accumulatedMs || 0));
    const dur = Math.max(0, Math.round(session.durationMs || 0));
    const acc = dur > 0 ? Math.min(rawAcc, dur + 5000) : rawAcc;
    const qualified = acc >= 30000 || (dur > 0 && acc >= dur * 0.5);
    const skippedEarly = !qualified && acc >= 3000 && acc < Math.min(18000, dur > 0 ? dur * 0.25 : 18000);
    if (!qualified && !skippedEarly) return;

    const now = Date.now();
    const ev = {
      id: `${now}:${session.uri}`,
      ts: now,
      date: toLocalDateKey(now),
      uri: session.uri,
      name: session.name,
      artists: session.artists,
      ...(session.album ? { album: session.album } : {}),
      durationMs: dur,
      listenedMs: acc,
      qualified,
      skippedEarly,
      ...(session.contextUri ? { contextUri: session.contextUri } : {}),
      source: 'live',
    };
    persistHistoryEvent(ev).catch(() => {});
  }

  function startNewHistorySession(snap, isPlaying, progressMs = 0, initialAccumulatedMs = 0) {
    if (!snap) {
      currentHistorySession = null;
      return;
    }
    currentHistorySession = {
      ...snap,
      startedAt: Date.now(),
      accumulatedMs: Math.max(0, Math.round(initialAccumulatedMs || 0)),
      lastTickAt: Date.now(),
      lastProgressMs: Number(progressMs) || 0,
      isPlaying: Boolean(isPlaying),
      committed: false,
    };
  }

  function computeHistoryTickDelta({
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

    // Sleep/hibernate guard: ignore multi-hour gaps if the machine slept mid-track
    const maxNormalGap = Math.max(dur + 30000, 15 * 60 * 1000);
    if (wallElapsed > maxNormalGap) {
      return { deltaMs: 0, isRepeatLoop: false, nextLoopAccum: 0 };
    }

    if (isTrackChange) {
      const remaining = dur > 0 ? Math.max(0, dur - prevPos) + 2000 : 600000;
      return { deltaMs: Math.min(wallElapsed, remaining), isRepeatLoop: false, nextLoopAccum: 0 };
    }

    // Detect Repeat-1 loop even when Chromium throttled background setInterval across the wrap boundary:
    // (remaining in previous play + current position in new play) matches wallElapsed within clock tolerance.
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

    // Normal same-track progress: bound by both wall clock AND Spotify's own audio progress clock
    // (immune to 60s Chromium background timer throttling AND immune to forward scrubbing inflation!)
    const progressDelta = curPos - prevPos;
    if (progressDelta > 0) {
      return { deltaMs: Math.min(wallElapsed, progressDelta + 1500), isRepeatLoop: false, nextLoopAccum: 0 };
    }
    return { deltaMs: Math.min(wallElapsed, 5000), isRepeatLoop: false, nextLoopAccum: 0 };
  }

  function tickHistorySession() {
    const data = Spotify.Player?.data;
    const isPlaying = Boolean(Spotify.Player?.isPlaying?.() ?? (data ? !data.isPaused : false));
    const progressMs = Number(Spotify.Player?.getProgress?.() ?? data?.positionAsOfTimestamp ?? 0) || 0;
    const snap = extractTrackSnapshotFromPlayer(data);
    const now = Date.now();

    if (currentHistorySession) {
      const isTrackChange = !snap || snap.uri !== currentHistorySession.uri;
      const wallElapsed = Math.max(0, now - currentHistorySession.lastTickAt);
      const tick = computeHistoryTickDelta({
        isPlaying: currentHistorySession.isPlaying,
        wallElapsed,
        durationMs: currentHistorySession.durationMs,
        lastProgressMs: currentHistorySession.lastProgressMs,
        progressMs,
        isTrackChange,
      });

      currentHistorySession.accumulatedMs += tick.deltaMs;
      currentHistorySession.lastTickAt = now;

      if (isTrackChange) {
        commitHistorySession(currentHistorySession);
        startNewHistorySession(snap, isPlaying, progressMs);
        return;
      }

      if (tick.isRepeatLoop && currentHistorySession.accumulatedMs >= 20000) {
        commitHistorySession(currentHistorySession);
        startNewHistorySession(snap, isPlaying, progressMs, tick.nextLoopAccum);
        return;
      }

      currentHistorySession.lastProgressMs = progressMs;
      currentHistorySession.isPlaying = isPlaying;
    } else if (snap) {
      startNewHistorySession(snap, isPlaying, progressMs);
    }
  }

  async function seedHistoryFromPlayHistoryIfEmpty() {
    if (historySeeded) return;
    historySeeded = true;
    try {
      const existing = await idbGetAll('events');
      const cachedGenres = await idbGetAll('artist_genres');
      if (Array.isArray(cachedGenres)) {
        for (const rec of cachedGenres) {
          if (rec?.artistUri) memoryArtistGenres.set(rec.artistUri, rec);
        }
      }
      if (Array.isArray(existing) && existing.length > 0) {
        // Prune expired events (>90d) quietly on startup
        const cutoff = Date.now() - HISTORY_RETENTION_MS;
        const staleIds = existing.filter((e) => (e?.ts || 0) < cutoff).map((e) => e.id);
        if (staleIds.length > 0) await idbDeleteKeys('events', staleIds);
        return;
      }

      // Empty local DB -> seed once from Spotify's PlayHistoryAPI so day-1 queries have signal
      const ph = resolvePlatformService('PlayHistoryAPI');
      if (!ph?.getContents) return;
      const res = await ph.getContents();
      const items = Array.isArray(res) ? res : res?.items || [];
      const now = Date.now();
      const trackUrisToEnrich = [];
      for (let i = 0; i < Math.min(50, items.length); i++) {
        const t = items[i];
        const uri = t?.uri;
        if (!uri || !uri.startsWith('spotify:track:')) continue;
        trackUrisToEnrich.push(uri);
        const ts = now - (i + 1) * 210_000;
        const artists = (t.artists || [])
          .map((a) => ({ name: a?.name || null, uri: a?.uri || null }))
          .filter((a) => a.name || a.uri);
        const dur = Number(t.duration?.milliseconds ?? t.durationMs ?? 0) || 0;
        await idbPut('events', {
          id: `seed:${ts}:${uri}`,
          ts,
          date: toLocalDateKey(ts),
          uri,
          name: t.name || uri,
          artists,
          ...(t.album?.name ? { album: t.album.name } : {}),
          durationMs: dur,
          listenedMs: dur > 0 ? dur : 180000,
          qualified: true,
          skippedEarly: false,
          ...(t.context?.uri ? { contextUri: t.context.uri } : {}),
          source: 'seed_play_history',
        });
      }
      scheduleTrackGenreEnrichment(Array.from(new Set(trackUrisToEnrich)).slice(0, 30));
    } catch {
      // non-fatal bootstrap
    }
  }

  async function batchEnrichTrackGenresInline(trackUris = [], genreMap = new Map()) {
    const unique = Array.from(new Set(trackUris)).filter((u) => u && u.startsWith('spotify:track:')).slice(0, 30);
    if (unique.length === 0) return;
    try {
      const mixApi = getPlaylistMixingApi();
      const metaExt = getMetadataExtensionsApi(mixApi);
      if (!metaExt?.fetch) return;
      const kDesc = mdataKind('TRACK_DESCRIPTOR');
      const res = await metaExt.fetch(...unique.map((u) => [u, kDesc]));
      const now = Date.now();
      for (const uri of unique) {
        const raw = res?.[uri]?.[kDesc];
        const descriptors = decodeTrackDescriptorProto(raw);
        let genres = [];
        if (descriptors.length > 0) {
          descriptors.sort((a, b) => (b.weight || 0) - (a.weight || 0));
          for (const d of descriptors) {
            if (d.types.includes(1) && !genres.includes(d.text)) {
              genres.push(d.text);
              if (genres.length >= 4) break;
            }
          }
          if (genres.length === 0) {
            for (const d of descriptors) {
              if (
                (d.types.includes(7) || d.types.includes(16) || d.types.includes(2) || d.types.length === 0) &&
                !genres.includes(d.text)
              ) {
                genres.push(d.text);
                if (genres.length >= 3) break;
              }
            }
          }
        }
        const rec = { artistUri: uri, genres, fetchedAt: now, v: 2 };
        memoryArtistGenres.set(uri, rec);
        genreMap.set(uri, rec);
        idbPut('artist_genres', rec).catch(() => {});
      }
    } catch {
      // fallback to background loop
      scheduleTrackGenreEnrichment(unique);
    }
  }

  async function exportLocalListeningHistory({ sinceTs = 0, enrichLimit = 30 } = {}) {
    tickHistorySession();
    const idbEvents = await idbGetAll('events');
    const idbGenres = await idbGetAll('artist_genres');

    const genreMap = new Map();
    for (const [k, v] of memoryArtistGenres.entries()) {
      genreMap.set(k, v);
    }
    if (Array.isArray(idbGenres)) {
      for (const rec of idbGenres) {
        if (rec?.artistUri) {
          genreMap.set(rec.artistUri, rec);
          memoryArtistGenres.set(rec.artistUri, rec);
        }
      }
    }

    const rawEvents = Array.isArray(idbEvents) ? idbEvents : memoryHistoryEvents;
    const cutoff = Date.now() - HISTORY_RETENTION_MS;
    const staleIds = [];
    const uncachedTracks = [];
    const validEvents = [];
    let earliestTs = null;
    let latestTs = null;

    for (const ev of rawEvents) {
      if (!ev || !ev.ts) continue;
      if (ev.ts < cutoff) {
        staleIds.push(ev.id);
        continue;
      }
      if (earliestTs === null || ev.ts < earliestTs) earliestTs = ev.ts;
      if (latestTs === null || ev.ts > latestTs) latestTs = ev.ts;
      if (sinceTs > 0 && ev.ts < sinceTs) continue;
      validEvents.push(ev);

      if (ev.uri && ev.uri.startsWith('spotify:track:')) {
        const cached = genreMap.get(ev.uri);
        if (!cached || cached.v !== 2 || Date.now() - cached.fetchedAt >= GENRE_CACHE_TTL_MS) {
          uncachedTracks.push(ev.uri);
        }
      }
    }

    // Batch-enrich up to enrichLimit uncached tracks immediately via local MetadataExtensions kind 6 (~100ms)
    if (uncachedTracks.length > 0) {
      const uniqueUncached = Array.from(new Set(uncachedTracks));
      await batchEnrichTrackGenresInline(uniqueUncached.slice(0, enrichLimit), genreMap);
      if (uniqueUncached.length > enrichLimit) {
        scheduleTrackGenreEnrichment(uniqueUncached.slice(enrichLimit, enrichLimit + 40));
      }
    }

    const events = validEvents.map((ev) => {
      const genreSet = new Set(Array.isArray(ev.genres) ? ev.genres : []);
      const cached = ev.uri ? genreMap.get(ev.uri) : null;
      if (cached && Array.isArray(cached.genres)) {
        for (const g of cached.genres) genreSet.add(g);
      }
      return {
        ...ev,
        ...(genreSet.size ? { genres: Array.from(genreSet) } : {}),
      };
    });

    if (staleIds.length > 0) {
      idbDeleteKeys('events', staleIds).catch(() => {});
    }

    return {
      ok: true,
      events,
      status: {
        recorderActive: historyRecorderActive,
        totalEvents: rawEvents.length - staleIds.length,
        cachedTrackGenres: Array.from(genreMap.keys()).filter((k) => k.startsWith('spotify:track:')).length,
        earliestTs,
        latestTs,
        currentlyPlaying: currentHistorySession
          ? {
              uri: currentHistorySession.uri,
              name: currentHistorySession.name,
              accumulatedMs: Math.round(currentHistorySession.accumulatedMs || 0),
              isPlaying: currentHistorySession.isPlaying,
            }
          : null,
      },
    };
  }

  function initListeningHistoryRecorder() {
    if (historyRecorderActive) return;
    historyRecorderActive = true;
    try {
      tickHistorySession();
      Spotify.Player?.addEventListener?.('songchange', () => tickHistorySession());
      Spotify.Player?.addEventListener?.('onplaypause', () => tickHistorySession());
      document.addEventListener('visibilitychange', () => tickHistorySession());
      setInterval(() => tickHistorySession(), 5000);
      window.addEventListener('beforeunload', () => {
        try {
          tickHistorySession();
          if (currentHistorySession) commitHistorySession(currentHistorySession);
        } catch {
          // ignore
        }
      });
      setTimeout(() => {
        seedHistoryFromPlayHistoryIfEmpty().catch(() => {});
      }, 4000);
    } catch {
      // non-fatal
    }
  }

  // =========================================================
  // AI DJ Voiceover Engine (Smooth 50Hz S-Curve Ducking + Web Audio + Interlude Scheduler)
  // =========================================================

  let voiceoverAudioCtx = null;
  let voiceoverGeneration = 0;
  let activeVoiceover = null;
  let activeDuckState = null;
  let duckRampGen = 0;
  let lastNativeDuckStatus = null;
  let voiceoverJobSeq = 1;
  const scheduledVoiceovers = new Map();
  let voiceoverSchedulerTimer = null;
  const MAX_SCHEDULED_VOICEOVERS = 20;

  function clampNum(val, min, max) {
    const n = Number(val);
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, n));
  }

  function getVoiceoverAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API (AudioContext) is not available in this Spotify client.');
    }
    if (!voiceoverAudioCtx || voiceoverAudioCtx.state === 'closed') {
      voiceoverAudioCtx = new AudioCtx();
    }
    return voiceoverAudioCtx;
  }

  function base64ToArrayBuffer(b64) {
    const cleaned = String(b64).includes(',') && String(b64).trim().startsWith('data:')
      ? String(b64).split(',', 2)[1]
      : String(b64).trim();
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes.buffer;
  }

  async function inspectVoiceoverEnvironment() {
    const playbackApi = resolvePlatformService('PlaybackAPI');
    const exclusiveApi = resolvePlatformService('ExclusiveModeAPI');
    const connectDevices = resolvePlatformService('ConnectDevicesAPI');
    const nativeDuckMethodPresent = typeof playbackApi?._playbackService?.duck === 'function';
    const nativeDuckSupported = nativeDuckMethodPresent && lastNativeDuckStatus === 0;

    let activeDev = null;
    try {
      const cdActive = connectDevices?.getActiveDevice?.();
      if (cdActive) {
        activeDev = {
          id: cdActive.id || null,
          name: cdActive.name || null,
          isActive: Boolean(cdActive.isActive ?? true),
          isLocal: Boolean(cdActive.isLocal ?? cdActive.isSelf),
        };
      } else {
        const list = (await connectDevices?.getDevices?.()) || connectDevices?.state?.devices || [];
        const found = list.find((d) => d.isActive);
        if (found) {
          activeDev = {
            id: found.id || null,
            name: found.name || null,
            isActive: true,
            isLocal: Boolean(found.isLocal ?? found.isSelf),
          };
        }
      }
    } catch {
      // fallback below
    }
    if (!activeDev) activeDev = getActiveDevice();

    // Note: PlaybackAPI._isLocal defaults to false when idle/paused with no active Connect session.
    const isLocalDevice = activeDev
      ? Boolean(activeDev.isLocal)
      : playbackApi?._isPlaying
        ? Boolean(playbackApi._isLocal)
        : true;

    let exclusiveModeEnabled = null;
    try {
      if (exclusiveApi?.getExclusiveModeEnabled) {
        exclusiveModeEnabled = Boolean(await exclusiveApi.getExclusiveModeEnabled());
      }
    } catch {
      exclusiveModeEnabled = null;
    }

    const warnings = [];
    if (exclusiveModeEnabled === true) {
      warnings.push(
        'WASAPI Exclusive Mode is enabled on Spotify Desktop. Chromium Web Audio / voiceover audio cannot mix over an exclusive audio device; disable Exclusive Mode via manage_devices_and_jam(action="set_exclusive_mode", exclusiveMode=false) for voiceovers.'
      );
    }
    if (activeDev && activeDev.isActive && isLocalDevice === false) {
      warnings.push(
        `Active playback is on a remote Spotify Connect device (${activeDev.name || 'remote'}). Voiceover audio plays locally from desktop speakers and will not stream to the remote device.`
      );
    }

    return {
      nativeDuckSupported,
      nativeDuckMethodPresent,
      nativeDuckStatus:
        lastNativeDuckStatus === null
          ? 'untested'
          : lastNativeDuckStatus === 0
            ? 'ok'
            : 'not_available_desktop_stub',
      duckingStrategy: nativeDuckSupported ? 'native_cpp' : 'smooth_scurve_volume',
      isLocalDevice,
      activeDeviceName: activeDev?.name || null,
      exclusiveModeEnabled,
      webAudioSupported: Boolean(window.AudioContext || window.webkitAudioContext),
      speechSynthesisSupported: typeof window.speechSynthesis !== 'undefined',
      warnings,
    };
  }

  async function startSpotifyDucking(duckVolume = 0.5, fadeDurationMs = 900, { waitRatio = 1.0 } = {}) {
    const vol = clampNum(duckVolume, 0, 1);
    const fadeMs = Math.round(clampNum(fadeDurationMs, 0, 5000));
    const playbackApi = resolvePlatformService('PlaybackAPI');
    const svc = playbackApi?._playbackService;

    // Probe native C++ PlaybackService.duck once; Spotify Desktop stubs it to Status.NOT_AVAILABLE (1).
    let nativeStatus = lastNativeDuckStatus;
    if (typeof svc?.duck === 'function' && lastNativeDuckStatus !== 1) {
      try {
        const res = await svc.duck({
          action: 0, // DuckRequest.Action.START
          volume: vol,
          fadeDurationMs: fadeMs,
        });
        nativeStatus = res?.status ?? 1;
        lastNativeDuckStatus = nativeStatus;
        if (nativeStatus === 0) {
          activeDuckState = { mode: 'native_cpp', targetVolume: vol, startedAt: Date.now() };
          return { duckMode: 'native_cpp', status: 0 };
        }
      } catch {
        lastNativeDuckStatus = 1;
        nativeStatus = 1;
      }
    }

    // Smooth 50Hz S-curve volume ramp (preserves original volume in activeDuckState)
    const rampGen = ++duckRampGen;
    const prevVol =
      activeDuckState?.mode === 'js_volume_fallback'
        ? activeDuckState.originalVolume
        : Number(Spotify.Player.getVolume?.() ?? playbackApi?._volume ?? 0.8);
    const safePrev = Number.isFinite(prevVol) && prevVol > 0.02 ? prevVol : 0.8;
    const targetVol = Math.max(0.01, safePrev * vol);
    activeDuckState = {
      mode: 'js_volume_fallback',
      originalVolume: safePrev,
      targetVolume: targetVol,
      startedAt: Date.now(),
    };
    const startCur = Number(Spotify.Player.getVolume?.() ?? safePrev);
    const totalMs = Math.max(80, fadeMs);
    const rampPromise = runAudioRamp({
      durationMs: totalMs,
      curve: 'scurve',
      stepMs: 20,
      isCancelled: () => !activeDuckState || duckRampGen !== rampGen,
      onStep: (t) => {
        Spotify.Player.setVolume(startCur + (targetVol - startCur) * t);
      },
    });
    const ratio = clampNum(waitRatio, 0, 1);
    if (ratio >= 1) {
      await rampPromise;
    } else if (ratio > 0) {
      await Promise.race([rampPromise, sleep(Math.round(totalMs * ratio))]);
    }
    return {
      duckMode: 'js_volume_fallback',
      ...(nativeStatus !== null ? { nativeDuckStatus: nativeStatus } : {}),
      originalVolume: Number(safePrev.toFixed(3)),
      targetVolume: Number(targetVol.toFixed(3)),
    };
  }

  async function stopSpotifyDucking(fadeDurationMs = 1400) {
    const fadeMs = Math.round(clampNum(fadeDurationMs, 0, 5000));
    const state = activeDuckState;
    activeDuckState = null;
    const rampGen = ++duckRampGen;

    const playbackApi = resolvePlatformService('PlaybackAPI');
    const svc = playbackApi?._playbackService;

    if (state?.mode === 'native_cpp' || (!state && typeof svc?.duck === 'function' && lastNativeDuckStatus !== 1)) {
      if (typeof svc?.duck === 'function') {
        try {
          const res = await svc.duck({
            action: 1, // DuckRequest.Action.STOP
            volume: 1.0,
            fadeDurationMs: fadeMs,
          });
          if ((res?.status ?? 1) === 0 || !state) {
            return { duckMode: 'native_cpp', status: res?.status ?? 0 };
          }
        } catch {
          // ignore
        }
      }
    }

    if (state?.mode === 'js_volume_fallback') {
      const startCur = Number(Spotify.Player.getVolume?.() ?? state.targetVolume ?? 0.4);
      const restoreVol = state.originalVolume ?? 0.8;
      await runAudioRamp({
        durationMs: Math.max(80, fadeMs),
        curve: 'scurve',
        stepMs: 20,
        isCancelled: () => Boolean(activeDuckState) || duckRampGen !== rampGen,
        onStep: (t) => {
          Spotify.Player.setVolume(startCur + (restoreVol - startCur) * t);
        },
      });
      if (!activeDuckState && duckRampGen === rampGen) {
        try {
          Spotify.Player.setVolume(restoreVol);
        } catch {
          // ignore
        }
      }
      return { duckMode: 'js_volume_fallback', restoredVolume: Number(restoreVol.toFixed(3)) };
    }

    return { duckMode: 'none' };
  }

  async function applyVocalPocketAssist({ duckSingAlong = false, singAlongVocalVolume = 0.15, duckMidEq = false }) {
    const restore = { singAlong: null, eq: null };

    if (duckSingAlong) {
      const singAlongApi = resolvePlatformService('SingAlongAPI');
      if (singAlongApi?.getCapabilities?.()?.isSupported && singAlongApi.setStatus) {
        try {
          const prevStatus = await singAlongApi.getStatus?.();
          restore.singAlong = { api: singAlongApi, prevStatus };
          await singAlongApi.setStatus('enabled');
          if (singAlongApi.setVocalVolume) {
            await singAlongApi.setVocalVolume(clampNum(singAlongVocalVolume, 0, 1));
          }
        } catch {
          restore.singAlong = null;
        }
      }
    }

    if (duckMidEq) {
      const eqApi = Spotify.Platform?.EqualizerAPI || null;
      if (eqApi) {
        try {
          const snap = await captureEqSnapshot(eqApi);
          restore.eq = { api: eqApi, snap };
          if (!snap.enabled) eqApi.setEnabledState?.(true);
          const g1k = snap.gains[EQ_BAND_KEYS.hz1000] ?? 0;
          const g2k4 = snap.gains[EQ_BAND_KEYS.hz2400] ?? 0;
          eqApi.setFilterGain(EQ_BAND_KEYS.hz1000, Math.max(-12, Number((g1k - 3.5).toFixed(1))));
          eqApi.setFilterGain(EQ_BAND_KEYS.hz2400, Math.max(-12, Number((g2k4 - 2.5).toFixed(1))));
        } catch {
          restore.eq = null;
        }
      }
    }

    return restore;
  }

  async function restoreVocalPocketAssist(restore) {
    if (!restore) return;
    if (restore.singAlong?.api) {
      try {
        const { api, prevStatus } = restore.singAlong;
        if (api.setVocalVolume) await api.setVocalVolume(1.0);
        if (prevStatus && prevStatus !== 'enabled' && api.setStatus) {
          await api.setStatus(prevStatus);
        } else if (!prevStatus && api.setStatus) {
          await api.setStatus('disabled');
        }
      } catch {
        // ignore
      }
    }
    if (restore.eq?.api && restore.eq?.snap) {
      restoreEqSnapshot(restore.eq.api, restore.eq.snap);
    }
  }

  function buildVoiceoverChain(ctx, sourceNode, { radioFx = 'none', voiceVolume = 1.0 }) {
    const outGain = ctx.createGain();
    outGain.gain.value = clampNum(voiceVolume, 0.05, 2.0);
    let tail = sourceNode;

    if (radioFx === 'warm' || radioFx === 'broadcast') {
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 85;
      hp.Q.value = 0.7;

      const warmth = ctx.createBiquadFilter();
      warmth.type = radioFx === 'broadcast' ? 'peaking' : 'lowshelf';
      warmth.frequency.value = 170;
      warmth.Q.value = 1.1;
      warmth.gain.value = 2.5;

      tail.connect(hp);
      hp.connect(warmth);
      tail = warmth;
    }

    if (radioFx === 'broadcast') {
      const presence = ctx.createBiquadFilter();
      presence.type = 'peaking';
      presence.frequency.value = 3200;
      presence.Q.value = 1.4;
      presence.gain.value = 1.8;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -20;
      comp.knee.value = 12;
      comp.ratio.value = 3.0;
      comp.attack.value = 0.012;
      comp.release.value = 0.14;

      tail.connect(presence);
      presence.connect(comp);
      tail = comp;
    }

    tail.connect(outGain);
    outGain.connect(ctx.destination);
    return { outGain };
  }

  async function decodeVoiceoverBuffer(audioBase64) {
    const ctx = getVoiceoverAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const rawBuf = base64ToArrayBuffer(audioBase64);
    return await ctx.decodeAudioData(rawBuf.slice(0));
  }

  function estimateMaxReasonableDurationMs(text) {
    if (!text || typeof text !== 'string') return null;
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const latinWords = (text.match(/[A-Za-z0-9]+/g) || []).length;
    if (cjk === 0 && latinWords === 0) return null;
    const expectedMs = Math.max(2500, cjk * 260 + latinWords * 500 + 2500);
    return Math.max(15000, Math.round(expectedMs * 2.0 + 4000));
  }

  function assertVoiceoverDurationSane(durationMs, { text, maxDurationMs = 35000, skipSanityCheck = false } = {}) {
    if (skipSanityCheck) return;
    const hardCap = clampNum(maxDurationMs ?? 35000, 2000, 120000);
    const textCap = estimateMaxReasonableDurationMs(text);
    const effectiveCap = textCap ? Math.min(hardCap, textCap) : hardCap;
    if (durationMs > effectiveCap) {
      throw new Error(
        `Voiceover audio duration (${(durationMs / 1000).toFixed(1)}s) exceeded sanity limit (${(effectiveCap / 1000).toFixed(1)}s) — likely a TTS repetition/hallucination loop. Playback aborted before touching Spotify; use dj_voiceover(action="synthesize") to audition & retry, or set maxDurationMs/skipSanityCheck=true.`
      );
    }
  }

  const VOICEOVER_PILL_ID = 'smcp-voiceover-pill';

  function showVoiceoverStopPill(label = 'AI DJ Voiceover') {
    try {
      ensureModalStyles();
      hideVoiceoverStopPill();
      const pill = document.createElement('div');
      pill.id = VOICEOVER_PILL_ID;
      pill.className = 'smcp-vo-pill';
      pill.setAttribute('role', 'status');

      const dot = document.createElement('span');
      dot.className = 'smcp-vo-dot';

      const textEl = document.createElement('span');
      textEl.className = 'smcp-vo-label';
      textEl.textContent = String(label || 'AI DJ Voiceover').slice(0, 36);

      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'smcp-vo-stop';
      stopBtn.textContent = 'Stop';
      stopBtn.title = 'Stop AI DJ voiceover and restore music volume';
      stopBtn.addEventListener('click', () => {
        stopActiveVoiceover({ cancelScheduled: false, fadeOutDuckMs: 250 }).catch(() => {});
      });

      pill.appendChild(dot);
      pill.appendChild(textEl);
      pill.appendChild(stopBtn);
      document.body.appendChild(pill);
    } catch {
      // ignore DOM errors
    }
  }

  function hideVoiceoverStopPill() {
    try {
      const existing = document.getElementById(VOICEOVER_PILL_ID);
      if (existing) existing.remove();
    } catch {
      // ignore
    }
  }

  async function stopActiveVoiceover({ cancelScheduled = false, fadeOutDuckMs = 1400 } = {}) {
    voiceoverGeneration++;
    hideVoiceoverStopPill();
    let hadActive = false;
    if (activeVoiceover) {
      hadActive = true;
      const cur = activeVoiceover;
      activeVoiceover = null;
      try {
        cur.abort?.();
      } catch {
        // ignore
      }
      await restoreVocalPocketAssist(cur.assistRestore);
    }
    if (activeDuckState) {
      await stopSpotifyDucking(fadeOutDuckMs);
    }
    const cancelledIds = cancelScheduled ? cancelScheduledVoiceovers(null) : [];
    return {
      hadActive,
      cancelledScheduledCount: cancelledIds.length,
      cancelledIds,
    };
  }

  async function playVoiceoverNow(params = {}, preDecodedBuffer = null) {
    const {
      audioBase64,
      text,
      useSpeechSynthesis = false,
      speechVoice,
      speechLang,
      speechRate = 1.0,
      speechPitch = 1.0,
      duck = true,
      duckVolume = 0.5,
      duckFadeInMs = 900,
      duckFadeOutMs = 1400,
      duckSingAlong = false,
      singAlongVocalVolume = 0.15,
      duckMidEq = false,
      radioFx = 'none',
      voiceVolume = 1.0,
      maxDurationMs = 35000,
      skipSanityCheck = false,
      awaitCompletion = false,
      windowMs = null,
      label = null,
    } = params;

    const env = await inspectVoiceoverEnvironment();

    // Stop any previous active voiceover cleanly before starting a new one
    if (activeVoiceover) {
      await stopActiveVoiceover({ cancelScheduled: false, fadeOutDuckMs: 120 });
    }
    const gen = ++voiceoverGeneration;

    // Mode A: Browser Web Speech API fallback (zero setup)
    if (useSpeechSynthesis && !audioBase64) {
      if (typeof window.speechSynthesis === 'undefined') {
        throw new Error('window.speechSynthesis is not available in this Spotify client.');
      }
      if (!text || !String(text).trim()) {
        throw new Error('text is required when useSpeechSynthesis=true.');
      }

      const utter = new SpeechSynthesisUtterance(String(text));
      utter.rate = clampNum(speechRate, 0.5, 2.0);
      utter.pitch = clampNum(speechPitch, 0.5, 2.0);
      utter.volume = clampNum(voiceVolume, 0, 1);
      if (speechLang) utter.lang = speechLang;
      if (speechVoice) {
        const voices = window.speechSynthesis.getVoices?.() || [];
        const needle = String(speechVoice).toLowerCase();
        const found = voices.find(
          (v) => v.name.toLowerCase().includes(needle) || v.lang.toLowerCase() === needle
        );
        if (found) utter.voice = found;
      }

      let duckInfo = { duckMode: 'disabled' };
      if (duck) duckInfo = await startSpotifyDucking(duckVolume, duckFadeInMs, { waitRatio: 0.65 });
      const assistRestore = await applyVocalPocketAssist({ duckSingAlong, singAlongVocalVolume, duckMidEq });

      const completionPromise = new Promise((resolve) => {
        let settled = false;
        const finish = async (reason) => {
          if (settled) return;
          settled = true;
          if (activeVoiceover?.gen === gen) {
            activeVoiceover = null;
            hideVoiceoverStopPill();
            await restoreVocalPocketAssist(assistRestore);
            if (duck) await stopSpotifyDucking(duckFadeOutMs);
          }
          resolve({ finished: true, reason });
        };

        activeVoiceover = {
          gen,
          mode: 'speech_synthesis',
          label: label || String(text).slice(0, 80),
          startedAt: Date.now(),
          durationMs: null,
          assistRestore,
          abort: () => {
            try {
              window.speechSynthesis.cancel();
            } catch {
              // ignore
            }
            finish('aborted');
          },
        };

        utter.onend = () => finish('ended');
        utter.onerror = (ev) => finish(`error:${ev?.error || 'unknown'}`);
        showVoiceoverStopPill(activeVoiceover.label);
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utter);
      });

      if (awaitCompletion) {
        await completionPromise;
      }

      return {
        ok: true,
        action: 'speak',
        mode: 'speech_synthesis',
        completed: Boolean(awaitCompletion),
        duck: duck ? { enabled: true, volume: duckVolume, ...duckInfo } : { enabled: false },
        environment: env,
        ...(env.warnings.length ? { warnings: env.warnings } : {}),
      };
    }

    // Mode B: High-quality decoded Web Audio playback (TTS HTTP / local file / base64)
    if (!preDecodedBuffer && !audioBase64) {
      throw new Error('audioBase64 is required for Web Audio voiceover playback.');
    }

    const ctx = getVoiceoverAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const audioBuffer = preDecodedBuffer || (await decodeVoiceoverBuffer(audioBase64));
    const durationMs = Math.round(audioBuffer.duration * 1000);
    assertVoiceoverDurationSane(durationMs, { text, maxDurationMs, skipSanityCheck });

    if (gen !== voiceoverGeneration) {
      return { ok: false, cancelled: true, durationMs };
    }

    let duckInfo = { duckMode: 'disabled' };
    if (duck) {
      duckInfo = await startSpotifyDucking(duckVolume, duckFadeInMs, { waitRatio: 0.65 });
    }
    const assistRestore = await applyVocalPocketAssist({ duckSingAlong, singAlongVocalVolume, duckMidEq });

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    const { outGain } = buildVoiceoverChain(ctx, source, { radioFx, voiceVolume });

    const completionPromise = new Promise((resolve) => {
      let settled = false;
      const finish = async (reason) => {
        if (settled) return;
        settled = true;
        if (activeVoiceover?.gen === gen) {
          activeVoiceover = null;
          hideVoiceoverStopPill();
          await restoreVocalPocketAssist(assistRestore);
          if (duck) await stopSpotifyDucking(duckFadeOutMs);
        }
        resolve({ finished: true, reason });
      };

      activeVoiceover = {
        gen,
        mode: 'web_audio',
        label: label || (text ? String(text).slice(0, 80) : 'voiceover'),
        startedAt: Date.now(),
        durationMs,
        radioFx,
        assistRestore,
        abort: () => {
          try {
            const now = ctx.currentTime;
            outGain.gain.cancelScheduledValues(now);
            outGain.gain.setValueAtTime(outGain.gain.value, now);
            outGain.gain.linearRampToValueAtTime(0.0001, now + 0.04);
            source.stop(now + 0.045);
          } catch {
            try {
              source.stop();
            } catch {
              // ignore
            }
          }
          finish('aborted');
        },
      };

      source.onended = () => finish('ended');
      showVoiceoverStopPill(activeVoiceover.label);
      source.start();
    });

    if (awaitCompletion) {
      await completionPromise;
    }

    const fitsWindow = typeof windowMs === 'number' && windowMs > 0 ? durationMs <= windowMs : undefined;
    const overflowMs = typeof windowMs === 'number' && windowMs > 0 ? Math.max(0, durationMs - windowMs) : undefined;

    return {
      ok: true,
      action: 'speak',
      mode: 'web_audio',
      durationMs,
      radioFx,
      completed: Boolean(awaitCompletion),
      duck: duck ? { enabled: true, volume: duckVolume, ...duckInfo } : { enabled: false },
      ...(fitsWindow !== undefined ? { windowMs, fitsWindow, overflowMs } : {}),
      environment: env,
      ...(env.warnings.length ? { warnings: env.warnings } : {}),
    };
  }

  function ensureVoiceoverScheduler() {
    if (voiceoverSchedulerTimer || scheduledVoiceovers.size === 0) return;
    voiceoverSchedulerTimer = setInterval(() => {
      if (scheduledVoiceovers.size === 0) {
        clearInterval(voiceoverSchedulerTimer);
        voiceoverSchedulerTimer = null;
        return;
      }

      const now = Date.now();
      const data = Spotify.Player.data;
      const curUri = data?.item?.uri || null;
      const isPlaying = Boolean(Spotify.Player.isPlaying?.() ?? (data ? !data.isPaused : false));
      const progressMs = Spotify.Player.getProgress?.() ?? data?.positionAsOfTimestamp ?? 0;

      for (const [id, job] of Array.from(scheduledVoiceovers.entries())) {
        if (job.expiresAt && now > job.expiresAt) {
          scheduledVoiceovers.delete(id);
          continue;
        }

        let shouldFire = false;
        if (job.triggerMode === 'delay') {
          if (now >= job.fireAtEpochMs) shouldFire = true;
        } else if (job.triggerMode === 'progress') {
          if (curUri && job.targetTrackUri && curUri !== job.targetTrackUri) {
            // Track changed away from the scheduled interlude track -> expire cleanly
            scheduledVoiceovers.delete(id);
            continue;
          }
          if (
            isPlaying &&
            (!job.targetTrackUri || curUri === job.targetTrackUri) &&
            progressMs >= job.triggerAtProgressMs &&
            progressMs <= job.triggerAtProgressMs + 3500
          ) {
            shouldFire = true;
          }
        } else if (job.triggerMode === 'track_entry') {
          const offset = job.offsetMs || 0;
          if (
            isPlaying &&
            curUri === job.triggerOnTrackUri &&
            progressMs >= offset &&
            progressMs <= offset + 4500
          ) {
            shouldFire = true;
          }
        }

        if (shouldFire) {
          scheduledVoiceovers.delete(id);
          playVoiceoverNow(job.params, job.audioBuffer).catch(() => {
            // non-fatal scheduled playback failure
          });
        }
      }

      if (scheduledVoiceovers.size === 0 && voiceoverSchedulerTimer) {
        clearInterval(voiceoverSchedulerTimer);
        voiceoverSchedulerTimer = null;
      }
    }, 80);
  }

  async function scheduleVoiceover(params = {}) {
    if (scheduledVoiceovers.size >= MAX_SCHEDULED_VOICEOVERS) {
      // Evict oldest job to keep memory bounded
      const oldestKey = scheduledVoiceovers.keys().next().value;
      if (oldestKey) scheduledVoiceovers.delete(oldestKey);
    }

    const env = await inspectVoiceoverEnvironment();
    let audioBuffer = null;
    let durationMs = null;

    if (params.audioBase64) {
      audioBuffer = await decodeVoiceoverBuffer(params.audioBase64);
      durationMs = Math.round(audioBuffer.duration * 1000);
      assertVoiceoverDurationSane(durationMs, {
        text: params.text,
        maxDurationMs: params.maxDurationMs,
        skipSanityCheck: params.skipSanityCheck,
      });
    } else if (!params.useSpeechSynthesis) {
      throw new Error('audioBase64 or useSpeechSynthesis=true is required for action="schedule".');
    }

    const curUri = Spotify.Player.data?.item?.uri || null;
    let triggerMode = null;
    let triggerSummary = {};
    const job = {
      id: `vo_${voiceoverJobSeq++}`,
      createdAt: Date.now(),
      expiresAt: Date.now() + clampNum(params.ttlMs ?? 15 * 60 * 1000, 5000, 60 * 60 * 1000),
      audioBuffer,
      durationMs,
      label: params.label || (params.text ? String(params.text).slice(0, 80) : 'scheduled-voiceover'),
      params: { ...params, audioBase64: audioBuffer ? undefined : params.audioBase64, awaitCompletion: false },
    };

    if (typeof params.delayMs === 'number') {
      triggerMode = 'delay';
      job.triggerMode = 'delay';
      job.fireAtEpochMs = Date.now() + Math.max(0, Math.round(params.delayMs));
      triggerSummary = { triggerMode, delayMs: Math.max(0, Math.round(params.delayMs)) };
    } else if (params.triggerOnTrackUri) {
      triggerMode = 'track_entry';
      job.triggerMode = 'track_entry';
      job.triggerOnTrackUri = params.triggerOnTrackUri;
      job.offsetMs = Math.max(0, Math.round(params.offsetMs ?? 300));
      triggerSummary = {
        triggerMode,
        triggerOnTrackUri: job.triggerOnTrackUri,
        offsetMs: job.offsetMs,
      };
    } else if (typeof params.triggerAtProgressMs === 'number') {
      triggerMode = 'progress';
      job.triggerMode = 'progress';
      job.triggerAtProgressMs = Math.max(0, Math.round(params.triggerAtProgressMs));
      job.targetTrackUri = params.targetTrackUri || curUri;
      triggerSummary = {
        triggerMode,
        triggerAtProgressMs: job.triggerAtProgressMs,
        targetTrackUri: job.targetTrackUri,
      };
    } else {
      throw new Error(
        'action="schedule" requires one of: triggerAtProgressMs (interlude cue), triggerOnTrackUri (upcoming track entry), or delayMs.'
      );
    }

    scheduledVoiceovers.set(job.id, job);
    ensureVoiceoverScheduler();

    const windowMs = params.windowMs;
    const fitsWindow =
      typeof windowMs === 'number' && windowMs > 0 && durationMs !== null ? durationMs <= windowMs : undefined;
    const overflowMs =
      typeof windowMs === 'number' && windowMs > 0 && durationMs !== null
        ? Math.max(0, durationMs - windowMs)
        : undefined;

    return {
      ok: true,
      action: 'schedule',
      jobId: job.id,
      durationMs,
      ...triggerSummary,
      ...(fitsWindow !== undefined ? { windowMs, fitsWindow, overflowMs } : {}),
      scheduledCount: scheduledVoiceovers.size,
      environment: env,
      ...(env.warnings.length ? { warnings: env.warnings } : {}),
    };
  }

  function cancelScheduledVoiceovers(jobId) {
    const cancelled = [];
    if (jobId) {
      if (scheduledVoiceovers.delete(jobId)) cancelled.push(jobId);
    } else {
      for (const id of scheduledVoiceovers.keys()) cancelled.push(id);
      scheduledVoiceovers.clear();
    }
    if (scheduledVoiceovers.size === 0 && voiceoverSchedulerTimer) {
      clearInterval(voiceoverSchedulerTimer);
      voiceoverSchedulerTimer = null;
    }
    return cancelled;
  }

  async function getVoiceoverStatus() {
    const env = await inspectVoiceoverEnvironment();
    const scheduled = Array.from(scheduledVoiceovers.values()).map((j) => ({
      jobId: j.id,
      label: j.label,
      triggerMode: j.triggerMode,
      durationMs: j.durationMs,
      ...(j.triggerMode === 'progress'
        ? { triggerAtProgressMs: j.triggerAtProgressMs, targetTrackUri: j.targetTrackUri }
        : j.triggerMode === 'track_entry'
          ? { triggerOnTrackUri: j.triggerOnTrackUri, offsetMs: j.offsetMs }
          : { firesInMs: Math.max(0, j.fireAtEpochMs - Date.now()) }),
    }));

    return {
      ok: true,
      active: activeVoiceover
        ? {
            mode: activeVoiceover.mode,
            label: activeVoiceover.label,
            elapsedMs: Date.now() - activeVoiceover.startedAt,
            durationMs: activeVoiceover.durationMs,
            radioFx: activeVoiceover.radioFx || null,
          }
        : null,
      ducking: activeDuckState
        ? { active: true, mode: activeDuckState.mode, targetVolume: activeDuckState.targetVolume }
        : { active: false },
      scheduled,
      environment: env,
    };
  }

  // =========================================================
  // AI DJ Internal Helpers
  // =========================================================

  let liveSwitchGeneration = 0;

  const EQ_BAND_KEYS = {
    hz60: 'audio.equalizer.low_shelf_gain_v2',
    hz150: 'audio.equalizer.low_peak_gain_v2',
    hz400: 'audio.equalizer.low_mid_peak_gain_v2',
    hz1000: 'audio.equalizer.high_mid_peak_gain_v2',
    hz2400: 'audio.equalizer.high_peak_gain_v2',
    hz15000: 'audio.equalizer.high_shelf_gain_v2',
  };

  function getPlaylistMixingApi() {
    let api = Spotify.Platform?.PlaylistMixingAPI || null;
    if (!api && Spotify.Platform?.Registry?.resolve) {
      try {
        api = Spotify.Platform.Registry.resolve(Symbol.for('PlaylistMixingAPI'));
      } catch {
        api = null;
      }
    }
    return api;
  }

  function requirePlaylistMixingApi() {
    const api = getPlaylistMixingApi();
    if (!api) {
      throw new Error('PlaylistMixingAPI is not available on this Spotify client version or account.');
    }
    return api;
  }

  function getMetadataExtensionsApi(mixApi) {
    if (mixApi?._metadataExtensionsAPI) return mixApi._metadataExtensionsAPI;
    if (Spotify.Platform?.Registry?.resolve) {
      try {
        return Spotify.Platform.Registry.resolve(Symbol.for('MetadataExtensions'));
      } catch {
        return null;
      }
    }
    return null;
  }

  async function fetchTrackMetaFallback(trackUri, trackId) {
    // Prefer Spotify internal GraphQL getTrack (verified 100% reliable on Desktop 1.3.9!)
    try {
      const gql = await runGraphQLQuery('getTrack', { uri: trackUri });
      const tu = gql?.trackUnion;
      if (tu?.name) {
        const artists = [...(tu.firstArtist?.items || []), ...(tu.otherArtists?.items || [])].map((a) => ({
          name: a.profile?.name || a.name || null,
          uri: a.uri || null,
        }));
        return {
          uri: tu.uri || trackUri,
          name: tu.name,
          artists,
          durationMs: tu.duration?.totalMilliseconds ?? null,
        };
      }
    } catch {
      // fall through
    }
    // Fallback: Spotify internal spclient metadata/4 (no Web API OAuth/rate-limit issues)
    try {
      const hexId = Spotify.URI.idToHex?.(trackId);
      if (hexId) {
        const meta = await Spotify.CosmosAsync.get(
          `https://spclient.wg.spotify.com/metadata/4/track/${hexId}?market=from_token`
        );
        if (meta?.name) {
          return {
            uri: trackUri,
            name: meta.name,
            artists: (meta.artist || []).map((a) => ({
              name: a.name || null,
              uri: a.gid ? `spotify:artist:${Spotify.URI.hexToId?.(a.gid) || ''}` : null,
            })),
            durationMs: meta.duration ?? null,
          };
        }
      }
    } catch {
      // fall through
    }
    try {
      const t = await Spotify.CosmosAsync.get(`https://api.spotify.com/v1/tracks/${trackId}`);
      if (t?.name) {
        return {
          uri: t.uri || trackUri,
          name: t.name,
          artists: (t.artists || []).map((a) => ({ name: a.name, uri: a.uri })),
          durationMs: t.duration_ms ?? null,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  async function fetchTrackMetadataExtensions(metaExt, trackUri, extIds) {
    const out = {};
    if (!metaExt?.fetch) return out;
    try {
      const res = await metaExt.fetch(...extIds.map((id) => [trackUri, id]));
      for (const id of extIds) {
        if (res?.[trackUri]?.[id] !== undefined) out[id] = res[trackUri][id];
      }
      return out;
    } catch {
      await Promise.allSettled(
        extIds.map(async (id) => {
          const res = await metaExt.fetch([trackUri, id]);
          if (res?.[trackUri]?.[id] !== undefined) out[id] = res[trackUri][id];
        })
      );
      return out;
    }
  }

  function extractDownbeatsMs(beatsExt) {
    const beats = beatsExt?.beats || [];
    const out = [];
    for (const b of beats) {
      if (b.value === 1 || (b.downbeatConfidence ?? 0) >= 0.5) {
        out.push(Math.round((b.time ?? 0) * 1000));
      }
    }
    return out;
  }

  function measureLocalBarsDurationMs(downbeatsMs, startMs, bars) {
    if (!Array.isArray(downbeatsMs) || downbeatsMs.length < 2 || !Number.isFinite(bars) || bars <= 0) {
      return null;
    }
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < downbeatsMs.length; i++) {
      const d = Math.abs(downbeatsMs[i] - startMs);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestIdx + bars < downbeatsMs.length) {
      const dur = downbeatsMs[bestIdx + bars] - downbeatsMs[bestIdx];
      if (dur >= 500) return dur;
    }
    // Extrapolate from nearest local 4-bar span if near end of track
    const refStart = Math.max(0, Math.min(bestIdx, downbeatsMs.length - 5));
    const refSpan = Math.min(4, downbeatsMs.length - 1 - refStart);
    if (refSpan > 0) {
      const barDur = (downbeatsMs[refStart + refSpan] - downbeatsMs[refStart]) / refSpan;
      if (barDur >= 300) return Math.round(barDur * bars);
    }
    return null;
  }

  const FIXED_LOOP_BEATS = { 8: 1, 1: 2, 2: 4, 3: 8, 4: 16 };

  function isFlatCurveAt(curveObj, targetVal, tol = 0.005) {
    if (!curveObj?.curves?.length) return true;
    for (const seg of curveObj.curves) {
      for (const pt of seg.points || []) {
        if (Math.abs((pt.y ?? targetVal) - targetVal) > tol) return false;
      }
    }
    return true;
  }

  function isNeutralFilterGroup(group) {
    if (!group || typeof group !== 'object') return true;
    return (
      isFlatCurveAt(group.cutoff, 0.5) &&
      isFlatCurveAt(group.resonance, 0.5) &&
      isFlatCurveAt(group.noiseColor, 0.5)
    );
  }

  function collectTransitionWarnings(recipe) {
    const warnings = [];
    const ov = recipe?.overlap;
    if (!ov) return warnings;
    if (ov.startBMs < 500 && (ov.isBeatmatched || Math.abs((ov.speedB ?? 1) - 1) > 0.001)) {
      warnings.push(
        `startBMs (${ov.startBMs}ms) is below Spotify's 500ms pre-roll safety margin; shift startAMs and startBMs forward by >=1 bar to avoid intermittent Track A drop on Spotify Desktop.`
      );
    }
    return warnings;
  }

  async function buildNativeTransitionRecipe(mixApi, params) {
    const {
      trackAUri,
      trackBUri,
      trackARowId,
      trackBRowId,
      mode = 'auto',
      startAMs,
      startBMs,
      durationMs,
      durationBars,
      beatmatch,
      presetId,
      volumeStyleId,
      eqStyleId,
      filterFxStyleId,
      fxStyleId,
      loopingStyleId,
      jogwheelStyleId,
      curveOverrides,
    } = params;

    const metaExt = getMetadataExtensionsApi(mixApi);

    const kBeats = mdataKind('BEATS');
    const [candidates, beatsAExt, beatsBExt] = await Promise.all([
      (async () => {
        try {
          return await mixApi.getAutoTransitionCandidatesForTrackPair(trackAUri, trackBUri);
        } catch {
          const autoTransition = await mixApi.getAutoTransitionForTrackPair(trackAUri, trackBUri);
          return { autoTransition, beatmatchedCandidate: null };
        }
      })(),
      fetchTrackMetadataExtensions(metaExt, trackAUri, [kBeats]).catch(() => ({})),
      fetchTrackMetadataExtensions(metaExt, trackBUri, [kBeats]).catch(() => ({})),
    ]);

    const base =
      mode === 'long'
        ? candidates?.beatmatchedCandidate || candidates?.autoTransition
        : candidates?.autoTransition || candidates?.beatmatchedCandidate;

    if (!base?.overlap) {
      throw new Error(`Spotify could not compute a transition baseline for ${trackAUri} -> ${trackBUri}`);
    }

    let maxLen = 35000;
    try {
      const m = await mixApi.getMaxTransitionLength();
      if (Number.isFinite(m) && m > 0) maxLen = m;
    } catch {
      // default 35000ms
    }

    const downbeatsA = extractDownbeatsMs(beatsAExt[kBeats]);
    const downbeatsB = extractDownbeatsMs(beatsBExt[kBeats]);

    const overlap = { ...base.overlap };
    if (trackARowId) overlap.trackARowId = trackARowId;
    if (trackBRowId) overlap.trackBRowId = trackBRowId;

    const customStartA = Number.isFinite(startAMs);
    const customStartB = Number.isFinite(startBMs);
    if (customStartA) overlap.startAMs = Math.max(0, Math.round(startAMs));
    if (customStartB) overlap.startBMs = Math.max(0, Math.round(startBMs));

    const baseBarMs =
      base.overlap.durationBars > 0 && base.overlap.durationMs > 0
        ? base.overlap.durationMs / base.overlap.durationBars
        : overlap.bpmA > 0
          ? 4 * (60000 / overlap.bpmA)
          : 2000;

    let targetBars = overlap.durationBars;
    if (Number.isFinite(durationBars) && durationBars > 0) {
      targetBars = durationBars;
      overlap.durationBars = durationBars;
      if (!Number.isFinite(durationMs)) {
        // Measure EXACT local downbeat-grid duration around startAMs (fixes variable-tempo tracks!)
        const localDurA = measureLocalBarsDurationMs(downbeatsA, overlap.startAMs, durationBars);
        const computedMs = localDurA ?? Math.round(baseBarMs * durationBars);
        overlap.durationMs = Math.min(maxLen, Math.max(500, computedMs));
      }
    }
    if (Number.isFinite(durationMs) && durationMs > 0) {
      overlap.durationMs = Math.min(maxLen, Math.max(500, Math.round(durationMs)));
      if (!Number.isFinite(durationBars) && baseBarMs > 0) {
        targetBars = Math.max(1, Math.round(overlap.durationMs / baseBarMs));
        overlap.durationBars = targetBars;
      }
    }

    // Recompute exact local beatmatched speedB from real local bar durations when beatmatched
    let beatmatchPreference = base.beatmatchPreference ?? 0;
    if (beatmatch === false) {
      overlap.isBeatmatched = false;
      overlap.speedA = 1;
      overlap.speedB = 1;
      beatmatchPreference = 1; // BEATMATCH_PREFERENCE_OFF
    } else if (beatmatch === true || (beatmatch === undefined && overlap.isBeatmatched)) {
      overlap.isBeatmatched = true;
      overlap.speedA = 1;
      const localDurA = measureLocalBarsDurationMs(downbeatsA, overlap.startAMs, targetBars);
      const localDurB = measureLocalBarsDurationMs(downbeatsB, overlap.startBMs, targetBars);
      if (localDurA && localDurB && (customStartA || customStartB || Number.isFinite(durationBars) || !overlap.speedB || overlap.speedB === 1)) {
        const direct = localDurB / localDurA;
        const half = (localDurB * 0.5) / localDurA;
        const dbl = (localDurB * 2) / localDurA;
        const bestRatio = [direct, half, dbl].sort((a, b) => Math.abs(1 - a) - Math.abs(1 - b))[0];
        if (bestRatio >= 0.85 && bestRatio <= 1.15) {
          overlap.speedB = bestRatio;
        }
      } else if (overlap.bpmA > 0 && overlap.bpmB > 0 && (!overlap.speedB || overlap.speedB === 1)) {
        const direct = overlap.bpmA / overlap.bpmB;
        const half = overlap.bpmA / (overlap.bpmB * 2);
        const dbl = overlap.bpmA / (overlap.bpmB / 2);
        const bestRatio = [direct, half, dbl].sort((a, b) => Math.abs(1 - a) - Math.abs(1 - b))[0];
        if (bestRatio >= 0.85 && bestRatio <= 1.15) {
          overlap.speedB = bestRatio;
        }
      }
      if (beatmatch === true) beatmatchPreference = 2; // BEATMATCH_PREFERENCE_ON
    }

    // Match Spotify Mix Editor (fc.aH): sync overlap bpmA/bpmB with durationBars/durationMs & normalize itemSpeed
    if (overlap.isBeatmatched && overlap.durationBars > 0 && overlap.durationMs > 0) {
      const effectiveBpm = (4 * overlap.durationBars * 60000) / overlap.durationMs;
      if (Number.isFinite(effectiveBpm) && effectiveBpm > 0) {
        overlap.bpmA = effectiveBpm;
        overlap.bpmB = effectiveBpm;
      }
    }
    overlap.itemSpeedA = Number.isFinite(overlap.itemSpeedA) && overlap.itemSpeedA > 0 ? overlap.itemSpeedA : 1;
    overlap.itemSpeedB = Number.isFinite(overlap.itemSpeedB) && overlap.itemSpeedB > 0 ? overlap.itemSpeedB : 1;

    const basePreset = base.preset || { id: 1, type: 3 };
    const preset = {
      ...basePreset,
      id: Number.isInteger(presetId) ? presetId : basePreset.id,
      type: basePreset.type ?? 3,
    };
    if (Number.isInteger(volumeStyleId)) preset.volumeStyleOverride = { id: volumeStyleId };
    if (Number.isInteger(eqStyleId)) preset.eqStyleOverride = { id: eqStyleId };
    if (Number.isInteger(filterFxStyleId)) preset.filterFxStyleOverride = { id: filterFxStyleId };
    if (Number.isInteger(fxStyleId)) preset.fxStyleOverride = { id: fxStyleId };
    if (Number.isInteger(jogwheelStyleId)) preset.jogwheelStyleOverride = { id: jogwheelStyleId };
    if (Number.isInteger(loopingStyleId) && loopingStyleId > 0) {
      preset.loopingStyleOverride = { id: loopingStyleId };
      // Fetch real Spotify looping blocks (required for HalvingEnd & custom beat loops!)
      try {
        const loopRes = await mixApi.getLoopingBlocksForLoopingStyleIds([loopingStyleId]);
        const entry = loopRes?.loopingStyleBlocks?.find((b) => b?.style?.id === loopingStyleId);
        const blocks = entry?.out?.blocks;
        if (Array.isArray(blocks) && blocks.length > 0) {
          preset.loopingOutBlocksOverride = { blocks };
        } else if (FIXED_LOOP_BEATS[loopingStyleId]) {
          preset.loopingOutBlocksOverride = {
            blocks: [{ type: 1, beats: FIXED_LOOP_BEATS[loopingStyleId], start: 0, end: 1 }],
          };
        }
      } catch {
        if (FIXED_LOOP_BEATS[loopingStyleId]) {
          preset.loopingOutBlocksOverride = {
            blocks: [{ type: 1, beats: FIXED_LOOP_BEATS[loopingStyleId], start: 0, end: 1 }],
          };
        }
      }
    }

    // Apply point-by-point custom automation curve overrides (Volume, 3-band EQ, Filter, FX)
    if (curveOverrides && typeof curveOverrides === 'object') {
      if (curveOverrides.volumeOutCurveOverride) preset.volumeOutCurveOverride = curveOverrides.volumeOutCurveOverride;
      if (curveOverrides.volumeInCurveOverride) preset.volumeInCurveOverride = curveOverrides.volumeInCurveOverride;
      if (curveOverrides.eqOutCurveOverrides) preset.eqOutCurveOverrides = curveOverrides.eqOutCurveOverrides;
      if (curveOverrides.eqInCurveOverrides) preset.eqInCurveOverrides = curveOverrides.eqInCurveOverrides;

      // Avoid attaching dummy flat-0.5 filter curve overrides; use clean filterFxStyleOverride: { id: 0 } instead
      const hasFltOverrides = Boolean(curveOverrides.filterOutCurveOverrides || curveOverrides.filterInCurveOverrides);
      if (hasFltOverrides) {
        const neutralOut = isNeutralFilterGroup(curveOverrides.filterOutCurveOverrides);
        const neutralIn = isNeutralFilterGroup(curveOverrides.filterInCurveOverrides);
        if (neutralOut && neutralIn) {
          if (!preset.filterFxStyleOverride) preset.filterFxStyleOverride = { id: 0 };
        } else {
          if (curveOverrides.filterOutCurveOverrides) preset.filterOutCurveOverrides = curveOverrides.filterOutCurveOverrides;
          if (curveOverrides.filterInCurveOverrides) preset.filterInCurveOverrides = curveOverrides.filterInCurveOverrides;
        }
      }

      if (curveOverrides.fxOutCurveOverrides) preset.fxOutCurveOverrides = curveOverrides.fxOutCurveOverrides;
      if (curveOverrides.fxInCurveOverrides) preset.fxInCurveOverrides = curveOverrides.fxInCurveOverrides;
      // Ensure Spotify mounts a matching tail FX processor when fx curve overrides are present
      if ((preset.fxOutCurveOverrides || preset.fxInCurveOverrides) && !preset.fxStyleOverride) {
        const fxGroup = preset.fxOutCurveOverrides || preset.fxInCurveOverrides;
        if (fxGroup.echoDryWet) preset.fxStyleOverride = { id: 5 }; // EchoHalfOutEnd
        else if (fxGroup.reverbDryWet) preset.fxStyleOverride = { id: 3 }; // ReverbOutEnd
        else if (fxGroup.delayDryWet) preset.fxStyleOverride = { id: 9 }; // Delay3QCutEnd
      }
    }

    return {
      ...base,
      overlap,
      preset,
      isOverlapOverride: true,
      isPresetIdOverride: true,
      beatmatchPreference,
    };
  }

  async function resolvePlaylistTransitionPair(playlistUri, { itemUid, trackAUri, trackBUri }) {
    const page = await Spotify.Platform.PlaylistAPI.getContents(playlistUri, { offset: 0, limit: 500 });
    const items = page?.items || [];
    let idx = -1;

    if (itemUid) {
      idx = items.findIndex((it) => (it?.uid || it?.rowId) === itemUid);
    }
    if (idx === -1 && trackAUri && trackBUri) {
      idx = items.findIndex((it, i) => it?.uri === trackAUri && items[i + 1]?.uri === trackBUri);
    }
    if (idx === -1 && trackAUri) {
      idx = items.findIndex((it) => it?.uri === trackAUri);
    }

    if (idx === -1) {
      throw new Error(`Could not find track in playlist ${playlistUri}`);
    }
    const itemA = items[idx];
    const itemB = items[idx + 1];
    if (!itemB?.uri) {
      throw new Error('Track A is the last item in the playlist; there is no next track to transition into.');
    }
    return {
      index: idx,
      trackAUri: itemA.uri,
      trackAUid: itemA.uid || itemA.rowId,
      trackAName: itemA.name || null,
      trackBUri: itemB.uri,
      trackBUid: itemB.uid || itemB.rowId,
      trackBName: itemB.name || null,
    };
  }

  function easeCurve(t, curve) {
    const x = Math.max(0, Math.min(1, t));
    if (curve === 'linear') return x;
    if (curve === 'exp') return x * x;
    // Smooth cosine S-curve (DJ crossfader feel)
    return 0.5 - 0.5 * Math.cos(Math.PI * x);
  }

  async function runAudioRamp({ durationMs, curve, stepMs = 25, isCancelled, onStep }) {
    const tickMs = Math.max(12, Math.round(stepMs));
    const steps = Math.max(1, Math.round(durationMs / tickMs));
    for (let i = 1; i <= steps; i++) {
      if (isCancelled()) return;
      const eased = easeCurve(i / steps, curve);
      try {
        onStep(eased);
      } catch {
        // ignore transient player/EQ error during ramp
      }
      if (i < steps) await sleep(tickMs);
    }
  }

  async function captureEqSnapshot(eqApi) {
    const active = eqApi.getActivePreset?.();
    const gains = {};
    for (const f of active?.filters || []) {
      gains[f.key] = f.gain ?? 0;
    }
    let enabled = false;
    try {
      const val = await eqApi.enabledValue?.getValue?.();
      enabled = Boolean(val ?? eqApi.enabledValue?.value);
    } catch {
      enabled = Boolean(eqApi.enabledValue?.value);
    }
    return { enabled, presetKey: active?.key || 'flat', gains };
  }

  function applyEqSweepStep(eqApi, snapshot, sweep, progress) {
    const p = Math.max(0, Math.min(1, progress));
    if (sweep === 'bass_cut') {
      for (const key of [EQ_BAND_KEYS.hz60, EQ_BAND_KEYS.hz150]) {
        const base = snapshot.gains[key] ?? 0;
        eqApi.setFilterGain(key, Number((base + (-12 - base) * p).toFixed(1)));
      }
    } else if (sweep === 'low_pass') {
      for (const key of [EQ_BAND_KEYS.hz15000, EQ_BAND_KEYS.hz2400]) {
        const base = snapshot.gains[key] ?? 0;
        eqApi.setFilterGain(key, Number((base + (-12 - base) * p).toFixed(1)));
      }
    } else if (sweep === 'high_pass') {
      for (const key of [EQ_BAND_KEYS.hz60, EQ_BAND_KEYS.hz150, EQ_BAND_KEYS.hz400]) {
        const base = snapshot.gains[key] ?? 0;
        eqApi.setFilterGain(key, Number((base + (-12 - base) * p).toFixed(1)));
      }
    }
  }

  function restoreEqSnapshot(eqApi, snapshot) {
    try {
      for (const [key, gain] of Object.entries(snapshot.gains || {})) {
        eqApi.setFilterGain(key, gain);
      }
      if (!snapshot.enabled) {
        eqApi.setEnabledState?.(false);
      }
    } catch {
      // ignore
    }
  }

  function buildEqBandTargets(eqBands) {
    const out = {};
    for (const [alias, key] of Object.entries(EQ_BAND_KEYS)) {
      if (typeof eqBands[alias] === 'number' && Number.isFinite(eqBands[alias])) {
        out[key] = Math.max(-12, Math.min(12, Number(eqBands[alias].toFixed(1))));
      }
    }
    return out;
  }

  // =========================================================
  // WebSocket Bridge Client with Auto-Reconnect + State Bus
  // =========================================================

  let ws = null;
  let reconnectDelay = 1000;
  let reconnectTimer = null;
  let menuItem = null;
  let connectionState = 'connecting'; // 'connected' | 'connecting' | 'disconnected'
  const stateListeners = new Set();

  function setConnectionState(nextState) {
    connectionState = nextState;
    updateMenuStatus(nextState);
    for (const listener of stateListeners) {
      try {
        listener(nextState, getBridgeConfig());
      } catch {
        // ignore UI listener errors
      }
    }
  }

  function updateMenuStatus(state) {
    if (!menuItem) return;
    const labels = {
      connected: 'Spotify MCP · Connected',
      connecting: 'Spotify MCP · Connecting…',
      disconnected: 'Spotify MCP · Offline',
    };
    const label = labels[state] || 'Spotify MCP';
    try {
      // Spotify.Menu.Item extends ContextMenuV2.Item whose reactive label property is `children`
      if ('children' in menuItem) {
        menuItem.children = label;
      } else if (typeof menuItem.setName === 'function') {
        menuItem.setName(label);
      }
      menuItem.setState?.(state === 'connected');
    } catch {
      // Ignore Menu API incompatibilities across Spotify versions
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(Math.round(reconnectDelay * 1.5), 3000);
  }

  function reconnectNow() {
    clearReconnectTimer();
    reconnectDelay = 1000;
    if (ws) {
      const prev = ws;
      ws = null;
      prev.onopen = null;
      prev.onmessage = null;
      prev.onclose = null;
      prev.onerror = null;
      try {
        prev.close();
      } catch {
        // ignore
      }
    }
    connect();
  }

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const { host, port, token } = getBridgeConfig();
    const url = token
      ? `ws://${host}:${port}/?token=${encodeURIComponent(token)}`
      : `ws://${host}:${port}/`;
    setConnectionState('connecting');

    let socket;
    try {
      socket = new WebSocket(url);
      ws = socket;
    } catch (err) {
      console.warn('[spicetify-mcp] WebSocket creation failed:', err);
      ws = null;
      setConnectionState('disconnected');
      scheduleReconnect();
      return;
    }

    socket.onopen = async () => {
      if (ws !== socket) return;
      reconnectDelay = 1000;
      setConnectionState('connected');
      console.log(`[spicetify-mcp] Connected to ws://${host}:${port}`);

      let user = null;
      try {
        const profile = await Spotify.Platform?.UserAPI?.getUser?.();
        if (profile) {
          user = { displayName: profile.displayName || null, username: profile.username || null };
        }
      } catch {
        // optional
      }

      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        const diag = Spotify.diagnostics || {};
        socket.send(
          safeStringify({
            type: 'hello',
            meta: {
              bridgeVersion: diag.bridgeVersion || BRIDGE_VERSION,
              runtimeMode: diag.runtimeMode || 'standalone',
              platformStrategy: diag.platformStrategy || 'unknown',
              graphqlStrategy: Spotify.GraphQL?.getStrategy?.() || 'unknown',
              spotifyVersion: diag.spotifyVersion || Spotify.Platform?.version || null,
              spicetifyPresent: Boolean(diag.spicetifyPresent),
              spicetifyVersion: diag.spicetifyVersion || null,
              user,
              availableHandlers: Object.keys(handlers),
            },
          })
        );
        if (Spotify.compatReport) {
          socket.send(
            safeStringify({
              type: 'compat_report',
              report: Spotify.compatReport,
            })
          );
        }
      }
    };

    socket.onmessage = async (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'welcome') {
        if (msg.graphqlHashes && typeof msg.graphqlHashes === 'object') {
          serverGraphqlHashes = msg.graphqlHashes;
        }
        if (msg.metadataKinds && typeof msg.metadataKinds === 'object') {
          serverMetadataKinds = msg.metadataKinds;
        }
        return;
      }

      if (msg.type === 'request' && msg.id != null) {
        const fn = handlers[msg.method];
        if (!fn) {
          socket.send(
            safeStringify({
              type: 'response',
              id: msg.id,
              error: `Unknown method: ${msg.method}`,
            })
          );
          return;
        }

        try {
          const reqParams = msg.params || {};
          if (reqParams._graphqlHashes && typeof reqParams._graphqlHashes === 'object') {
            serverGraphqlHashes = { ...serverGraphqlHashes, ...reqParams._graphqlHashes };
          }
          const result = await fn(reqParams);
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(safeStringify({ type: 'response', id: msg.id, result }));
          }
        } catch (err) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(
              safeStringify({
                type: 'response',
                id: msg.id,
                error: err instanceof Error ? err.message : String(err),
              })
            );
          }
        }
      }
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      setConnectionState('disconnected');
      scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose will transition state and schedule reconnect
    };
  }

  // =========================================================
  // Lightweight Settings Modal UI
  // =========================================================

  const STYLE_ID = 'spicetify-mcp-modal-styles';

  function ensureModalStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .smcp-root {
        display: flex;
        flex-direction: column;
        gap: 16px;
        color: var(--spice-text, #ffffff);
        font-family: var(--font-family, inherit);
        padding: 4px 2px 6px;
        min-width: 340px;
      }
      .smcp-status-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 10px 12px;
        border-radius: 10px;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(255, 255, 255, 0.09);
      }
      .smcp-status-left {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .smcp-dot {
        width: 9px;
        height: 9px;
        border-radius: 999px;
        flex-shrink: 0;
        transition: background-color 180ms ease, box-shadow 180ms ease;
      }
      .smcp-dot[data-state="connected"] {
        background: #1ed760;
        box-shadow: 0 0 0 3px rgba(30, 215, 96, 0.22);
      }
      .smcp-dot[data-state="connecting"] {
        background: #f59e0b;
        box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.22);
        animation: smcp-pulse 1.4s ease-in-out infinite;
      }
      .smcp-dot[data-state="disconnected"] {
        background: rgba(255, 255, 255, 0.42);
        box-shadow: none;
      }
      @keyframes smcp-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.45; }
      }
      @media (prefers-reduced-motion: reduce) {
        .smcp-dot[data-state="connecting"] { animation: none; }
        .smcp-btn, .smcp-input, .smcp-copy-btn { transition: none !important; }
      }
      .smcp-status-text {
        font-size: 13px;
        font-weight: 600;
        line-height: 1.3;
      }
      .smcp-grid {
        display: grid;
        grid-template-columns: 1.15fr 0.85fr;
        gap: 12px;
      }
      .smcp-field {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .smcp-label {
        font-size: 12px;
        font-weight: 600;
        color: var(--spice-subtext, rgba(255, 255, 255, 0.7));
        letter-spacing: 0.01em;
      }
      .smcp-input {
        width: 100%;
        box-sizing: border-box;
        height: 38px;
        padding: 0 12px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(0, 0, 0, 0.28);
        color: var(--spice-text, #ffffff);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 13px;
        outline: none;
        transition: border-color 150ms ease, background-color 150ms ease;
      }
      .smcp-input:focus-visible {
        border-color: var(--spice-button, #1ed760);
        background: rgba(0, 0, 0, 0.4);
      }
      .smcp-input[readonly] {
        color: var(--spice-subtext, rgba(255, 255, 255, 0.72));
        background: rgba(255, 255, 255, 0.04);
        cursor: default;
      }
      .smcp-input[aria-invalid="true"] {
        border-color: #f87171;
      }
      .smcp-endpoint-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 12px;
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.04);
        border: 1px solid rgba(255, 255, 255, 0.08);
      }
      .smcp-endpoint-code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px;
        color: var(--spice-subtext, rgba(255, 255, 255, 0.8));
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .smcp-error {
        font-size: 12px;
        color: #fca5a5;
        min-height: 16px;
        margin-top: -8px;
      }
      .smcp-hint {
        font-size: 11.5px;
        line-height: 1.45;
        color: var(--spice-subtext, rgba(255, 255, 255, 0.65));
        margin-top: -6px;
      }
      .smcp-hint code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        padding: 1px 5px;
        border-radius: 4px;
        background: rgba(255, 255, 255, 0.08);
        color: var(--spice-text, #ffffff);
      }
      .smcp-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding-top: 2px;
      }
      .smcp-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        height: 36px;
        padding: 0 16px;
        border-radius: 999px;
        border: 1px solid transparent;
        font-size: 13px;
        font-weight: 700;
        cursor: pointer;
        transition: transform 120ms ease, opacity 150ms ease, background-color 150ms ease, border-color 150ms ease;
      }
      .smcp-btn:active:not(:disabled) {
        transform: scale(0.97);
      }
      .smcp-btn:focus-visible {
        outline: 2px solid var(--spice-button, #1ed760);
        outline-offset: 2px;
      }
      .smcp-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .smcp-btn-primary {
        background: var(--spice-button, #1ed760);
        color: #000000;
      }
      .smcp-btn-primary:hover:not(:disabled) {
        filter: brightness(1.06);
      }
      .smcp-btn-ghost {
        background: transparent;
        color: var(--spice-subtext, rgba(255, 255, 255, 0.78));
        border-color: rgba(255, 255, 255, 0.14);
        height: 32px;
        padding: 0 12px;
        font-size: 12px;
        font-weight: 600;
      }
      .smcp-btn-ghost:hover:not(:disabled) {
        color: var(--spice-text, #ffffff);
        border-color: rgba(255, 255, 255, 0.3);
        background: rgba(255, 255, 255, 0.06);
      }
      .smcp-btn-text {
        background: transparent;
        color: var(--spice-subtext, rgba(255, 255, 255, 0.7));
        padding: 0 8px;
        font-weight: 600;
      }
      .smcp-btn-text:hover:not(:disabled) {
        color: var(--spice-text, #ffffff);
      }
      .smcp-vo-pill {
        position: fixed;
        right: 20px;
        bottom: 102px;
        z-index: 99999;
        display: inline-flex;
        align-items: center;
        gap: 10px;
        max-width: 340px;
        padding: 8px 10px 8px 14px;
        border-radius: 999px;
        background: rgba(18, 18, 20, 0.92);
        border: 1px solid rgba(255, 255, 255, 0.16);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
        backdrop-filter: blur(12px);
        color: #ffffff;
        font-family: var(--font-family, inherit);
        font-size: 12.5px;
      }
      .smcp-vo-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: #1ed760;
        box-shadow: 0 0 0 3px rgba(30, 215, 96, 0.25);
        flex-shrink: 0;
        animation: smcp-pulse 1.2s ease-in-out infinite;
      }
      .smcp-vo-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: 600;
        color: rgba(255, 255, 255, 0.92);
      }
      .smcp-vo-stop {
        flex-shrink: 0;
        height: 26px;
        padding: 0 12px;
        border-radius: 999px;
        border: none;
        background: #ef4444;
        color: #ffffff;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        transition: filter 120ms ease, transform 120ms ease;
      }
      .smcp-vo-stop:hover {
        filter: brightness(1.1);
      }
      .smcp-vo-stop:active {
        transform: scale(0.95);
      }
    `;
    document.head.appendChild(style);
  }

  async function copyText(text) {
    try {
      if (Spotify.Platform?.ClipboardAPI?.copy) {
        await Spotify.Platform.ClipboardAPI.copy(text);
        return true;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  // =========================================================
  // Zero-Dependency Pure-DOM Modal + Standalone Topbar Trigger
  // =========================================================

  let nativeModalOverlay = null;
  let standaloneTriggerBtn = null;

  function ensureNativeUiStyles() {
    ensureModalStyles();
    if (document.getElementById('smcp-native-ui-styles')) return;
    const style = document.createElement('style');
    style.id = 'smcp-native-ui-styles';
    style.textContent = `
      .smcp-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483644;
        background: rgba(0, 0, 0, 0.66);
        backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .smcp-modal-card {
        width: min(440px, 94vw);
        background: #181818;
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 14px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
        padding: 18px 20px 20px;
        font-family: var(--font-family, system-ui, -apple-system, sans-serif);
      }
      .smcp-modal-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-bottom: 14px;
      }
      .smcp-modal-title-wrap {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .smcp-modal-title {
        font-size: 16px;
        font-weight: 700;
        margin: 0;
      }
      .smcp-runtime-pill {
        font-size: 10.5px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(30, 215, 96, 0.14);
        color: #1ed760;
        border: 1px solid rgba(30, 215, 96, 0.28);
      }
      .smcp-modal-close {
        width: 30px;
        height: 30px;
        border-radius: 999px;
        border: none;
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.85);
        font-size: 17px;
        line-height: 1;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .smcp-modal-close:hover {
        background: rgba(255, 255, 255, 0.16);
      }
      .smcp-topbar-btn {
        position: relative;
        width: 32px;
        height: 32px;
        border-radius: 999px;
        border: none;
        background: rgba(0, 0, 0, 0.54);
        color: rgba(255, 255, 255, 0.85);
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        margin-inline: 4px;
        transition: background-color 140ms ease, transform 140ms ease, color 140ms ease;
        -webkit-app-region: no-drag;
      }
      .smcp-topbar-btn:hover {
        background: rgba(255, 255, 255, 0.14);
        color: #ffffff;
        transform: scale(1.04);
      }
      .smcp-topbar-dot {
        position: absolute;
        right: 3px;
        bottom: 3px;
        width: 7px;
        height: 7px;
        border-radius: 999px;
        border: 1.5px solid #121212;
        background: #9ca3af;
      }
      .smcp-topbar-dot[data-state="connected"] { background: #1ed760; }
      .smcp-topbar-dot[data-state="connecting"] { background: #f59e0b; }
      .smcp-topbar-dot[data-state="disconnected"] { background: #9ca3af; }
    `;
    document.head.appendChild(style);
  }

  function closeNativeModal() {
    if (nativeModalOverlay) {
      try {
        nativeModalOverlay.remove();
      } catch {
        // ignore
      }
      nativeModalOverlay = null;
    }
  }

  function openSettingsModal() {
    ensureNativeUiStyles();
    closeNativeModal();

    const cfg = getBridgeConfig();
    const diag = Spotify.diagnostics || {};
    const root = document.createElement('div');
    root.className = 'smcp-root';

    root.innerHTML = `
      <div class="smcp-status-bar">
        <div class="smcp-status-left">
          <span class="smcp-dot" data-role="dot" data-state="${connectionState}"></span>
          <span class="smcp-status-text" data-role="status" aria-live="polite"></span>
        </div>
        <button type="button" class="smcp-btn smcp-btn-ghost" data-role="reconnect">Reconnect</button>
      </div>

      <div class="smcp-grid">
        <div class="smcp-field">
          <label class="smcp-label" for="smcp-host-input">Connect IP</label>
          <input id="smcp-host-input" class="smcp-input" type="text" value="${cfg.host}" readonly />
        </div>
        <div class="smcp-field">
          <label class="smcp-label" for="smcp-port-input">Port</label>
          <input id="smcp-port-input" class="smcp-input" type="number" min="1024" max="65535" step="1" value="${cfg.port}" />
        </div>
      </div>

      <div class="smcp-error" data-role="error" aria-live="polite"></div>

      <div class="smcp-endpoint-row">
        <span class="smcp-endpoint-code" data-role="endpoint">ws://${cfg.host}:${cfg.port}</span>
        <button type="button" class="smcp-btn smcp-btn-ghost" data-role="copy">Copy</button>
      </div>

      <div class="smcp-hint" data-role="hint" style="display: none;"></div>

      <div class="smcp-actions">
        <button type="button" class="smcp-btn smcp-btn-text" data-role="reset">Reset (${DEFAULT_PORT})</button>
        <button type="button" class="smcp-btn smcp-btn-primary" data-role="save">Save &amp; Reconnect</button>
      </div>
    `;

    const dotEl = root.querySelector('[data-role="dot"]');
    const statusEl = root.querySelector('[data-role="status"]');
    const portInput = root.querySelector('#smcp-port-input');
    const errorEl = root.querySelector('[data-role="error"]');
    const endpointEl = root.querySelector('[data-role="endpoint"]');
    const hintEl = root.querySelector('[data-role="hint"]');
    const copyBtn = root.querySelector('[data-role="copy"]');
    const reconnectBtn = root.querySelector('[data-role="reconnect"]');
    const resetBtn = root.querySelector('[data-role="reset"]');
    const saveBtn = root.querySelector('[data-role="save"]');

    const statusCopy = {
      connected: 'Connected to MCP Bridge',
      connecting: 'Connecting to MCP Bridge…',
      disconnected: 'Offline — waiting for MCP Server',
    };

    function parsePortInput() {
      const raw = portInput.value.trim();
      if (!/^\d+$/.test(raw)) return null;
      const num = Number(raw);
      return isValidPort(num) ? num : null;
    }

    function syncForm() {
      const current = getBridgeConfig();
      const parsed = parsePortInput();
      const valid = parsed !== null;
      const dirty = valid && parsed !== current.port;

      portInput.setAttribute('aria-invalid', valid ? 'false' : 'true');
      errorEl.textContent = valid ? '' : 'Enter a port between 1024 and 65535.';
      saveBtn.disabled = !dirty;
      resetBtn.style.visibility = current.port !== DEFAULT_PORT || (valid && parsed !== DEFAULT_PORT) ? 'visible' : 'hidden';

      const displayPort = valid ? parsed : current.port;
      endpointEl.textContent = `ws://${current.host}:${displayPort}`;

      if (displayPort !== DEFAULT_PORT) {
        hintEl.style.display = 'block';
        hintEl.innerHTML = `Sync server port with <code>SPICETIFY_MCP_PORT=${displayPort}</code> or <code>node cli.mjs set-port ${displayPort}</code>.`;
      } else {
        hintEl.style.display = 'none';
      }
    }

    function onStateChange(state) {
      if (!root.isConnected) {
        stateListeners.delete(onStateChange);
        return;
      }
      dotEl.dataset.state = state;
      statusEl.textContent = statusCopy[state] || state;
    }

    stateListeners.add(onStateChange);
    dotEl.dataset.state = connectionState;
    statusEl.textContent = statusCopy[connectionState] || connectionState;
    syncForm();

    portInput.addEventListener('input', syncForm);
    portInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !saveBtn.disabled) {
        saveBtn.click();
      }
    });

    reconnectBtn.addEventListener('click', () => {
      reconnectNow();
    });

    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(endpointEl.textContent);
      copyBtn.textContent = ok ? 'Copied' : 'Failed';
      setTimeout(() => {
        if (root.isConnected) copyBtn.textContent = 'Copy';
      }, 1400);
    });

    resetBtn.addEventListener('click', () => {
      portInput.value = String(DEFAULT_PORT);
      setCustomPort(DEFAULT_PORT);
      syncForm();
      reconnectNow();
      Spotify.showNotification(`Spotify MCP: Port reset to ${DEFAULT_PORT}`);
    });

    saveBtn.addEventListener('click', () => {
      const parsed = parsePortInput();
      if (parsed === null) return;
      setCustomPort(parsed);
      syncForm();
      reconnectNow();
      Spotify.showNotification(`Spotify MCP: Connecting to ${DEFAULT_HOST}:${parsed}`);
    });

    const backdrop = document.createElement('div');
    backdrop.className = 'smcp-modal-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'Spotify MCP');

    const card = document.createElement('div');
    card.className = 'smcp-modal-card';

    const header = document.createElement('div');
    header.className = 'smcp-modal-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'smcp-modal-title-wrap';
    const modeLabel = diag.runtimeMode === 'standalone' ? 'Standalone' : 'Coexist';
    const stratLabel = diag.platformStrategy || 'native';
    titleWrap.innerHTML =
      `<h2 class="smcp-modal-title">Spotify MCP</h2>` +
      `<span class="smcp-runtime-pill">${modeLabel} · ${stratLabel}</span>`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'smcp-modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeNativeModal);

    header.appendChild(titleWrap);
    header.appendChild(closeBtn);
    card.appendChild(header);
    card.appendChild(root);
    backdrop.appendChild(card);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeNativeModal();
    });

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        document.removeEventListener('keydown', onKeyDown);
        closeNativeModal();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    nativeModalOverlay = backdrop;
    document.body.appendChild(backdrop);
  }

  function updateStandaloneTrigger(state) {
    if (!standaloneTriggerBtn) return;
    const dot = standaloneTriggerBtn.querySelector('.smcp-topbar-dot');
    if (dot) dot.dataset.state = state;
    const titles = {
      connected: 'Spotify MCP · Connected (click or Ctrl+Shift+M)',
      connecting: 'Spotify MCP · Connecting… (click or Ctrl+Shift+M)',
      disconnected: 'Spotify MCP · Offline (click or Ctrl+Shift+M)',
    };
    standaloneTriggerBtn.title = titles[state] || 'Spotify MCP';
  }

  function mountStandaloneTrigger() {
    ensureNativeUiStyles();
    if (standaloneTriggerBtn && standaloneTriggerBtn.isConnected) return true;
    const anchor =
      document.querySelector('[data-testid="user-widget-link"]') ||
      document.querySelector('button[data-testid="whats-new-feed-button"]');
    const parent = anchor?.parentElement;
    if (!parent) return false;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'smcp-topbar-btn';
    btn.setAttribute('aria-label', 'Spotify MCP Status');
    btn.innerHTML = `${MCP_ICON_SVG}<span class="smcp-topbar-dot" data-state="${connectionState}"></span>`;
    btn.addEventListener('click', () => openSettingsModal());
    parent.insertBefore(btn, anchor);
    standaloneTriggerBtn = btn;
    updateStandaloneTrigger(connectionState);
    stateListeners.add(updateStandaloneTrigger);
    return true;
  }

  // Register Profile Menu item when coexisting with Spicetify; otherwise mount unobtrusive topbar button
  let registeredSpicetifyMenu = false;
  try {
    if (window.Spicetify?.Menu?.Item) {
      menuItem = new window.Spicetify.Menu.Item(
        'Spotify MCP · Connecting…',
        false,
        () => openSettingsModal(),
        MCP_ICON_SVG
      );
      menuItem.register();
      registeredSpicetifyMenu = true;
    }
  } catch {
    // non-fatal if Menu API is absent
  }

  if (!registeredSpicetifyMenu) {
    let attempts = 0;
    const tryMount = () => {
      if (mountStandaloneTrigger() || attempts++ > 30) return;
      setTimeout(tryMount, 500);
    };
    tryMount();
  }

  // Universal keyboard shortcut Ctrl+Shift+M opens the Spotify MCP modal in both standalone & coexist modes
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === 'M' || e.key === 'm')) {
      e.preventDefault();
      if (nativeModalOverlay) closeNativeModal();
      else openSettingsModal();
    }
  });

  initListeningHistoryRecorder();
  connect();
})();
