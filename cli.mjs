#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpicetifyBridge } from './server/bridge.mjs';
import { scanSpotifyBundles, TARGET_GRAPHQL_QUERIES } from './server/bundle-scanner.mjs';
import {
  detectSpicetifyExtensionsDir,
  loadOrCreateConfig,
  savePort,
  saveTtsConfig,
} from './server/config.mjs';
import { HISTORY_FILE, loadHistoryStore } from './server/history-store.mjs';
import { loadMixHistoryStore, MIX_HISTORY_FILE } from './server/mix-history-store.mjs';
import { maskTtsConfigForDisplay, resolveTtsConfig } from './server/tts-client.mjs';
import {
  BRIDGE_SCRIPT_NAME,
  inspectPatchStatus,
  installPatch,
  uninstallPatch,
} from './server/xpui-patcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC = path.join(__dirname, 'extension', BRIDGE_SCRIPT_NAME);
const SERVER_ENTRY = path.join(__dirname, 'server', 'index.mjs');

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
  const forceReextract = flags.has('--force');
  const res = installPatch({
    bridgeSrcPath: BRIDGE_SRC,
    config,
    forceReextract,
  });

  console.log(`[spotify-mcp] Mode             : ${res.mode === 'standalone' ? 'STANDALONE (zero Spicetify)' : 'COEXIST (zero Spicetify CLI calls; existing xpui preserved)'}`);
  console.log(`[spotify-mcp] Bridge script    : ${res.bridgePath}`);
  console.log(`[spotify-mcp] Patched HTML     : ${res.indexHtmlPath} (1-line <script> tag; 0 Spotify JS bundles modified)`);
  if (res.extractedFiles > 0) {
    console.log(`[spotify-mcp] Extracted archive: ${res.extractedFiles} files from xpui.spa`);
  }
  if (res.backupSpaPath) {
    console.log(`[spotify-mcp] Factory backup   : ${res.backupSpaPath}`);
  }
  if (res.removedLegacySpicetifyTag) {
    console.log('[spotify-mcp] Migration note   : Removed legacy extensions/spicetify-mcp.js tag from index.html.');
  }
  console.log(`[spotify-mcp] Local bridge cfg : ${config.configFile} (ws://${config.host}:${config.port})`);

  // Friendly cleanup note if an old Spicetify Extensions/spicetify-mcp.js file still sits around
  try {
    const legacyExt = path.join(detectSpicetifyExtensionsDir(), 'spicetify-mcp.js');
    if (fs.existsSync(legacyExt)) {
      console.log(
        `[spotify-mcp] Tip: Legacy Spicetify extension still exists at ${legacyExt}.\n` +
          '              If you run `spicetify apply` later, consider removing it (`spicetify config extensions spicetify-mcp.js-`) so it does not re-add the legacy tag.'
      );
    }
  } catch {
    // ignore
  }

  console.log('\n[spotify-mcp] Done! Restart Spotify Desktop to load the standalone bridge.');
  printMcpConfig();
}

function repair(flags) {
  const config = loadOrCreateConfig();
  const before = inspectPatchStatus();
  console.log(`[spotify-mcp] Patch status before repair: patched=${before.patched}, mode=${before.mode}, reason=${before.reason}`);
  const res = installPatch({
    bridgeSrcPath: BRIDGE_SRC,
    config,
    forceReextract: flags.has('--force'),
  });
  console.log(`[spotify-mcp] Repaired (${res.mode}) -> ${res.bridgePath}`);
  console.log('[spotify-mcp] Restart Spotify Desktop if it is currently running.');
}

function uninstall() {
  const res = uninstallPatch();
  if (res.restoredSpa) {
    console.log(`[spotify-mcp] Restored factory xpui.spa -> ${res.spaPath} and removed unpacked xpui/`);
  } else {
    console.log(
      `[spotify-mcp] Removed standalone bridge injection (mode=${res.mode}, markerRemoved=${res.removedMarker}, scriptRemoved=${res.removedBridge})`
    );
  }
  console.log('[spotify-mcp] Restart Spotify Desktop to apply.');
}

