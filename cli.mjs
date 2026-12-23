#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpicetifyBridge } from './server/bridge.mjs';
import {
  detectSpicetifyExtensionsDir,
  detectSpotifyXpuiDir,
  loadOrCreateConfig,
  savePort,
  saveTtsConfig,
} from './server/config.mjs';
import { loadSearchGraphQLHashes } from './server/hash-loader.mjs';
import { HISTORY_FILE, loadHistoryStore } from './server/history-store.mjs';
import { loadMixHistoryStore, MIX_HISTORY_FILE } from './server/mix-history-store.mjs';
import { maskTtsConfigForDisplay, resolveTtsConfig } from './server/tts-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_NAME = 'spicetify-mcp.js';
const EXT_SRC = path.join(__dirname, 'extension', EXT_NAME);
const SERVER_ENTRY = path.join(__dirname, 'server', 'index.mjs');

function runSpicetify(args) {
  execFileSync('spicetify', args, { stdio: 'inherit' });
}

function printMcpConfig() {
  const snippet = {
    mcpServers: {
      spotify: {
        command: 'node',
        args: [SERVER_ENTRY],
      },
    },
  };
  console.log('\nAdd this to your MCP client config (Antigravity / Cursor / Claude Desktop):\n');
  console.log(JSON.stringify(snippet, null, 2));
}

function install(flags) {
  const config = loadOrCreateConfig();
  const extDir = detectSpicetifyExtensionsDir();
  fs.mkdirSync(extDir, { recursive: true });

  const template = fs.readFileSync(EXT_SRC, 'utf8');
  const rendered = template
    .replaceAll('__SPICETIFY_MCP_PORT__', String(config.port))
    .replaceAll('__SPICETIFY_MCP_TOKEN__', config.token);

  const dest = path.join(extDir, EXT_NAME);
  fs.writeFileSync(dest, rendered, 'utf8');
  console.log(`[spotify-mcp] Wrote extension to: ${dest}`);
  console.log(`[spotify-mcp] Local bridge config: ${config.configFile} (ws://${config.host}:${config.port})`);

  if (!flags.has('--no-apply')) {
    console.log('[spotify-mcp] Registering extension with Spicetify...');
    runSpicetify(['config', 'extensions', EXT_NAME]);
    console.log('[spotify-mcp] Applying Spicetify...');
    runSpicetify(['apply']);
  }

  printMcpConfig();
}

function uninstall(flags) {
  const extDir = detectSpicetifyExtensionsDir();
  const dest = path.join(extDir, EXT_NAME);

  if (!flags.has('--no-apply')) {
    try {
      runSpicetify(['config', 'extensions', `${EXT_NAME}-`]);
      runSpicetify(['apply']);
    } catch (err) {
      console.warn('[spotify-mcp] Warning running spicetify uninstall:', err.message);
    }
  }

  if (fs.existsSync(dest)) {
    fs.unlinkSync(dest);
    console.log(`[spotify-mcp] Removed ${dest}`);
  } else {
    console.log(`[spotify-mcp] Extension not found at ${dest}`);
  }
}

