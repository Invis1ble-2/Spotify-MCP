import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  autoHealPatch,
  BRIDGE_SCRIPT_NAME,
  extractZipArchive,
  hasInjectedTag,
  hasLegacySpicetifyExtensionTag,
  inspectPatchStatus,
  installPatch,
  sha256File,
  uninstallPatch,
} from '../server/xpui-patcher.mjs';

/**
 * Minimal standard ZIP builder for unit tests (supports Store=0 and Deflate=8).
 */
function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '', 'utf8');
    const method = entry.compress ? 8 : 0;
    const compBuf = method === 8 ? zlib.deflateRawSync(rawBuf) : rawBuf;

    // Local file header (30 bytes + name + data)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // flags
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(0, 14); // crc32 (unused by extractor)
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compBuf);

    // Central directory header (46 bytes + name)
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-mcp-patcher-'));
  const appsDir = path.join(root, 'Apps');
  const backupsDir = path.join(root, 'backups');
  const stateFile = path.join(root, 'patch-state.json');
  const bridgeSrc = path.join(root, 'src-bridge.js');
  fs.mkdirSync(appsDir, { recursive: true });
  fs.writeFileSync(
    bridgeSrc,
    'console.log("__SPICETIFY_MCP_PORT__", "__SPICETIFY_MCP_TOKEN__", "__SPOTIFY_MCP_BRIDGE_VERSION__");\n',
    'utf8'
  );
  return { root, appsDir, backupsDir, stateFile, bridgeSrc };
}

