import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 29487;
export const DEFAULT_HOST = '127.0.0.1';
export const CONFIG_DIR = path.join(os.homedir(), '.spicetify-mcp');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
export const BACKUPS_DIR = path.join(CONFIG_DIR, 'backups');
export const PATCH_STATE_FILE = path.join(CONFIG_DIR, 'patch-state.json');
export const COMPAT_CACHE_FILE = path.join(CONFIG_DIR, 'compat-cache.json');

export function loadOrCreateConfig() {
  let saved = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch {
    saved = {};
  }

  let dirty = false;
  if (!saved.token || typeof saved.token !== 'string' || saved.token.length < 16) {
    saved.token = crypto.randomBytes(24).toString('hex');
    dirty = true;
  }
  if (!saved.port || typeof saved.port !== 'number') {
    saved.port = DEFAULT_PORT;
    dirty = true;
  }

  if (dirty) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 });
  }

  const port = Number(process.env.SPICETIFY_MCP_PORT) || saved.port || DEFAULT_PORT;
  const token = process.env.SPICETIFY_MCP_TOKEN || saved.token;
  const tts = saved.tts && typeof saved.tts === 'object' ? saved.tts : {};

  return {
    host: DEFAULT_HOST,
    port,
    token,
    tts,
    configFile: CONFIG_FILE,
  };
}

function readRawConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch {
    // ignore
  }
  return {};
}

export function savePort(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    throw new Error('Port must be an integer between 1024 and 65535');
  }
  const current = loadOrCreateConfig();
  const raw = readRawConfig();
  const next = { ...raw, token: current.token, port: num };
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return { ...current, port: num };
}

export function saveTtsConfig(patch = {}) {
  const current = loadOrCreateConfig();
  const raw = readRawConfig();
  const nextTts = { ...(raw.tts && typeof raw.tts === 'object' ? raw.tts : {}) };

  if (patch.clear) {
    delete raw.tts;
  } else {
    for (const key of ['baseUrl', 'apiKey', 'model', 'voice', 'format', 'instructions']) {
      if (patch[key] !== undefined) {
        if (patch[key] === '' || patch[key] === null) delete nextTts[key];
        else nextTts[key] = String(patch[key]);
      }
    }
    if (patch.speed !== undefined) {
      const s = Number(patch.speed);
      if (!Number.isFinite(s) || s < 0.25 || s > 4.0) {
        throw new Error('TTS speed must be a number between 0.25 and 4.0');
      }
      nextTts.speed = s;
    }
    if (patch.timeoutMs !== undefined) {
      const t = Number(patch.timeoutMs);
      if (!Number.isFinite(t) || t < 3000 || t > 180000) {
        throw new Error('TTS timeoutMs must be between 3000 and 180000');
      }
      nextTts.timeoutMs = Math.round(t);
    }
    raw.tts = nextTts;
  }

  const next = { ...raw, token: current.token, port: current.port };
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return { ...current, tts: raw.tts || {} };
}

export function detectSpotifyAppsDir() {
  if (process.env.SPOTIFY_APPS_DIR && fs.existsSync(process.env.SPOTIFY_APPS_DIR)) {
    return process.env.SPOTIFY_APPS_DIR;
  }
  if (process.env.SPOTIFY_XPUI_DIR) {
    const parent = path.dirname(process.env.SPOTIFY_XPUI_DIR);
    if (fs.existsSync(parent)) return parent;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Spotify', 'Apps'));
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Spotify', 'Apps'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Spotify.app/Contents/Resources/Apps');
    candidates.push(path.join(os.homedir(), 'Applications', 'Spotify.app', 'Contents', 'Resources', 'Apps'));
  } else {
    candidates.push('/usr/share/spotify/Apps');
    candidates.push('/opt/spotify/Apps');
    candidates.push(path.join(os.homedir(), '.local', 'share', 'spotify', 'Apps'));
    candidates.push(
      '/var/lib/flatpak/app/com.spotify.Client/x86_64/stable/active/files/extra/share/spotify/Apps'
    );
    candidates.push('/snap/spotify/current/usr/share/spotify/Apps');
  }

  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

export function detectSpotifyXpuiDir() {
  if (process.env.SPOTIFY_XPUI_DIR && fs.existsSync(process.env.SPOTIFY_XPUI_DIR)) {
    return process.env.SPOTIFY_XPUI_DIR;
  }
  const appsDir = detectSpotifyAppsDir();
  if (appsDir) {
    const xpuiDir = path.join(appsDir, 'xpui');
    if (fs.existsSync(xpuiDir)) return xpuiDir;
  }
  return null;
}

export function detectSpicetifyExtensionsDir() {
  if (process.env.SPICETIFY_EXTENSIONS_DIR) {
    return process.env.SPICETIFY_EXTENSIONS_DIR;
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'spicetify', 'Extensions');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'spicetify', 'Extensions');
}
