import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  loadLocalAudioFile,
  resolveSpeechEndpoint,
  resolveTtsConfig,
  resolveVoiceoverAudio,
  synthesizeTtsAudio,
} from '../server/tts-client.mjs';

test('resolveSpeechEndpoint normalizes OpenAI-compatible base URLs', () => {
  assert.equal(resolveSpeechEndpoint('http://127.0.0.1:8880'), 'http://127.0.0.1:8880/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint('http://127.0.0.1:8880/'), 'http://127.0.0.1:8880/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint('https://api.openai.com/v1/audio/speech'), 'https://api.openai.com/v1/audio/speech');
  assert.equal(resolveSpeechEndpoint(''), null);
  assert.equal(resolveSpeechEndpoint(null), null);
});

test('synthesizeTtsAudio posts OpenAI-compatible payload and returns base64 audio', async () => {
  const fakeMp3 = Buffer.from('ID3fake-mp3-audio-bytes-1234567890');
  let received = null;

  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || null,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };
    if (received.body.input === '__FAIL__') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('backend boom');
      return;
    }
    res.writeHead(200, { 'content-type': 'audio/mpeg' });
    res.end(fakeMp3);
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();

  try {
    const out = await synthesizeTtsAudio('Welcome to the late-night session.', {
      ttsBaseUrl: `http://127.0.0.1:${port}`,
      ttsApiKey: 'sk-test-key',
      ttsModel: 'qwen3-tts-4bit',
      ttsVoice: 'dj-host',
      ttsFormat: 'mp3',
      ttsSpeed: 1.05,
      ttsInstructions: 'Warm late-night radio host',
      savedTts: {},
    });

    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/v1/audio/speech');
    assert.equal(received.auth, 'Bearer sk-test-key');
    assert.equal(received.body.model, 'qwen3-tts-4bit');
    assert.equal(received.body.voice, 'dj-host');
    assert.equal(received.body.input, 'Welcome to the late-night session.');
    assert.equal(received.body.response_format, 'mp3');
    assert.equal(received.body.speed, 1.05);
    assert.equal(received.body.instructions, 'Warm late-night radio host');

    assert.equal(out.source, 'tts_http');
    assert.equal(out.mimeType, 'audio/mpeg');
    assert.equal(out.bytes, fakeMp3.length);
    assert.deepEqual(Buffer.from(out.audioBase64, 'base64'), fakeMp3);

    await assert.rejects(
      () =>
        synthesizeTtsAudio('__FAIL__', {
          ttsBaseUrl: `http://127.0.0.1:${port}`,
          savedTts: {},
        }),
      /HTTP 500: backend boom/
    );
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('resolveVoiceoverAudio handles local audioPath, inline base64, speechSynthesis, and unconfigured errors', async () => {
  const tmpFile = path.join(os.tmpdir(), `spicetify-mcp-vo-test-${Date.now()}.mp3`);
  const payload = Buffer.from('ID3local-file-voiceover');
  await fs.writeFile(tmpFile, payload);

  try {
    const fromFile = await loadLocalAudioFile(tmpFile);
    assert.equal(fromFile.source, 'local_file');
    assert.equal(fromFile.mimeType, 'audio/mpeg');
    assert.deepEqual(Buffer.from(fromFile.audioBase64, 'base64'), payload);

    const fromB64 = await resolveVoiceoverAudio({
      audioBase64: `data:audio/mpeg;base64,${payload.toString('base64')}`,
    });
    assert.equal(fromB64.source, 'inline_base64');
    assert.equal(fromB64.bytes, payload.length);

    const fromSpeech = await resolveVoiceoverAudio({
      text: 'Hello',
      useSpeechSynthesis: true,
    });
    assert.equal(fromSpeech.source, 'speech_synthesis');
    assert.equal(fromSpeech.audioBase64, null);

    // Ensure resolveTtsConfig clamps speed & timeout cleanly
    const clamped = resolveTtsConfig({ ttsSpeed: 99, ttsTimeoutMs: 100 }, {});
    assert.equal(clamped.speed, 4.0);
    assert.equal(clamped.timeoutMs, 3000);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
});