async function doctor(flags) {
  const deep = flags.has('--deep');
  const config = loadOrCreateConfig();
  const patch = inspectPatchStatus();
  const bundle = scanSpotifyBundles();

  console.log(`=== Spotify MCP Doctor${deep ? ' (--deep contract audit)' : ''} ===`);
  console.log(`Node.js          : ${process.version}`);
  console.log(`Config file      : ${config.configFile}`);
  console.log(`Spotify Apps dir : ${patch.appsDir || 'NOT FOUND'}`);
  console.log(
    `Patch status     : ${patch.patched ? 'PATCHED' : 'NOT PATCHED'} (mode=${patch.mode}, reason=${patch.reason}${patch.hasSpicetify ? ', spicetify_detected=yes' : ''}${patch.needsHeal ? ', NEEDS_HEAL' : ''})`
  );
  if (patch.hasBridgeScript) {
    console.log(`Bridge script    : ${patch.bridgePath}`);
  }
  const histStore = loadHistoryStore(HISTORY_FILE);
  console.log(`History backup   : ${HISTORY_FILE} (${histStore.events.length} events)`);
  const mixStore = loadMixHistoryStore(MIX_HISTORY_FILE);
  const activeMixes = mixStore.mixes.filter((m) => m.status === 'in_progress').length;
  console.log(`Mix history      : ${MIX_HISTORY_FILE} (${mixStore.mixes.length} mixes, ${activeMixes} active)`);
  console.log(`Bridge endpoint  : ws://${config.host}:${config.port}`);
  console.log(
    `Bundle scanner   : ${Object.keys(bundle.graphqlHashes).length}/${TARGET_GRAPHQL_QUERIES.length} GraphQL hashes (${bundle.scannedFiles} files), ` +
      `mdataKinds=${Object.keys(bundle.metadataKinds).length} (${bundle.metadataKindsSource})`
  );
  if (bundle.missingQueries.length > 0) {
    console.log(`  (disk-missing) : ${bundle.missingQueries.join(', ')} [resolved via live V8 snapshot on connect]`);
  }
  const ttsCfg = maskTtsConfigForDisplay(resolveTtsConfig({}, config.tts));
  console.log(
    `TTS Endpoint     : ${ttsCfg.configured ? `${ttsCfg.endpoint} (model=${ttsCfg.model}, voice=${ttsCfg.voice}, format=${ttsCfg.format}${ttsCfg.hasApiKey ? ', apiKey=***' : ''})` : 'NOT CONFIGURED (optional — run `node cli.mjs set-tts --url ...` or use audioPath / speechSynthesis)'}`
  );

  const bridge = new SpicetifyBridge({
    host: config.host,
    port: config.port,
    token: config.token,
    graphqlHashes: bundle.graphqlHashes,
    metadataKinds: bundle.metadataKinds,
  });

  const status = await bridge.start();
  console.log(`Bridge mode      : ${status.mode}`);

  try {
    if (status.mode === 'primary') {
      console.log('Waiting up to 8s for Spotify Desktop bridge to connect...');
      const deadline = Date.now() + 8000;
      while (!bridge.isConnected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    const live = await bridge.getLiveStatus();
    if (!live.connected) {
      console.log('Spotify status   : NOT CONNECTED (Make sure Spotify Desktop is open and restarted after install)');
      process.exitCode = 1;
      return;
    }

    console.log('Spotify status   : CONNECTED');
    if (live.spotify) {
      const m = live.spotify;
      console.log(
        `Runtime bridge   : v${m.bridgeVersion || 'legacy'} | mode=${m.runtimeMode || 'legacy'} | platform=${m.platformStrategy || 'legacy'} | graphql=${m.graphqlStrategy || 'legacy'} | Spotify=${m.spotifyVersion || 'unknown'}`
      );
      if (m.user?.displayName || m.user?.username) {
        console.log(`Spotify account  : ${m.user.displayName || m.user.username} (${m.user.username || 'n/a'})`);
      }
    }

    const np = await bridge.call('get_now_playing', {});
    console.log(
      `Now Playing      : ${np.track ? `${np.track.name} — ${(np.track.artists || []).map((a) => a.name).join(', ')} (${np.isPlaying ? 'playing' : 'paused'})` : 'Nothing playing'}`
    );
    console.log(`Current UI Route : ${np.currentRoute || 'unknown'}`);
    console.log(`Active Device    : ${np.activeDevice?.name || 'none'}`);

    // Run live contract probe (lightweight by default; full live mdata + GraphQL smoke tests with --deep)
    try {
      const probe = await bridge.call('run_contract_probe', { deep }, deep ? 25000 : 10000);
      console.log('\n--- Contract Health Audit ---');
      const rt = probe.runtime || {};
      const platOk = rt.platformStrategy && rt.platformStrategy !== 'spicetify_fallback';
      console.log(
        `[${platOk ? 'PASS' : 'WARN'}] Platform Discovery : ${rt.platformStrategy || 'unknown'} (${rt.serviceCount || 0} services, Spotify ${rt.spotifyVersion || 'unknown'})`
      );
      console.log(
        `[${probe.cosmos?.nativeIpc && probe.cosmos?.authTokenReady ? 'PASS' : 'WARN'}] Cosmos & Auth      : nativeIpc=${Boolean(probe.cosmos?.nativeIpc)}, authToken=${Boolean(probe.cosmos?.authTokenReady)}`
      );
      const gqlAll = probe.graphql?.resolvedCount === probe.graphql?.totalCount;
      console.log(
        `[${gqlAll ? 'PASS' : 'WARN'}] GraphQL Coverage   : ${probe.graphql?.resolvedCount}/${probe.graphql?.totalCount} (${probe.graphql?.strategy})${probe.graphql?.missing?.length ? ` | missing: ${probe.graphql.missing.join(', ')}` : ''}`
      );
      const mk = probe.metadataKinds || {};
      console.log(
        `[PASS] MetadataExtensions : ${Object.keys(mk.kinds || {}).length} kinds (${mk.source}) [TRACK_DESCRIPTOR=${mk.kinds?.TRACK_DESCRIPTOR}, BEATS=${mk.kinds?.BEATS}, VOCAL=${mk.kinds?.VOCAL_ACTIVITY}, ATTR=${mk.kinds?.AUDIO_ATTRIBUTES_V2}]`
      );

      const svcEntries = Object.entries(probe.services || {});
      const okSvcs = svcEntries.filter(([, ok]) => ok).map(([k]) => k);
      const missingSvcs = svcEntries.filter(([, ok]) => !ok).map(([k]) => k);
      console.log(
        `[${missingSvcs.length === 0 ? 'PASS' : 'WARN'}] Spotify Services   : ${okSvcs.length}/${svcEntries.length} available${missingSvcs.length ? ` | unavailable: ${missingSvcs.join(', ')}` : ''}`
      );

      if (deep && probe.deep) {
        const d = probe.deep;
        console.log(`\n--- Deep Live Smoke Checks (${d.testTrackUri}) ---`);
        const mf = d.mdataFetch || {};
        console.log(
          `[${mf.ok ? 'PASS' : 'FAIL'}] MetadataExtensions : ${mf.ok ? `OK (${mf.latencyMs}ms)` : `FAIL (${mf.error})`} | desc=${mf.hasTrackDescriptor} [${(mf.sampleDescriptors || []).join(', ')}] | bpm=${mf.bpm ?? 'n/a'} | beats=${mf.hasBeats} | vocal=${mf.hasVocalActivity}`
        );
        const gt = d.graphqlGetTrack || {};
        console.log(
          `[${gt.ok ? 'PASS' : 'FAIL'}] GraphQL getTrack   : ${gt.ok ? `OK (${gt.latencyMs}ms, ${gt.strategy}) -> "${gt.trackName}"` : `FAIL (${gt.error})`}`
        );
        const ss = d.searchSmoke || {};
        console.log(
          `[${ss.ok ? (ss.degraded ? 'WARN' : 'PASS') : 'FAIL'}] Search Smoke       : ${ss.ok ? `OK (${ss.latencyMs}ms, source=${ss.source}, hits=${ss.resultCount}${ss.degraded ? ', DEGRADED' : ''})` : `FAIL (${ss.error})`}`
        );
        if (!mf.ok || !gt.ok || !ss.ok) {
          process.exitCode = 1;
        }
      }
    } catch (err) {
      console.log(`\n[WARN] Contract probe skipped (bridge may still be on pre-0.6 legacy version): ${err.message}`);
    }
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
  uninstall();
} else if (cmd === 'repair') {
  repair(flags);
} else if (cmd === 'doctor') {
  await doctor(flags);
} else if (cmd === 'config') {
  printMcpConfig();
} else if (cmd === 'set-port') {
  const portArg = args[1];
  const updated = savePort(portArg);
  console.log(`[spotify-mcp] Updated bridge port to ${updated.port} in ${updated.configFile}`);
  console.log('[spotify-mcp] Restart your MCP client and run `node cli.mjs install` to sync the bridge port.');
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
  console.log(`Spotify MCP CLI — Standalone Spotify Desktop Bridge (Zero Spicetify Required)
Usage: node cli.mjs <command>

Commands:
  install [--force]       Patch Spotify Desktop xpui/index.html directly (zero Spicetify required)
  uninstall               Restore factory xpui.spa (standalone) or cleanly remove injection (coexist)
  repair [--force]        Detect & re-apply injection after a Spotify Desktop auto-update
  doctor [--deep]         Check patch status, bundle hashes, TTS endpoint, and live contract audit
  set-port <1024-65535>   Update local bridge port in ~/.spicetify-mcp/config.json
  set-tts [options]       Configure pluggable OpenAI-compatible TTS endpoint (--url/--model/--voice/--key/--format/--speed/--clear)
  config                  Print MCP client JSON config snippet
`);
}
