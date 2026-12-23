import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_DIR, loadOrCreateConfig } from './config.mjs';

export const MAX_VOICEOVER_AUDIO_BYTES = 5 * 1024 * 1024; // 5 MB raw (~6.7 MB base64, under 8 MB bridge cap)
export const DEFAULT_TTS_TIMEOUT_MS = 60000;
export const VOICEOVER_CACHE_DIR = path.join(CONFIG_DIR, 'voiceover-cache');

const EXT_TO_MIME = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
};

const FORMAT_TO_MIME = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  pcm: 'audio/pcm',
};

export function resolveSpeechEndpoint(baseUrl) {
  if (!baseUrl || typeof baseUrl !== 'string') return null;
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (/\/audio\/speech$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/audio/speech`;
  return `${trimmed}/v1/audio/speech`;
}

export function resolveTtsConfig(overrides = {}, savedTts = null) {
  let fileTts = savedTts;
  if (!fileTts) {
    try {
      fileTts = loadOrCreateConfig().tts || {};
    } catch {
      fileTts = {};
    }
  }

  const baseUrl =
    overrides.ttsBaseUrl ||
    overrides.baseUrl ||
    process.env.SPICETIFY_MCP_TTS_URL ||
    process.env.SPICETIFY_MCP_TTS_BASE_URL ||
    fileTts.baseUrl ||
    null;

  const apiKey =
    overrides.ttsApiKey ||
    overrides.apiKey ||
    process.env.SPICETIFY_MCP_TTS_API_KEY ||
    fileTts.apiKey ||
    null;

  const model =
    overrides.ttsModel ||
    overrides.model ||
    process.env.SPICETIFY_MCP_TTS_MODEL ||
    fileTts.model ||
    'tts-1';

  const voice =
    overrides.ttsVoice ||
    overrides.voice ||
    process.env.SPICETIFY_MCP_TTS_VOICE ||
    fileTts.voice ||
    'default';

  const format =
    overrides.ttsFormat ||
    overrides.format ||
    process.env.SPICETIFY_MCP_TTS_FORMAT ||
    fileTts.format ||
    'mp3';

  const rawSpeed =
    overrides.ttsSpeed ??
    overrides.speed ??
    (process.env.SPICETIFY_MCP_TTS_SPEED ? Number(process.env.SPICETIFY_MCP_TTS_SPEED) : undefined) ??
    fileTts.speed ??
    1.0;
  const speed = Number.isFinite(Number(rawSpeed)) ? Math.max(0.25, Math.min(4.0, Number(rawSpeed))) : 1.0;

  const rawTimeout =
    overrides.ttsTimeoutMs ??
    overrides.timeoutMs ??
    (process.env.SPICETIFY_MCP_TTS_TIMEOUT_MS ? Number(process.env.SPICETIFY_MCP_TTS_TIMEOUT_MS) : undefined) ??
    fileTts.timeoutMs ??
    DEFAULT_TTS_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(Number(rawTimeout))
    ? Math.max(3000, Math.min(180000, Math.round(Number(rawTimeout))))
    : DEFAULT_TTS_TIMEOUT_MS;

  const instructions = overrides.ttsInstructions || overrides.instructions || fileTts.instructions || undefined;

  return {
    baseUrl,
    endpoint: resolveSpeechEndpoint(baseUrl),
    apiKey,
    hasApiKey: Boolean(apiKey),
    model,
    voice,
    format,
    speed,
    timeoutMs,
    ...(instructions ? { instructions } : {}),
  };
}

export function maskTtsConfigForDisplay(cfg) {
  return {
    configured: Boolean(cfg.endpoint),
    baseUrl: cfg.baseUrl || null,
    endpoint: cfg.endpoint || null,
    hasApiKey: Boolean(cfg.apiKey),
    model: cfg.model,
    voice: cfg.voice,
    format: cfg.format,
    speed: cfg.speed,
    timeoutMs: cfg.timeoutMs,
  };
}

export async function loadLocalAudioFile(audioPath) {
  if (!audioPath || typeof audioPath !== 'string') {
    throw new Error('audioPath must be a non-empty file path.');
  }
  const resolved = path.resolve(audioPath);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new Error(`Audio file not found: ${resolved}`);
  }
  if (stat.size === 0) {
    throw new Error(`Audio file is empty: ${resolved}`);
  }
  if (stat.size > MAX_VOICEOVER_AUDIO_BYTES) {
    throw new Error(
      `Audio file exceeds ${Math.round(MAX_VOICEOVER_AUDIO_BYTES / (1024 * 1024))} MB limit (${(stat.size / (1024 * 1024)).toFixed(2)} MB): ${resolved}`
    );
  }
  const buf = await fs.readFile(resolved);
  const ext = path.extname(resolved).toLowerCase();
  return {
    source: 'local_file',
    audioPath: resolved,
    audioBase64: buf.toString('base64'),
    mimeType: EXT_TO_MIME[ext] || 'audio/mpeg',
    bytes: buf.length,
  };
}

export async function synthesizeTtsAudio(text, options = {}, fetchImpl = fetch) {
  if (!text || !String(text).trim()) {
    throw new Error('text is required for TTS synthesis.');
  }
  const cfg = resolveTtsConfig(options, options.savedTts);
  if (!cfg.endpoint) {
    throw new Error(
      'No TTS endpoint is configured. Configure any OpenAI-compatible /v1/audio/speech server via ' +
        '`node cli.mjs set-tts --url http://127.0.0.1:8880 --voice default` or env `SPICETIFY_MCP_TTS_URL`, ' +
        'pass `ttsBaseUrl` directly, pass a pre-generated `audioPath`/`audioBase64`, or set `useSpeechSynthesis: true` for browser fallback.'
    );
  }

  const headers = {
    'content-type': 'application/json',
    accept: FORMAT_TO_MIME[cfg.format] || 'audio/mpeg, audio/wav, */*',
  };
  if (cfg.apiKey) {
    headers.authorization = `Bearer ${cfg.apiKey}`;
  }

  const body = {
    model: cfg.model,
    input: String(text),
    voice: cfg.voice,
    response_format: cfg.format,
    speed: cfg.speed,
    ...(cfg.instructions ? { instructions: cfg.instructions } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const t0 = Date.now();

  try {
    const res = await fetchImpl(cfg.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      let errBody = '';
      try {
        errBody = (await res.text()).slice(0, 400);
      } catch {
        // ignore
      }
      throw new Error(
        `TTS endpoint ${cfg.endpoint} returned HTTP ${res.status}${errBody ? `: ${errBody}` : ''}`
      );
    }

    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.length === 0) {
      throw new Error(`TTS endpoint ${cfg.endpoint} returned empty audio.`);
    }
    if (buf.length > MAX_VOICEOVER_AUDIO_BYTES) {
      throw new Error(
        `Synthesized audio exceeds ${Math.round(MAX_VOICEOVER_AUDIO_BYTES / (1024 * 1024))} MB limit (${(buf.length / (1024 * 1024)).toFixed(2)} MB).`
      );
    }

    const contentType = res.headers.get('content-type') || FORMAT_TO_MIME[cfg.format] || 'audio/mpeg';
    const headerDurSec = Number(res.headers.get('x-tts-dur-sec'));
    return {
      source: 'tts_http',
      endpoint: cfg.endpoint,
      model: cfg.model,
      voice: cfg.voice,
      format: cfg.format,
      speed: cfg.speed,
      mimeType: contentType.split(';')[0].trim(),
      bytes: buf.length,
      latencyMs: Date.now() - t0,
      ...(Number.isFinite(headerDurSec) && headerDurSec > 0 ? { reportedDurationMs: Math.round(headerDurSec * 1000) } : {}),
      audioBase64: buf.toString('base64'),
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`TTS synthesis timed out after ${cfg.timeoutMs}ms (${cfg.endpoint}).`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveVoiceoverAudio(params = {}, fetchImpl = fetch) {
  if (params.audioBase64) {
    const rawStr = String(params.audioBase64);
    const cleaned = rawStr.includes(',') && rawStr.trim().startsWith('data:') ? rawStr.split(',', 2)[1] : rawStr.trim();
    const bytes = Buffer.byteLength(cleaned, 'base64');
    if (bytes === 0) throw new Error('audioBase64 is empty.');
    if (bytes > MAX_VOICEOVER_AUDIO_BYTES) {
      throw new Error(`audioBase64 exceeds ${Math.round(MAX_VOICEOVER_AUDIO_BYTES / (1024 * 1024))} MB limit.`);
    }
    return {
      source: 'inline_base64',
      audioBase64: cleaned,
      bytes,
    };
  }

  if (params.audioPath) {
    return await loadLocalAudioFile(params.audioPath);
  }

  if (params.useSpeechSynthesis) {
    if (!params.text || !String(params.text).trim()) {
      throw new Error('text is required when useSpeechSynthesis=true.');
    }
    return {
      source: 'speech_synthesis',
      audioBase64: null,
      bytes: 0,
    };
  }

  if (params.text) {
    return await synthesizeTtsAudio(params.text, params, fetchImpl);
  }

  throw new Error('Provide one of: text (synthesized via configured TTS endpoint), audioPath, audioBase64, or text + useSpeechSynthesis=true.');
}

const MIME_TO_EXT = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.ogg',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/webm': '.webm',
};

export async function saveVoiceoverToFile(resolved, savePath = null) {
  if (!resolved?.audioBase64) {
    throw new Error('No synthesized/decoded audio payload available to save.');
  }
  const buf = Buffer.from(resolved.audioBase64, 'base64');
  const ext =
    MIME_TO_EXT[String(resolved.mimeType || '').toLowerCase()] ||
    (resolved.format ? `.${String(resolved.format).replace(/^\./, '')}` : '.mp3');

  let outPath;
  if (savePath && typeof savePath === 'string' && savePath.trim()) {
    outPath = path.resolve(savePath.trim());
    await fs.mkdir(path.dirname(outPath), { recursive: true });
  } else {
    await fs.mkdir(VOICEOVER_CACHE_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = crypto.randomBytes(3).toString('hex');
    outPath = path.join(VOICEOVER_CACHE_DIR, `vo-${stamp}-${rand}${ext}`);
    // Prune oldest cached previews beyond 30 files (best-effort)
    try {
      const entries = (await fs.readdir(VOICEOVER_CACHE_DIR))
        .filter((f) => f.startsWith('vo-'))
        .sort();
      if (entries.length >= 30) {
        const toDelete = entries.slice(0, entries.length - 29);
        await Promise.all(toDelete.map((f) => fs.unlink(path.join(VOICEOVER_CACHE_DIR, f)).catch(() => {})));
      }
    } catch {
      // ignore pruning errors
    }
  }

  await fs.writeFile(outPath, buf);
  return { audioPath: outPath, bytes: buf.length };
}