test('Standalone mode: extracts xpui.spa, injects 1-line script, self-heals on update, and restores factory spa on uninstall', () => {
  const sb = makeSandbox();
  const cfg = { host: '127.0.0.1', port: 29487, token: 'tok_standalone_1234567890' };
  const vanillaHtml = '<!doctype html><html><body><script defer src="/xpui-snapshot.js"></script></body></html>';
  const snapshotJs = '/* untouched spotify snapshot loader */';

  try {
    const spaPath = path.join(sb.appsDir, 'xpui.spa');
    const spaBytes = buildTestZip([
      { name: 'index.html', data: vanillaHtml, compress: true },
      { name: 'xpui-snapshot.js', data: snapshotJs, compress: false },
      { name: 'chunks/search.js', data: '/* deflated chunk */', compress: true },
    ]);
    fs.writeFileSync(spaPath, spaBytes);
    const origSha = sha256File(spaPath);

    // 1. Fresh standalone install
    const res = installPatch({
      bridgeSrcPath: sb.bridgeSrc,
      config: cfg,
      appsDir: sb.appsDir,
      backupsDir: sb.backupsDir,
      stateFile: sb.stateFile,
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'standalone');
    assert.equal(res.extractedFiles, 3);
    assert.equal(fs.existsSync(spaPath), false, 'xpui.spa should be swapped out after backup');
    assert.equal(fs.existsSync(path.join(sb.backupsDir, 'xpui.spa')), true);
    assert.equal(sha256File(path.join(sb.backupsDir, 'xpui.spa')), origSha);

    // Verify Spotify JS untouched byte-for-byte
    assert.equal(fs.readFileSync(path.join(sb.appsDir, 'xpui', 'xpui-snapshot.js'), 'utf8'), snapshotJs);
    assert.equal(fs.readFileSync(path.join(sb.appsDir, 'xpui', 'chunks', 'search.js'), 'utf8'), '/* deflated chunk */');

    // Verify bridge rendered with port/token and 1-line index.html injection
    const bridgeOut = fs.readFileSync(path.join(sb.appsDir, 'xpui', BRIDGE_SCRIPT_NAME), 'utf8');
    assert.match(bridgeOut, /29487/);
    assert.match(bridgeOut, /tok_standalone_1234567890/);
    const patchedHtml = fs.readFileSync(path.join(sb.appsDir, 'xpui', 'index.html'), 'utf8');
    assert.equal(hasInjectedTag(patchedHtml), true);

    // 2. Idempotent re-install keeps exactly one marker
    installPatch({
      bridgeSrcPath: sb.bridgeSrc,
      config: cfg,
      appsDir: sb.appsDir,
      backupsDir: sb.backupsDir,
      stateFile: sb.stateFile,
    });
    const html2 = fs.readFileSync(path.join(sb.appsDir, 'xpui', 'index.html'), 'utf8');
    assert.equal((html2.match(/spotify-mcp:start/g) || []).length, 1);

    // 3. Simulate Spotify auto-update dropping a fresh xpui.spa
    const updatedSpa = buildTestZip([
      { name: 'index.html', data: '<!doctype html><html><body><!-- v2 --></body></html>', compress: true },
      { name: 'xpui-snapshot.js', data: '/* v2 */', compress: true },
    ]);
    fs.writeFileSync(spaPath, updatedSpa);
    const updatedSha = sha256File(spaPath);

    const drift = inspectPatchStatus({ appsDir: sb.appsDir, backupsDir: sb.backupsDir, stateFile: sb.stateFile });
    assert.equal(drift.patched, false);
    assert.equal(drift.needsHeal, true);
    assert.equal(drift.reason, 'spotify_update_recreated_xpui_spa');

    const heal = autoHealPatch({
      bridgeSrcPath: sb.bridgeSrc,
      config: cfg,
      appsDir: sb.appsDir,
      backupsDir: sb.backupsDir,
      stateFile: sb.stateFile,
    });
    assert.equal(heal.healed, true);
    assert.equal(fs.existsSync(spaPath), false);
    assert.equal(sha256File(path.join(sb.backupsDir, 'xpui.spa')), updatedSha);
    assert.match(fs.readFileSync(path.join(sb.appsDir, 'xpui', 'index.html'), 'utf8'), /<!-- v2 -->/);
    assert.equal(hasInjectedTag(fs.readFileSync(path.join(sb.appsDir, 'xpui', 'index.html'), 'utf8')), true);

    // 4. Clean uninstall restores factory xpui.spa and deletes Apps/xpui/
    const un = uninstallPatch({ appsDir: sb.appsDir, backupsDir: sb.backupsDir, stateFile: sb.stateFile });
    assert.equal(un.restoredSpa, true);
    assert.equal(fs.existsSync(spaPath), true);
    assert.equal(sha256File(spaPath), updatedSha);
    assert.equal(fs.existsSync(path.join(sb.appsDir, 'xpui')), false);
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
});

test('Coexist mode: preserves Spicetify themes, strips legacy spicetify-mcp.js tag, and surgically uninstalls', () => {
  const sb = makeSandbox();
  const cfg = { host: '127.0.0.1', port: 29487, token: 'tok_coexist_1234567890' };
  const xpuiDir = path.join(sb.appsDir, 'xpui');
  fs.mkdirSync(xpuiDir, { recursive: true });
  const spicetifyHtml =
    "<!doctype html><html><body><script src='helper/spicetifyWrapper.js'></script>" +
    "<script defer src='extensions/theme.js'></script>" +
    "<script defer src='extensions/spicetify-mcp.js'></script></body></html>";
  fs.writeFileSync(path.join(xpuiDir, 'index.html'), spicetifyHtml, 'utf8');

  try {
    const res = installPatch({
      bridgeSrcPath: sb.bridgeSrc,
      config: cfg,
      appsDir: sb.appsDir,
      backupsDir: sb.backupsDir,
      stateFile: sb.stateFile,
    });
    assert.equal(res.mode, 'coexist');
    assert.equal(res.hasSpicetify, true);
    assert.equal(res.removedLegacySpicetifyTag, true);

    const afterInstall = fs.readFileSync(path.join(xpuiDir, 'index.html'), 'utf8');
    assert.equal(hasInjectedTag(afterInstall), true);
    assert.equal(hasLegacySpicetifyExtensionTag(afterInstall), false);
    assert.match(afterInstall, /spicetifyWrapper\.js/);
    assert.match(afterInstall, /extensions\/theme\.js/);

    const un = uninstallPatch({ appsDir: sb.appsDir, backupsDir: sb.backupsDir, stateFile: sb.stateFile });
    assert.equal(un.mode, 'coexist');
    assert.equal(un.removedMarker, true);
    assert.equal(un.removedBridge, true);
    assert.equal(fs.existsSync(path.join(xpuiDir, BRIDGE_SCRIPT_NAME)), false);
    const afterUninstall = fs.readFileSync(path.join(xpuiDir, 'index.html'), 'utf8');
    assert.equal(hasInjectedTag(afterUninstall), false);
    assert.match(afterUninstall, /extensions\/theme\.js/, 'Spicetify theme script must remain untouched');
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
});

test('ZIP extractor blocks path traversal entries', () => {
  const sb = makeSandbox();
  try {
    const evilZip = path.join(sb.root, 'evil.spa');
    fs.writeFileSync(evilZip, buildTestZip([{ name: '../../escaped.txt', data: 'pwn', compress: false }]));
    assert.throws(() => extractZipArchive(evilZip, path.join(sb.appsDir, 'xpui')), /path traversal/i);
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
});
