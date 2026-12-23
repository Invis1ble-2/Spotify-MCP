#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SpicetifyBridge } from './bridge.mjs';
import { loadOrCreateConfig } from './config.mjs';
import { createSpicetifyMcpServer } from './mcp-server.mjs';
import { autoHealPatch, BRIDGE_SCRIPT_NAME } from './xpui-patcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC = path.resolve(__dirname, '..', 'extension', BRIDGE_SCRIPT_NAME);

async function main() {
  const config = loadOrCreateConfig();

  // Fast non-blocking self-heal check: if Spotify auto-updated and wiped our 1-line index.html injection,
  // re-apply automatically so the user only needs to restart Spotify Desktop.
  const heal = autoHealPatch({ bridgeSrcPath: BRIDGE_SRC, config });
  if (heal.healed) {
    process.stderr.write(
      `[spotify-mcp] Detected Spotify update (${heal.reason}) — auto-repatched xpui/index.html ` +
        `(${heal.result?.mode || 'standalone'}). Restart Spotify Desktop if not yet connected.\n`
    );
  } else if (heal.error) {
    process.stderr.write(
      `[spotify-mcp] Auto-heal skipped (${heal.error}). Run \`node cli.mjs repair\` when Spotify is closed.\n`
    );
  }

  const bridge = new SpicetifyBridge({
    host: config.host,
    port: config.port,
    token: config.token,
  });

  const status = await bridge.start();
  process.stderr.write(
    `[spotify-mcp] Bridge ready (${status.mode}) on ws://${status.host}:${status.port} ` +
      `(hashes: ${status.graphqlHashesLoaded.length}, mdataKinds: ${status.metadataKindsLoaded.length})\n`
  );

  const mcpServer = createSpicetifyMcpServer(bridge);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  const shutdown = async () => {
    try {
      await bridge.stop();
    } catch {
      // ignore shutdown error
    }
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[spotify-mcp] Fatal startup error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