async function doctor() {
  const config = loadOrCreateConfig();
  const extDir = detectSpicetifyExtensionsDir();
  const extPath = path.join(extDir, EXT_NAME);
  const xpuiDir = detectSpotifyXpuiDir();
  const hashes = loadSearchGraphQLHashes(xpuiDir);

  console.log('=== Spotify MCP Doctor ===');
  console.log(`Node.js          : ${process.version}`);
  console.log(`Config file      : ${config.configFile}`);
  const histStore = loadHistoryStore(HISTORY_FILE);
  console.log(`History backup   : ${HISTORY_FILE} (${histStore.events.length} events)`);
  const mixStore = loadMixHistoryStore(MIX_HISTORY_FILE);
  const activeMixes = mixStore.mixes.filter((m) => m.status === 'in_progress').length;
  console.log(`Mix history      : ${MIX_HISTORY_FILE} (${mixStore.mixes.length} mixes, ${activeMixes} active)`);
  console.log(`Bridge endpoint  : ws://${config.host}:${config.port}`);
  console.log(`Spotify XPUI dir : ${xpuiDir || 'NOT FOUND'}`);
  console.log(`Search GQL hashes: ${Object.keys(hashes).length} (${Object.keys(hashes).join(', ') || 'none'})`);
  const ttsCfg = maskTtsConfigForDisplay(resolveTtsConfig({}, config.tts));
  console.log(
    `TTS Endpoint     : ${ttsCfg.configured ? `${ttsCfg.endpoint} (model=${ttsCfg.model}, voice=${ttsCfg.voice}, format=${ttsCfg.format}${ttsCfg.hasApiKey ? ', apiKey=***' : ''})` : 'NOT CONFIGURED (optional — run `node cli.mjs set-tts --url ...` or use audioPath / speechSynthesis)'}`
  );
  console.log(`Extension file   : ${fs.existsSync(extPath) ? `INSTALLED (${extPath})` : `MISSING (${extPath})`}`);

  const bridge = new SpicetifyBridge({
    host: config.host,
    port: config.port,
    token: config.token,
    graphqlHashes: hashes,
  });

  const status = await bridge.start();
  console.log(`Bridge mode      : ${status.mode}`);

  try {
    if (status.mode === 'primary') {
      console.log('Waiting up to 8s for Spotify Desktop extension to connect...');
      const deadline = Date.now() + 8000;
      while (!bridge.isConnected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    const live = await bridge.getLiveStatus();
    if (!live.connected) {
      console.log('Spotify status   : NOT CONNECTED (Make sure Spotify Desktop is open)');
      process.exitCode = 1;
      return;
    }

    console.log('Spotify status   : CONNECTED');
    if (live.spotify) {
      console.log(`Spotify meta     : ${JSON.stringify(live.spotify)}`);
    }

    const np = await bridge.call('get_now_playing', {});
    console.log(
      `Now Playing      : ${np.track ? `${np.track.name} — ${(np.track.artists || []).map((a) => a.name).join(', ')} (${np.isPlaying ? 'playing' : 'paused'})` : 'Nothing playing'}`
    );
    console.log(`Current UI Route : ${np.currentRoute || 'unknown'}`);
    console.log(`Active Device    : ${np.activeDevice?.name || 'none'}`);
  } finally {
    await bridge.stop();
  }
}

const args = process.argv.slice(2);
const cmd = args[0] || 'help';
const flags = new Set(args.slice(1));

if (cmd === 'install') {
  install(flags);
} else if (cmd === 'uninstall') {
  uninstall(flags);
} else if (cmd === 'doctor') {
  await doctor();
} else if (cmd === 'config') {
  printMcpConfig();
} else if (cmd === 'set-port') {
  const portArg = args[1];
  const updated = savePort(portArg);
  console.log(`[spotify-mcp] Updated bridge port to ${updated.port} in ${updated.configFile}`);
  console.log('[spotify-mcp] Restart your MCP client (and run `node cli.mjs install` if updating the default extension port).');
} else if (cmd === 'set-tts') {
  const rawArgs = args.slice(1);
  if (rawArgs.includes('--clear')) {
    const updated = saveTtsConfig({ clear: true });
    console.log(`[spotify-mcp] Cleared saved TTS configuration in ${updated.configFile}`);
  } else {
    const patch = {};
    const flagMap = {
      '--url': 'baseUrl',
      '--key': 'apiKey',
      '--model': 'model',
      '--voice': 'voice',
      '--format': 'format',
      '--speed': 'speed',
      '--instructions': 'instructions',
      '--timeout': 'timeoutMs',
    };
    for (let i = 0; i < rawArgs.length; i++) {
      const k = flagMap[rawArgs[i]];
      if (k && i + 1 < rawArgs.length) {
        patch[k] = rawArgs[++i];
      }
    }
    if (Object.keys(patch).length === 0) {
      const current = maskTtsConfigForDisplay(resolveTtsConfig());
      console.log('[spotify-mcp] Current TTS configuration:\n' + JSON.stringify(current, null, 2));
      console.log(
        '\nUsage: node cli.mjs set-tts --url <http://127.0.0.1:8880> [--model <name>] [--voice <name>] [--key <api_key>] [--format mp3|wav] [--speed 1.0]\n' +
          '       node cli.mjs set-tts --clear'
      );
    } else {
      const updated = saveTtsConfig(patch);
      const display = maskTtsConfigForDisplay(resolveTtsConfig({}, updated.tts));
      console.log(`[spotify-mcp] Updated TTS config in ${updated.configFile}:\n` + JSON.stringify(display, null, 2));
    }
  }
} else {
  console.log(`Spotify MCP CLI — Usage: node cli.mjs <command>

Commands:
  install [--no-apply]    Install the desktop bridge extension into Spicetify and apply
  uninstall [--no-apply]  Remove the desktop bridge extension from Spicetify and apply
  set-port <1024-65535>   Update local bridge port in ~/.spicetify-mcp/config.json
  set-tts [options]       Configure pluggable OpenAI-compatible TTS endpoint (--url/--model/--voice/--key/--format/--speed/--clear)
  doctor                  Check local setup, history backup, GraphQL hashes, TTS endpoint, and live Spotify connection
  config                  Print MCP client JSON config snippet
`);
}
